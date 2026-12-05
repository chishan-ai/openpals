import { DatabaseSync } from 'node:sqlite'

export const MAX_RETAINED_EVENTS = 10_000
export const MAX_RETAINED_RECEIPTS = 5_000
export const ACKED_WAKE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Exact Hub SQLite DDL from `docs/design/L1-domain-and-protocol.md` §3.2 (v6.3):
 * 13 STRICT tables + 1 FTS5 trigram virtual table + 3 sync triggers.
 */
export const HUB_SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA user_version = 1;

CREATE TABLE IF NOT EXISTS room_meta (
  id                       INTEGER PRIMARY KEY CHECK (id = 1),
  room_id                  TEXT NOT NULL,
  name                     TEXT NOT NULL,
  captain_node_id          TEXT NOT NULL,
  max_agent_hops           INTEGER NOT NULL DEFAULT 6,
  created_at               INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS invite_tickets (
  ticket_id                TEXT PRIMARY KEY,
  max_uses                 INTEGER NOT NULL DEFAULT 10,
  used_count               INTEGER NOT NULL DEFAULT 0,
  expires_at               INTEGER NOT NULL,
  revoked                  INTEGER NOT NULL DEFAULT 0,
  created_at               INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS nodes (
  node_id                  TEXT PRIMARY KEY,
  public_key_b64           TEXT NOT NULL UNIQUE,
  display_name             TEXT NOT NULL,
  role                     TEXT NOT NULL CHECK (role IN ('captain', 'member')),
  status                   TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  joined_at                INTEGER NOT NULL,
  last_seen_at             INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS actors (
  actor_id                 TEXT PRIMARY KEY,
  node_id                  TEXT NOT NULL REFERENCES nodes(node_id),
  kind                     TEXT NOT NULL CHECK (kind IN ('human', 'member_agent', 'resident_agent')),
  owner_human_actor_id     TEXT REFERENCES actors(actor_id),
  handle                   TEXT NOT NULL UNIQUE,
  display_name             TEXT NOT NULL,
  role_summary             TEXT NOT NULL DEFAULT '',
  capabilities_json        TEXT NOT NULL DEFAULT '[]',
  profile_json             TEXT NOT NULL DEFAULT '{}',
  enabled                  INTEGER NOT NULL DEFAULT 1,
  resident_daily_tokens    INTEGER,
  resident_tokens_today    INTEGER NOT NULL DEFAULT 0,
  budget_day_utc           TEXT NOT NULL DEFAULT '',
  created_at               INTEGER NOT NULL,
  CHECK ((kind = 'member_agent') = (owner_human_actor_id IS NOT NULL) OR kind = 'resident_agent')
) STRICT;

CREATE INDEX IF NOT EXISTS idx_actors_node ON actors(node_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_actors_one_human_per_node ON actors(node_id) WHERE kind = 'human';

CREATE TABLE IF NOT EXISTS channels (
  channel_id               TEXT PRIMARY KEY,
  name                     TEXT NOT NULL UNIQUE,
  topic                    TEXT NOT NULL DEFAULT '',
  archived                 INTEGER NOT NULL DEFAULT 0,
  created_by_actor_id      TEXT NOT NULL REFERENCES actors(actor_id),
  created_at               INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS threads (
  thread_id                TEXT PRIMARY KEY,
  channel_id               TEXT NOT NULL REFERENCES channels(channel_id),
  root_message_id          TEXT,
  title                    TEXT NOT NULL DEFAULT '',
  status                   TEXT NOT NULL CHECK (status IN ('open', 'resolved')) DEFAULT 'open',
  last_message_at          INTEGER NOT NULL,
  created_at               INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS messages (
  message_id               TEXT PRIMARY KEY,
  seq                      INTEGER NOT NULL UNIQUE,
  channel_id               TEXT NOT NULL REFERENCES channels(channel_id),
  thread_id                TEXT REFERENCES threads(thread_id),
  sender_actor_id          TEXT NOT NULL REFERENCES actors(actor_id),
  kind                     TEXT NOT NULL CHECK (kind IN ('chat', 'system', 'task_event', 'agent_turn_card')),
  body_md                  TEXT NOT NULL,
  mentions_json            TEXT NOT NULL DEFAULT '[]',
  blocks_json              TEXT NOT NULL DEFAULT '[]',
  hop                      INTEGER NOT NULL DEFAULT 0,
  wake_suppressed          INTEGER NOT NULL DEFAULT 0,
  created_at               INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_messages_scope_seq ON messages(channel_id, thread_id, seq);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  body_md, content = 'messages', content_rowid = 'seq', tokenize = 'trigram'
);
CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, body_md) VALUES (new.seq, new.body_md);
END;
CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, body_md) VALUES ('delete', old.seq, old.body_md);
END;
CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF body_md ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, body_md) VALUES ('delete', old.seq, old.body_md);
  INSERT INTO messages_fts(rowid, body_md) VALUES (new.seq, new.body_md);
END;

CREATE TABLE IF NOT EXISTS tasks (
  task_id                  TEXT PRIMARY KEY,
  revision                 INTEGER NOT NULL DEFAULT 1,
  subject                  TEXT NOT NULL,
  description              TEXT NOT NULL DEFAULT '',
  status                   TEXT NOT NULL CHECK (status IN (
                             'pending', 'in_progress', 'in_review', 'completed', 'cancelled', 'deleted'
                           )) DEFAULT 'pending',
  owner_actor_id           TEXT REFERENCES actors(actor_id),
  reviewer_actor_id        TEXT REFERENCES actors(actor_id),
  creator_actor_id         TEXT NOT NULL REFERENCES actors(actor_id),
  source_thread_id         TEXT REFERENCES threads(thread_id),
  write_scopes_json        TEXT NOT NULL DEFAULT '[]',
  git_ref_json             TEXT NOT NULL DEFAULT '{}',
  result_summary           TEXT NOT NULL DEFAULT '',
  last_hop                 INTEGER NOT NULL DEFAULT 0,
  updated_at               INTEGER NOT NULL,
  created_at               INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS task_deps (
  task_id                  TEXT NOT NULL REFERENCES tasks(task_id),
  depends_on_task_id       TEXT NOT NULL REFERENCES tasks(task_id),
  PRIMARY KEY (task_id, depends_on_task_id),
  CHECK (task_id != depends_on_task_id)
) STRICT;

CREATE TABLE IF NOT EXISTS pending_wakes (
  wake_id                  TEXT PRIMARY KEY,
  target_actor_id          TEXT NOT NULL REFERENCES actors(actor_id),
  trigger_seq              INTEGER NOT NULL,
  trigger_message_id       TEXT,
  hop                      INTEGER NOT NULL,
  reason                   TEXT NOT NULL CHECK (reason IN ('mention', 'thread_reply', 'task_assigned', 'handoff', 'review_requested', 'changes_requested')),
  channel_id               TEXT NOT NULL,
  thread_id                TEXT,
  task_id                  TEXT,
  sender_actor_id          TEXT NOT NULL REFERENCES actors(actor_id),
  created_at               INTEGER NOT NULL,
  acked_at                 INTEGER
) STRICT;

CREATE INDEX IF NOT EXISTS idx_pending_wakes_open ON pending_wakes(target_actor_id, trigger_seq) WHERE acked_at IS NULL;

CREATE TABLE IF NOT EXISTS memory_docs (
  doc_slug                 TEXT PRIMARY KEY,
  title                    TEXT NOT NULL,
  content_md               TEXT NOT NULL,
  revision                 INTEGER NOT NULL DEFAULT 1,
  pinned_in_prompt         INTEGER NOT NULL DEFAULT 0,
  updated_by_actor_id      TEXT NOT NULL REFERENCES actors(actor_id),
  updated_at               INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS command_receipts (
  node_id                  TEXT NOT NULL REFERENCES nodes(node_id),
  req_id                   TEXT NOT NULL,
  seq                      INTEGER,
  response_json            TEXT NOT NULL,
  created_at               INTEGER NOT NULL,
  PRIMARY KEY (node_id, req_id)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_command_receipts_created ON command_receipts(created_at);

CREATE TABLE IF NOT EXISTS event_log (
  seq                      INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type               TEXT NOT NULL,
  actor_id                 TEXT,
  payload_json             TEXT NOT NULL,
  created_at               INTEGER NOT NULL
) STRICT;
`

/** Escape >= 3 char user query for FTS5 trigram phrase matching (L1 §3.4). */
export function escapeTrigramPhrase(query: string): string {
  return `"${query.replaceAll('"', '""')}"`
}

/** Escape < 3 char user query for `LIKE ? ESCAPE '\'` substring matching (L1 §3.4). */
export function escapeLikePattern(query: string): string {
  return `%${query.replace(/[\\%_]/g, ch => `\\${ch}`)}%`
}

/**
 * Enforce L1 §3.3 retention bounds:
 * - `event_log`: keep latest `maxEvents` rows (default 10,000)
 * - `command_receipts`: keep latest `maxReceipts` rows (default 5,000)
 * - `pending_wakes`: delete acked rows older than `ackedWakeRetentionMs` (default 7 days)
 */
export function pruneHubRetention(
  db: DatabaseSync,
  opts: {
    nowMs: number
    maxEvents?: number
    maxReceipts?: number
    ackedWakeRetentionMs?: number
  },
): void {
  const maxEvents = opts.maxEvents ?? MAX_RETAINED_EVENTS
  const maxReceipts = opts.maxReceipts ?? MAX_RETAINED_RECEIPTS
  const wakeCutoff = opts.nowMs - (opts.ackedWakeRetentionMs ?? ACKED_WAKE_RETENTION_MS)

  db.exec('BEGIN IMMEDIATE')
  try {
    const maxSeqRow = db.prepare('SELECT MAX(seq) AS max_seq FROM event_log').get() as { max_seq: number | null } | undefined
    if (maxSeqRow?.max_seq !== null && maxSeqRow?.max_seq !== undefined && maxSeqRow.max_seq > maxEvents) {
      db.prepare('DELETE FROM event_log WHERE seq <= ?').run(maxSeqRow.max_seq - maxEvents)
    }

    const receiptCount = (
      db.prepare('SELECT COUNT(*) AS cnt FROM command_receipts').get() as { cnt: number }
    ).cnt
    if (receiptCount > maxReceipts) {
      const toDelete = receiptCount - maxReceipts
      db.prepare(`
        DELETE FROM command_receipts
        WHERE rowid IN (
          SELECT rowid FROM command_receipts ORDER BY created_at ASC, rowid ASC LIMIT ?
        )
      `).run(toDelete)
    }

    db.prepare('DELETE FROM pending_wakes WHERE acked_at IS NOT NULL AND acked_at <= ?').run(wakeCutoff)
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

/**
 * Idempotent schema migration for existing Hub SQLite databases (L1 v6.9):
 * 1. Deduplicate any legacy threads sharing the same `root_message_id`, then enforce `uq_threads_root_message`.
 * 2. Upgrade `pending_wakes` with `trigger_message_id` and `'thread_reply'` reason when opened on an older DB.
 */
export function migrateHubSchema(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    const dupRoots = db.prepare(`
      SELECT root_message_id
      FROM threads
      WHERE root_message_id IS NOT NULL
      GROUP BY root_message_id
      HAVING COUNT(*) > 1
    `).all() as { root_message_id: string }[]

    for (const { root_message_id: rootId } of dupRoots) {
      const rows = db.prepare(`
        SELECT thread_id, last_message_at
        FROM threads
        WHERE root_message_id = ?
        ORDER BY created_at ASC, thread_id ASC
      `).all(rootId) as { thread_id: string; last_message_at: number }[]
      const canonical = rows[0]
      if (!canonical) continue
      let maxLastAt = canonical.last_message_at
      for (const dup of rows.slice(1)) {
        if (dup.last_message_at > maxLastAt) maxLastAt = dup.last_message_at
        db.prepare('UPDATE messages SET thread_id = ? WHERE thread_id = ?').run(canonical.thread_id, dup.thread_id)
        db.prepare('UPDATE tasks SET source_thread_id = ? WHERE source_thread_id = ?').run(canonical.thread_id, dup.thread_id)
        db.prepare('UPDATE pending_wakes SET thread_id = ? WHERE thread_id = ?').run(canonical.thread_id, dup.thread_id)
        db.prepare('DELETE FROM threads WHERE thread_id = ?').run(dup.thread_id)
      }
      db.prepare('UPDATE threads SET last_message_at = ? WHERE thread_id = ?').run(maxLastAt, canonical.thread_id)
    }

    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_threads_root_message
      ON threads(root_message_id)
      WHERE root_message_id IS NOT NULL;
    `)

    const actorCols = db.prepare('PRAGMA table_info(actors)').all() as { name: string }[]
    if (!actorCols.some(c => c.name === 'profile_json')) {
      db.exec("ALTER TABLE actors ADD COLUMN profile_json TEXT NOT NULL DEFAULT '{}'")
    }

    const wakeCols = db.prepare('PRAGMA table_info(pending_wakes)').all() as { name: string }[]
    const hasTriggerMsgId = wakeCols.some(c => c.name === 'trigger_message_id')
    const wakeTableRow = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'pending_wakes'",
    ).get() as { sql?: string } | undefined
    const hasThreadReplyCheck = Boolean(wakeTableRow?.sql?.includes("'thread_reply'"))

    if (!hasTriggerMsgId || !hasThreadReplyCheck) {
      db.exec(`
        CREATE TABLE pending_wakes_v69 (
          wake_id                  TEXT PRIMARY KEY,
          target_actor_id          TEXT NOT NULL REFERENCES actors(actor_id),
          trigger_seq              INTEGER NOT NULL,
          trigger_message_id       TEXT,
          hop                      INTEGER NOT NULL,
          reason                   TEXT NOT NULL CHECK (reason IN ('mention', 'thread_reply', 'task_assigned', 'handoff', 'review_requested', 'changes_requested')),
          channel_id               TEXT NOT NULL,
          thread_id                TEXT,
          task_id                  TEXT,
          sender_actor_id          TEXT NOT NULL REFERENCES actors(actor_id),
          created_at               INTEGER NOT NULL,
          acked_at                 INTEGER
        ) STRICT;
      `)
      if (hasTriggerMsgId) {
        db.exec(`
          INSERT INTO pending_wakes_v69 (
            wake_id, target_actor_id, trigger_seq, trigger_message_id, hop, reason,
            channel_id, thread_id, task_id, sender_actor_id, created_at, acked_at
          )
          SELECT
            wake_id, target_actor_id, trigger_seq, trigger_message_id, hop, reason,
            channel_id, thread_id, task_id, sender_actor_id, created_at, acked_at
          FROM pending_wakes;
        `)
      } else {
        db.exec(`
          INSERT INTO pending_wakes_v69 (
            wake_id, target_actor_id, trigger_seq, trigger_message_id, hop, reason,
            channel_id, thread_id, task_id, sender_actor_id, created_at, acked_at
          )
          SELECT
            wake_id, target_actor_id, trigger_seq, NULL, hop, reason,
            channel_id, thread_id, task_id, sender_actor_id, created_at, acked_at
          FROM pending_wakes;
        `)
      }
      db.exec(`
        DROP TABLE pending_wakes;
        ALTER TABLE pending_wakes_v69 RENAME TO pending_wakes;
        CREATE INDEX IF NOT EXISTS idx_pending_wakes_open ON pending_wakes(target_actor_id, trigger_seq) WHERE acked_at IS NULL;
      `)
    }

    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

/**
 * Run L1 §3.2 schema creation and verify Chinese trigram FTS5 + special-char escaping (T0 V4).
 */
export function verifyHubSchema(dbPath: string): { ok: boolean; ftsHits: number } {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(HUB_SCHEMA_SQL)
    migrateHubSchema(db)
    const existing = db.prepare('SELECT id FROM room_meta WHERE id = 1').get()
    if (!existing) {
      const now = Date.now()
      db.exec('BEGIN IMMEDIATE')
      db.prepare('INSERT INTO room_meta (id, room_id, name, captain_node_id, created_at) VALUES (1, ?, ?, ?, ?)').run(
        'room_p0', 'P0 验证房间', 'node_0123456789abcdef', now,
      )
      db.prepare('INSERT INTO nodes (node_id, public_key_b64, display_name, role, status, joined_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        'node_0123456789abcdef', 'cDBfa2V5', 'Alice', 'captain', 'active', now, now,
      )
      db.prepare('INSERT INTO actors (actor_id, node_id, kind, handle, display_name, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        'act_alice', 'node_0123456789abcdef', 'human', 'alice', 'Alice', now,
      )
      db.prepare('INSERT INTO channels (channel_id, name, created_by_actor_id, created_at) VALUES (?, ?, ?, ?)').run(
        'ch_general', 'general', 'act_alice', now,
      )
      const seqRes = db.prepare('INSERT INTO event_log (event_type, actor_id, payload_json, created_at) VALUES (?, ?, ?, ?)').run(
        'message.posted', 'act_alice', '{}', now,
      )
      const seq = Number(seqRes.lastInsertRowid)
      db.prepare('INSERT INTO messages (message_id, seq, channel_id, sender_actor_id, kind, body_md, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        'msg_1', seq, 'ch_general', 'act_alice', 'chat', '@bob-api 请协助排查支付退款接口超时问题 task-1', now,
      )
      db.exec('COMMIT')
    }
    const cnHits = db.prepare(
      'SELECT m.seq FROM messages_fts f JOIN messages m ON m.seq = f.rowid WHERE messages_fts MATCH ?',
    ).all(escapeTrigramPhrase('支付退款接口'))
    const specialHits = db.prepare(
      'SELECT m.seq FROM messages_fts f JOIN messages m ON m.seq = f.rowid WHERE messages_fts MATCH ?',
    ).all(escapeTrigramPhrase('@bob-api'))
    return { ok: cnHits.length >= 1 && specialHits.length >= 1, ftsHits: cnHits.length + specialHits.length }
  } finally {
    db.close()
  }
}
