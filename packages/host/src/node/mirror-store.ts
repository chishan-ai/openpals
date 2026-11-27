import { chmodSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  ActorId,
  ActorView,
  BaselinePart,
  ChannelId,
  ChannelView,
  DomainEvent,
  Handle,
  MemoryDocView,
  MessageView,
  NodeView,
  RoomId,
  RoomMetaView,
  TaskDepView,
  TaskId,
  TaskView,
  ThreadId,
  ThreadView,
} from '@dsh-multiplayer/protocol'
import { escapeLikePattern, escapeTrigramPhrase } from '../hub/schema.js'
import { ensurePrivateDir } from '../storage/local-files.js'

/**
 * Member-side read-only mirror (`rooms/<roomId>/mirror.v1.sqlite`, L1 §3.5):
 * `mirror_meta` + 9 business tables + `messages_fts`. Views are stored as JSON next to the
 * columns needed for queries, so applying an event is a plain upsert with no rule re-execution.
 */
const MIRROR_SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA user_version = 1;

CREATE TABLE IF NOT EXISTS mirror_meta (
  id                 INTEGER PRIMARY KEY CHECK (id = 1),
  room_id            TEXT NOT NULL,
  last_applied_seq   INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE IF NOT EXISTS room_meta (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS nodes (node_id TEXT PRIMARY KEY, json TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS actors (actor_id TEXT PRIMARY KEY, handle TEXT NOT NULL, json TEXT NOT NULL) STRICT;
CREATE INDEX IF NOT EXISTS idx_mirror_actors_handle ON actors(handle);
CREATE TABLE IF NOT EXISTS channels (channel_id TEXT PRIMARY KEY, name TEXT NOT NULL, json TEXT NOT NULL) STRICT;
CREATE INDEX IF NOT EXISTS idx_mirror_channels_name ON channels(name);
CREATE TABLE IF NOT EXISTS threads (thread_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, json TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS messages (
  seq                INTEGER PRIMARY KEY,
  message_id         TEXT NOT NULL UNIQUE,
  channel_id         TEXT NOT NULL,
  thread_id          TEXT,
  sender_actor_id    TEXT NOT NULL,
  body_md            TEXT NOT NULL,
  mentions_json      TEXT NOT NULL,
  json               TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_mirror_messages_scope ON messages(channel_id, thread_id, seq);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  body_md, content = 'messages', content_rowid = 'seq', tokenize = 'trigram'
);
CREATE TRIGGER IF NOT EXISTS mirror_messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, body_md) VALUES (new.seq, new.body_md);
END;
CREATE TRIGGER IF NOT EXISTS mirror_messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, body_md) VALUES ('delete', old.seq, old.body_md);
END;
CREATE TRIGGER IF NOT EXISTS mirror_messages_au AFTER UPDATE OF body_md ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, body_md) VALUES ('delete', old.seq, old.body_md);
  INSERT INTO messages_fts(rowid, body_md) VALUES (new.seq, new.body_md);
END;
CREATE TABLE IF NOT EXISTS tasks (task_id TEXT PRIMARY KEY, status TEXT NOT NULL, json TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS task_deps (
  task_id TEXT NOT NULL, depends_on_task_id TEXT NOT NULL, PRIMARY KEY (task_id, depends_on_task_id)
) STRICT;
CREATE TABLE IF NOT EXISTS memory_docs (doc_slug TEXT PRIMARY KEY, json TEXT NOT NULL) STRICT;
`

const BUSINESS_TABLES_NON_FTS = ['room_meta', 'nodes', 'actors', 'channels', 'threads', 'tasks', 'task_deps', 'memory_docs']

export class MirrorSeqGapError extends Error {
  override readonly name = 'MirrorSeqGapError'
  constructor(public readonly expectedSeq: number, public readonly gotSeq: number) {
    super(`Mirror expected seq ${expectedSeq} but received ${gotSeq}`)
  }
}

export class MirrorBaselineError extends Error {
  override readonly name = 'MirrorBaselineError'
}

export interface MessagePage {
  readonly messages: MessageView[]
  readonly nextBeforeSeq?: number
}

function parseRows<T>(rows: unknown[]): T[] {
  return (rows as Array<{ json: string }>).map(r => JSON.parse(r.json) as T)
}

export class MirrorStore {
  private stagedBaseline: { atSeq: number; parts: BaselinePart[] } | undefined
  private closed = false

  private constructor(private readonly db: DatabaseSync, readonly roomId: RoomId, readonly path: string) {}

  static open(path: string, roomId: RoomId): MirrorStore {
    ensurePrivateDir(dirname(path))
    const db = new DatabaseSync(path)
    try {
      if (existsSync(path)) chmodSync(path, 0o600)
      db.exec(MIRROR_SCHEMA_SQL)
      const meta = db.prepare('SELECT room_id FROM mirror_meta WHERE id = 1').get() as { room_id: string } | undefined
      if (!meta) {
        db.prepare('INSERT INTO mirror_meta (id, room_id, last_applied_seq) VALUES (1, ?, 0)').run(roomId)
      } else if (meta.room_id !== roomId) {
        throw new MirrorBaselineError(`Mirror at ${path} belongs to ${meta.room_id}, not ${roomId}`)
      }
      return new MirrorStore(db, roomId, path)
    } catch (err) {
      db.close()
      throw err
    }
  }

  get lastAppliedSeq(): number {
    return (this.db.prepare('SELECT last_applied_seq FROM mirror_meta WHERE id = 1').get() as { last_applied_seq: number })
      .last_applied_seq
  }

  // ---------------------------------------------------------------------------
  // Baseline (L1 v6.5 §5.2): stage chunks in memory; swap all tables + `lastAppliedSeq`
  // atomically inside `finishBaseline` so an interrupted snapshot leaves the existing
  // offline mirror 100% intact.
  // ---------------------------------------------------------------------------

  applyBaselineChunk(atSeq: number, index: number, part: BaselinePart): void {
    if (index === 0) {
      this.stagedBaseline = { atSeq, parts: [part] }
      return
    }
    const staged = this.stagedBaseline
    if (!staged || staged.atSeq !== atSeq || staged.parts.length !== index) {
      throw new MirrorBaselineError(
        `Out-of-order baseline chunk ${index}@${atSeq} (expected ${staged?.parts.length ?? 0}@${staged?.atSeq ?? '?'})`,
      )
    }
    staged.parts.push(part)
  }

  finishBaseline(atSeq: number, totalChunks: number): void {
    const staged = this.stagedBaseline
    if (!staged || staged.atSeq !== atSeq || staged.parts.length !== totalChunks || totalChunks === 0) {
      throw new MirrorBaselineError(
        `Incomplete baseline: received ${staged?.parts.length ?? 0}/${totalChunks} chunks at seq ${atSeq}`,
      )
    }
    this.tx(() => {
      for (const t of BUSINESS_TABLES_NON_FTS) this.db.exec(`DELETE FROM ${t}`)
      // Bulk clear messages without firing per-row FTS delete triggers, then rebuild empty FTS index
      this.db.exec('DROP TRIGGER IF EXISTS mirror_messages_ad')
      this.db.exec('DELETE FROM messages')
      this.db.exec("INSERT INTO messages_fts(messages_fts) VALUES ('delete-all')")
      this.db.exec(`
        CREATE TRIGGER mirror_messages_ad AFTER DELETE ON messages BEGIN
          INSERT INTO messages_fts(messages_fts, rowid, body_md) VALUES ('delete', old.seq, old.body_md);
        END
      `)
      for (const part of staged.parts) {
        this.applyPart(part)
      }
      this.db.prepare('UPDATE mirror_meta SET last_applied_seq = ? WHERE id = 1').run(atSeq)
    })
    this.stagedBaseline = undefined
  }

  /** Discard an unfinished baseline staging buffer (e.g. when a connection drops mid-snapshot). */
  abortBaseline(): void {
    this.stagedBaseline = undefined
  }

  private applyPart(part: BaselinePart): void {
    switch (part.type) {
      case 'room':
        this.upsertRoom(part.room)
        for (const n of part.nodes) this.upsertNode(n)
        for (const a of part.actors) this.upsertActor(a)
        return
      case 'channels':
        for (const c of part.channels) this.upsertChannel(c)
        for (const t of part.threads) this.upsertThread(t)
        return
      case 'messages':
        for (const m of part.messages) this.upsertMessage(m)
        return
      case 'tasks': {
        const depsByTask = new Map<TaskId, TaskDepView[]>()
        for (const d of part.deps) {
          const list = depsByTask.get(d.taskId) ?? []
          list.push(d)
          depsByTask.set(d.taskId, list)
        }
        for (const t of part.tasks) this.upsertTask(t, depsByTask.get(t.taskId) ?? [])
        return
      }
      case 'memory':
        for (const d of part.docs) this.upsertDoc(d)
    }
  }

  // ---------------------------------------------------------------------------
  // Live events: strictly `seq === lastAppliedSeq + 1`, data + cursor in one transaction
  // ---------------------------------------------------------------------------

  applyEvent(seq: number, event: DomainEvent): void {
    if (this.stagedBaseline) {
      throw new MirrorBaselineError('Cannot apply live events while a baseline snapshot is in progress')
    }
    const expected = this.lastAppliedSeq + 1
    if (seq !== expected) throw new MirrorSeqGapError(expected, seq)
    this.tx(() => {
      switch (event.type) {
        case 'room.updated': this.upsertRoom(event.room); break
        case 'node.upserted': this.upsertNode(event.node); break
        case 'actor.upserted': this.upsertActor(event.actor); break
        case 'channel.upserted': this.upsertChannel(event.channel); break
        case 'thread.upserted': this.upsertThread(event.thread); break
        case 'message.posted':
          if (event.thread) this.upsertThread(event.thread)
          this.upsertMessage(event.message)
          break
        case 'task.upserted': this.upsertTask(event.task, event.deps); break
        case 'memory.upserted': this.upsertDoc(event.doc); break
      }
      this.db.prepare('UPDATE mirror_meta SET last_applied_seq = ? WHERE id = 1').run(seq)
    })
  }

  /** Cache older messages fetched via `history.page` (does not touch `lastAppliedSeq`). */
  cacheMessages(messages: readonly MessageView[]): void {
    this.tx(() => {
      for (const m of messages) this.upsertMessage(m)
    })
  }

  // ---------------------------------------------------------------------------
  // Offline-capable queries (orderings aligned with RoomHub)
  // ---------------------------------------------------------------------------

  getRoom(): RoomMetaView | undefined {
    const row = this.db.prepare('SELECT json FROM room_meta WHERE id = 1').get() as { json: string } | undefined
    return row ? (JSON.parse(row.json) as RoomMetaView) : undefined
  }

  listNodes(): NodeView[] {
    return parseRows(this.db.prepare("SELECT json FROM nodes ORDER BY json_extract(json, '$.joinedAt') ASC, node_id ASC").all())
  }

  listActors(): ActorView[] {
    return parseRows(this.db.prepare("SELECT json FROM actors ORDER BY json_extract(json, '$.createdAt') ASC, actor_id ASC").all())
  }

  getActorByHandle(handle: string): ActorView | undefined {
    const row = this.db.prepare('SELECT json FROM actors WHERE handle = ?').get(handle) as { json: string } | undefined
    return row ? (JSON.parse(row.json) as ActorView) : undefined
  }

  listChannels(): ChannelView[] {
    return parseRows(this.db.prepare("SELECT json FROM channels ORDER BY json_extract(json, '$.createdAt') ASC, channel_id ASC").all())
  }

  getChannelByName(name: string): ChannelView | undefined {
    const row = this.db.prepare('SELECT json FROM channels WHERE name = ?').get(name) as { json: string } | undefined
    return row ? (JSON.parse(row.json) as ChannelView) : undefined
  }

  listThreads(channelId?: ChannelId): ThreadView[] {
    const rows = channelId === undefined
      ? this.db.prepare("SELECT json FROM threads ORDER BY json_extract(json, '$.lastMessageAt') DESC, thread_id ASC").all()
      : this.db.prepare(
          "SELECT json FROM threads WHERE channel_id = ? ORDER BY json_extract(json, '$.lastMessageAt') DESC, thread_id ASC",
        ).all(channelId)
    return parseRows(rows)
  }

  /** Chronological page of the newest messages before `beforeSeq` (mirrors `history.page`). */
  listMessages(opts: { channelId: ChannelId; threadId?: ThreadId; beforeSeq?: number; limit: number }): MessagePage {
    const clauses = ['channel_id = ?']
    const args: Array<string | number> = [opts.channelId]
    if (opts.threadId !== undefined) {
      clauses.push('thread_id = ?')
      args.push(opts.threadId)
    }
    if (opts.beforeSeq !== undefined) {
      clauses.push('seq < ?')
      args.push(opts.beforeSeq)
    }
    args.push(opts.limit + 1)
    const rows = this.db
      .prepare(`SELECT seq, json FROM messages WHERE ${clauses.join(' AND ')} ORDER BY seq DESC LIMIT ?`)
      .all(...args) as Array<{ seq: number; json: string }>
    return this.toPage(rows, opts.limit, true)
  }

  /** Same escaping rules as the Hub (L1 §3.4); newest first. */
  searchMessages(opts: { query: string; channelId?: ChannelId; threadId?: ThreadId; beforeSeq?: number; limit: number }): MessagePage {
    const q = opts.query.trim()
    if (q.length === 0) return { messages: [] }
    const useFts = [...q].length >= 3
    const clauses = [useFts ? 'messages_fts MATCH ?' : "m.body_md LIKE ? ESCAPE '\\'"]
    const args: Array<string | number> = [useFts ? escapeTrigramPhrase(q) : escapeLikePattern(q)]
    if (opts.channelId !== undefined) {
      clauses.push('m.channel_id = ?')
      args.push(opts.channelId)
    }
    if (opts.threadId !== undefined) {
      clauses.push('m.thread_id = ?')
      args.push(opts.threadId)
    }
    if (opts.beforeSeq !== undefined) {
      clauses.push('m.seq < ?')
      args.push(opts.beforeSeq)
    }
    args.push(opts.limit + 1)
    const from = useFts ? 'messages_fts f JOIN messages m ON m.seq = f.rowid' : 'messages m'
    const rows = this.db
      .prepare(`SELECT m.seq, m.json FROM ${from} WHERE ${clauses.join(' AND ')} ORDER BY m.seq DESC LIMIT ?`)
      .all(...args) as Array<{ seq: number; json: string }>
    return this.toPage(rows, opts.limit, false)
  }

  /** Messages after `afterSeq` not sent by `localActorIds` (unread badge). */
  countUnread(afterSeq: number, localActorIds: readonly ActorId[]): number {
    const placeholders = localActorIds.map(() => '?').join(', ')
    const exclude = localActorIds.length > 0 ? `AND sender_actor_id NOT IN (${placeholders})` : ''
    return (this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM messages WHERE seq > ? ${exclude}`)
      .get(afterSeq, ...localActorIds) as { cnt: number }).cnt
  }

  /** Messages after `afterSeq` mentioning any of `handles` (excluding self-sent ones). */
  countMentions(afterSeq: number, handles: readonly Handle[], localActorIds: readonly ActorId[]): number {
    if (handles.length === 0) return 0
    const handlePh = handles.map(() => '?').join(', ')
    const actorPh = localActorIds.map(() => '?').join(', ')
    const exclude = localActorIds.length > 0 ? `AND m.sender_actor_id NOT IN (${actorPh})` : ''
    return (this.db
      .prepare(`
        SELECT COUNT(DISTINCT m.seq) AS cnt
        FROM messages m, json_each(m.mentions_json) j
        WHERE m.seq > ? AND j.value IN (${handlePh}) ${exclude}
      `)
      .get(afterSeq, ...handles, ...localActorIds) as { cnt: number }).cnt
  }

  listTasks(opts?: { includeDeleted?: boolean }): TaskView[] {
    const sql = opts?.includeDeleted
      ? 'SELECT json FROM tasks ORDER BY CAST(substr(task_id, 6) AS INTEGER)'
      : "SELECT json FROM tasks WHERE status != 'deleted' ORDER BY CAST(substr(task_id, 6) AS INTEGER)"
    return parseRows(this.db.prepare(sql).all())
  }

  getTask(taskId: TaskId): TaskView | undefined {
    const row = this.db.prepare('SELECT json FROM tasks WHERE task_id = ?').get(taskId) as { json: string } | undefined
    return row ? (JSON.parse(row.json) as TaskView) : undefined
  }

  listTaskDeps(): TaskDepView[] {
    return (this.db.prepare('SELECT task_id, depends_on_task_id FROM task_deps ORDER BY task_id, depends_on_task_id').all() as Array<{
      task_id: string
      depends_on_task_id: string
    }>).map(r => ({ taskId: r.task_id as TaskId, dependsOnTaskId: r.depends_on_task_id as TaskId }))
  }

  listMemoryDocs(): MemoryDocView[] {
    return parseRows(this.db.prepare('SELECT json FROM memory_docs ORDER BY doc_slug').all())
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  // ---------------------------------------------------------------------------

  private toPage(rows: Array<{ seq: number; json: string }>, limit: number, chronological: boolean): MessagePage {
    const hasMore = rows.length > limit
    const slice = hasMore ? rows.slice(0, limit) : rows
    const nextBeforeSeq = hasMore ? slice.at(-1)?.seq : undefined
    const ordered = chronological ? [...slice].reverse() : slice
    return {
      messages: ordered.map(r => JSON.parse(r.json) as MessageView),
      ...(nextBeforeSeq === undefined ? {} : { nextBeforeSeq }),
    }
  }

  private tx(fn: () => void): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      fn()
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  private upsertRoom(room: RoomMetaView): void {
    this.db.prepare('INSERT OR REPLACE INTO room_meta (id, json) VALUES (1, ?)').run(JSON.stringify(room))
  }

  private upsertNode(node: NodeView): void {
    this.db.prepare('INSERT OR REPLACE INTO nodes (node_id, json) VALUES (?, ?)').run(node.nodeId, JSON.stringify(node))
  }

  private upsertActor(actor: ActorView): void {
    this.db
      .prepare('INSERT OR REPLACE INTO actors (actor_id, handle, json) VALUES (?, ?, ?)')
      .run(actor.actorId, actor.handle, JSON.stringify(actor))
  }

  private upsertChannel(channel: ChannelView): void {
    this.db
      .prepare('INSERT OR REPLACE INTO channels (channel_id, name, json) VALUES (?, ?, ?)')
      .run(channel.channelId, channel.name, JSON.stringify(channel))
  }

  private upsertThread(thread: ThreadView): void {
    this.db
      .prepare('INSERT OR REPLACE INTO threads (thread_id, channel_id, json) VALUES (?, ?, ?)')
      .run(thread.threadId, thread.channelId, JSON.stringify(thread))
  }

  private upsertMessage(m: MessageView): void {
    this.db
      .prepare(`
        INSERT OR IGNORE INTO messages (seq, message_id, channel_id, thread_id, sender_actor_id, body_md, mentions_json, json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(m.seq, m.messageId, m.channelId, m.threadId ?? null, m.senderActorId, m.bodyMd, JSON.stringify(m.mentions), JSON.stringify(m))
  }

  private upsertTask(task: TaskView, deps: readonly TaskDepView[]): void {
    this.db
      .prepare('INSERT OR REPLACE INTO tasks (task_id, status, json) VALUES (?, ?, ?)')
      .run(task.taskId, task.status, JSON.stringify(task))
    this.db.prepare('DELETE FROM task_deps WHERE task_id = ?').run(task.taskId)
    const ins = this.db.prepare('INSERT OR IGNORE INTO task_deps (task_id, depends_on_task_id) VALUES (?, ?)')
    for (const d of deps) {
      if (d.taskId === task.taskId) ins.run(d.taskId, d.dependsOnTaskId)
    }
  }

  private upsertDoc(doc: MemoryDocView): void {
    this.db.prepare('INSERT OR REPLACE INTO memory_docs (doc_slug, json) VALUES (?, ?)').run(doc.docSlug, JSON.stringify(doc))
  }
}
