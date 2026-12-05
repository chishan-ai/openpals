import { chmodSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, extname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  ActorIdSchema,
  BASELINE_CHANNEL_MESSAGE_LIMIT,
  ClientEphemeralFrameSchema,
  CommandActionSchema,
  CommandFrameSchema,
  DEFAULT_GENERAL_CHANNEL_ID,
  HandleSchema,
  MAX_BASELINE_CHUNK_BYTES,
  MAX_EVENT_PAYLOAD_BYTES,
  createActorId,
  createChannelId,
  createMessageId,
  createRoomId,
  createThreadId,
  extractMentions,
  mintUuidV7Hex,
  type ActorId,
  type ActorView,
  type AgentActivityState,
  type AuthDecision,
  type BaselinePart,
  type ChannelId,
  type ChannelView,
  type ClientEphemeralFrame,
  type CommandAction,
  type CommandFrame,
  type CommandResultFrame,
  type DomainEvent,
  type Handle,
  type MemoryDocView,
  type MessageBlock,
  type MessageId,
  type MessageKind,
  type MessageView,
  type NodeId,
  type NodeRole,
  type PushFrame,
  type RoomId,
  type RoomMetaView,
  type TaskDepView,
  type TaskId,
  type TaskView,
  type ThreadId,
  type ThreadStatus,
  type ThreadView,
  type WakeView,
} from 'openpals-protocol'
import { generateSecretToken, type VerifiedAuthRequest } from 'openpals-protocol/node'
import {
  HubAuthManager,
  allocateUniqueHumanHandle,
  mapActorRow,
  mapNodeRow,
  type ActorRow,
  type NodeRow,
} from './auth.js'
import { HubRateLimiter, type RateLimitConfig } from './rate-limit.js'
import {
  HUB_SCHEMA_SQL,
  escapeLikePattern,
  escapeTrigramPhrase,
  migrateHubSchema,
  pruneHubRetention,
} from './schema.js'
import {
  HubCommandFailure,
  applyTaskTransitionInTx,
  getTaskDeps,
  mapTaskRow,
  nextTaskId,
  validateDependenciesDag,
  type TaskDepRow,
  type TaskRow,
} from './tasks.js'
import {
  ackResidentWakes,
  ackWakesForNode,
  insertPendingWake,
  openResidentWakes,
  openWakesForNode,
  resolveCausalHop,
} from './wakes.js'

const PRUNE_EVERY_COMMITS = 1_000
const utf8Encoder = new TextEncoder()

interface RoomMetaRow {
  id: number
  room_id: string
  name: string
  captain_node_id: string
  max_agent_hops: number
  created_at: number
}

interface ChannelRow {
  channel_id: string
  name: string
  topic: string
  archived: number
  created_by_actor_id: string
  created_at: number
}

interface ThreadRow {
  thread_id: string
  channel_id: string
  root_message_id: string | null
  title: string
  status: ThreadStatus
  last_message_at: number
  created_at: number
}

interface MessageRow {
  message_id: string
  seq: number
  channel_id: string
  thread_id: string | null
  sender_actor_id: string
  kind: MessageKind
  body_md: string
  mentions_json: string
  blocks_json: string
  hop: number
  wake_suppressed: number
  created_at: number
}

interface MemoryDocRow {
  doc_slug: string
  title: string
  content_md: string
  revision: number
  pinned_in_prompt: number
  updated_by_actor_id: string
  updated_at: number
}

function mapRoomMetaRow(row: RoomMetaRow): RoomMetaView {
  return {
    roomId: row.room_id as RoomId,
    name: row.name,
    captainNodeId: row.captain_node_id as NodeId,
    maxAgentHops: row.max_agent_hops,
    createdAt: row.created_at,
  }
}

function mapChannelRow(row: ChannelRow): ChannelView {
  return {
    channelId: row.channel_id as ChannelId,
    name: row.name as Handle,
    topic: row.topic,
    archived: row.archived === 1,
    createdByActorId: row.created_by_actor_id as ActorId,
    createdAt: row.created_at,
  }
}

function mapThreadRow(row: ThreadRow): ThreadView {
  return {
    threadId: row.thread_id as ThreadId,
    channelId: row.channel_id as ChannelId,
    ...(row.root_message_id === null ? {} : { rootMessageId: row.root_message_id as MessageId }),
    title: row.title,
    status: row.status,
    lastMessageAt: row.last_message_at,
    createdAt: row.created_at,
  }
}

function mapMessageRow(row: MessageRow): MessageView {
  return {
    messageId: row.message_id as MessageId,
    seq: row.seq,
    channelId: row.channel_id as ChannelId,
    ...(row.thread_id === null ? {} : { threadId: row.thread_id as ThreadId }),
    senderActorId: row.sender_actor_id as ActorId,
    kind: row.kind,
    bodyMd: row.body_md,
    mentions: JSON.parse(row.mentions_json) as Handle[],
    blocks: JSON.parse(row.blocks_json) as MessageBlock[],
    hop: row.hop,
    wakeSuppressed: row.wake_suppressed === 1,
    createdAt: row.created_at,
  }
}

function mapMemoryDocRow(row: MemoryDocRow): MemoryDocView {
  return {
    docSlug: row.doc_slug,
    title: row.title,
    contentMd: row.content_md,
    revision: row.revision,
    pinnedInPrompt: row.pinned_in_prompt === 1,
    updatedByActorId: row.updated_by_actor_id as ActorId,
    updatedAt: row.updated_at,
  }
}

function chunkFitsLimit(atSeq: number, index: number, part: BaselinePart, maxBytes: number): boolean {
  const paddedIndex = Math.max(index, 9_999)
  const sample = JSON.stringify({ kind: 'sync.baseline_chunk', atSeq, index: paddedIndex, part })
  return utf8Encoder.encode(sample).byteLength <= maxBytes
}

function splitBaselinePartToFit(
  atSeq: number,
  startIdx: number,
  part: BaselinePart,
  maxBytes: number,
): BaselinePart[] {
  if (chunkFitsLimit(atSeq, startIdx, part, maxBytes)) {
    return [part]
  }
  switch (part.type) {
    case 'room': {
      if (part.nodes.length > 1 && part.nodes.length >= part.actors.length) {
        const mid = Math.floor(part.nodes.length / 2)
        return [
          ...splitBaselinePartToFit(atSeq, startIdx, {
            type: 'room',
            room: part.room,
            nodes: part.nodes.slice(0, mid),
            actors: [],
          }, maxBytes),
          ...splitBaselinePartToFit(atSeq, startIdx + 1, {
            type: 'room',
            room: part.room,
            nodes: part.nodes.slice(mid),
            actors: part.actors,
          }, maxBytes),
        ]
      }
      if (part.actors.length <= 1) return [part]
      const mid = Math.floor(part.actors.length / 2)
      return [
        ...splitBaselinePartToFit(atSeq, startIdx, {
          type: 'room',
          room: part.room,
          nodes: part.nodes,
          actors: part.actors.slice(0, mid),
        }, maxBytes),
        ...splitBaselinePartToFit(atSeq, startIdx + 1, {
          type: 'room',
          room: part.room,
          nodes: [],
          actors: part.actors.slice(mid),
        }, maxBytes),
      ]
    }
    case 'channels': {
      if (part.channels.length > 1 && part.channels.length >= part.threads.length) {
        const mid = Math.floor(part.channels.length / 2)
        return [
          ...splitBaselinePartToFit(atSeq, startIdx, {
            type: 'channels',
            channels: part.channels.slice(0, mid),
            threads: [],
          }, maxBytes),
          ...splitBaselinePartToFit(atSeq, startIdx + 1, {
            type: 'channels',
            channels: part.channels.slice(mid),
            threads: part.threads,
          }, maxBytes),
        ]
      }
      if (part.threads.length <= 1) return [part]
      const mid = Math.floor(part.threads.length / 2)
      return [
        ...splitBaselinePartToFit(atSeq, startIdx, {
          type: 'channels',
          channels: part.channels,
          threads: part.threads.slice(0, mid),
        }, maxBytes),
        ...splitBaselinePartToFit(atSeq, startIdx + 1, {
          type: 'channels',
          channels: [],
          threads: part.threads.slice(mid),
        }, maxBytes),
      ]
    }
    case 'messages': {
      if (part.messages.length <= 1) return [part]
      const mid = Math.floor(part.messages.length / 2)
      return [
        ...splitBaselinePartToFit(atSeq, startIdx, { type: 'messages', channelId: part.channelId, messages: part.messages.slice(0, mid) }, maxBytes),
        ...splitBaselinePartToFit(atSeq, startIdx + 1, { type: 'messages', channelId: part.channelId, messages: part.messages.slice(mid) }, maxBytes),
      ]
    }
    case 'tasks': {
      if (part.tasks.length <= 1) return [part]
      const mid = Math.floor(part.tasks.length / 2)
      const leftTasks = part.tasks.slice(0, mid)
      const rightTasks = part.tasks.slice(mid)
      const leftSet = new Set(leftTasks.map(t => t.taskId))
      return [
        ...splitBaselinePartToFit(atSeq, startIdx, {
          type: 'tasks',
          tasks: leftTasks,
          deps: part.deps.filter(d => leftSet.has(d.taskId)),
        }, maxBytes),
        ...splitBaselinePartToFit(atSeq, startIdx + 1, {
          type: 'tasks',
          tasks: rightTasks,
          deps: part.deps.filter(d => !leftSet.has(d.taskId)),
        }, maxBytes),
      ]
    }
    case 'memory': {
      if (part.docs.length <= 1) return [part]
      const mid = Math.floor(part.docs.length / 2)
      return [
        ...splitBaselinePartToFit(atSeq, startIdx, { type: 'memory', docs: part.docs.slice(0, mid) }, maxBytes),
        ...splitBaselinePartToFit(atSeq, startIdx + 1, { type: 'memory', docs: part.docs.slice(mid) }, maxBytes),
      ]
    }
  }
}

export interface RoomHubCaptainInit {
  readonly nodeId: NodeId
  readonly publicKeyB64: string
  readonly displayName: string
  readonly handle?: Handle
}

export interface RoomHubOpenOptions {
  readonly roomId?: RoomId
  readonly name?: string
  readonly captain?: RoomHubCaptainInit
  readonly maxAgentHops?: number
  readonly relayDoorToken?: string
  readonly rateLimits?: RateLimitConfig
  readonly retentionLimits?: {
    readonly maxEvents?: number
    readonly maxReceipts?: number
    readonly ackedWakeRetentionMs?: number
  }
  readonly now?: () => number
  /** Called when an `onCommitted` listener throws (default: `process.emitWarning`). */
  readonly onListenerError?: (err: unknown) => void
}

export interface HubCommittedBatch {
  readonly events: Array<{ seq: number; event: DomainEvent }>
  readonly wakes: WakeView[]
  readonly ephemerals?: PushFrame[]
}

/**
 * Authoritative room domain engine & SQLite store running on captain's main thread (L1 §3, §5–§7; L2 §2.3).
 * Pure domain + SQLite (`node:sqlite`); zero network or crypto socket coupling.
 */
export class RoomHub {
  private readonly auth: HubAuthManager
  private readonly rateLimiter: HubRateLimiter
  private readonly listeners = new Set<(batch: HubCommittedBatch) => void>()
  private readonly onlineNodes = new Set<NodeId>()
  private readonly agentActivities = new Map<ActorId, AgentActivityState>()
  private readonly now: () => number
  private readonly retentionLimits?: RoomHubOpenOptions['retentionLimits']
  private readonly onListenerError: (err: unknown) => void
  private commitsSincePrune = 0
  private closed = false

  private constructor(
    private readonly db: DatabaseSync,
    public readonly dbPath: string,
    opts: RoomHubOpenOptions = {},
  ) {
    this.now = opts.now ?? (() => Date.now())
    this.retentionLimits = opts.retentionLimits
    this.onListenerError = opts.onListenerError
      ?? (err => process.emitWarning(`RoomHub onCommitted listener failed: ${err instanceof Error ? err.message : String(err)}`))
    this.rateLimiter = new HubRateLimiter(opts.rateLimits)
    this.auth = new HubAuthManager(
      this.db,
      opts.relayDoorToken ?? generateSecretToken(),
      this.now,
      events => this.notifyCommitted({ events, wakes: [] }),
    )

    const captainRow = this.db.prepare('SELECT captain_node_id FROM room_meta WHERE id = 1').get() as
      | { captain_node_id: string }
      | undefined
    if (captainRow) {
      this.onlineNodes.add(captainRow.captain_node_id as NodeId)
    }
  }

  static open(dirOrFile: string, init?: RoomHubOpenOptions): RoomHub {
    let dbPath: string
    if (extname(dirOrFile) === '.sqlite' || extname(dirOrFile) === '.db') {
      mkdirSync(dirname(dirOrFile), { recursive: true, mode: 0o700 })
      dbPath = dirOrFile
    } else {
      mkdirSync(dirOrFile, { recursive: true, mode: 0o700 })
      dbPath = join(dirOrFile, 'room.v1.sqlite')
    }

    const db = new DatabaseSync(dbPath)
    try {
      if (existsSync(dbPath) && statSync(dbPath).isFile()) {
        chmodSync(dbPath, 0o600)
      }
      db.exec(HUB_SCHEMA_SQL)
      migrateHubSchema(db)

      const nowFn = init?.now ?? (() => Date.now())
      const nowMs = nowFn()
      const existingMeta = db.prepare('SELECT * FROM room_meta WHERE id = 1').get() as RoomMetaRow | undefined

      if (!existingMeta) {
        if (!init?.name || !init?.captain) {
          throw new Error('RoomHub.open on a new database requires init.name and init.captain')
        }
        const roomId = init.roomId ?? createRoomId(nowMs)
        const maxHops = init.maxAgentHops ?? 6
        const cap = init.captain

        db.exec('BEGIN IMMEDIATE')
        try {
          db.prepare(
            'INSERT INTO room_meta (id, room_id, name, captain_node_id, max_agent_hops, created_at) VALUES (1, ?, ?, ?, ?, ?)',
          ).run(roomId, init.name.trim(), cap.nodeId, maxHops, nowMs)

          db.prepare(
            'INSERT INTO nodes (node_id, public_key_b64, display_name, role, status, joined_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          ).run(cap.nodeId, cap.publicKeyB64, cap.displayName.trim(), 'captain', 'active', nowMs, nowMs)

          const captainActorId = createActorId(nowMs)
          const captainHandle = allocateUniqueHumanHandle(db, cap.displayName, cap.handle)
          db.prepare(`
            INSERT INTO actors (
              actor_id, node_id, kind, owner_human_actor_id, handle, display_name,
              role_summary, capabilities_json, enabled, created_at
            ) VALUES (?, ?, 'human', NULL, ?, ?, '', '[]', 1, ?)
          `).run(captainActorId, cap.nodeId, captainHandle, cap.displayName.trim(), nowMs)

          db.prepare(
            'INSERT INTO channels (channel_id, name, topic, archived, created_by_actor_id, created_at) VALUES (?, ?, ?, 0, ?, ?)',
          ).run(DEFAULT_GENERAL_CHANNEL_ID, 'general', '', captainActorId, nowMs)

          db.exec('COMMIT')
        } catch (err) {
          db.exec('ROLLBACK')
          throw err
        }
      }

      pruneHubRetention(db, { nowMs, ...init?.retentionLimits })
      return new RoomHub(db, dbPath, init)
    } catch (err) {
      db.close()
      throw err
    }
  }

  get roomMeta(): RoomMetaView {
    const row = this.db.prepare('SELECT * FROM room_meta WHERE id = 1').get() as unknown as RoomMetaRow
    return mapRoomMetaRow(row)
  }

  get relayDoorToken(): string {
    return this.auth.currentRelayDoorToken
  }

  rotateRelayDoorToken(nextToken = generateSecretToken()): string {
    this.auth.setRelayDoorToken(nextToken)
    this.notifyCommitted({
      events: [],
      wakes: [],
      ephemerals: [{ kind: 'ephemeral', state: { type: 'door_token.rotated', relayDoorToken: nextToken } }],
    })
    return nextToken
  }

  createTicket(opts?: { maxUses?: number; ttlMs?: number; ticketId?: string }) {
    return this.auth.createTicket(opts)
  }

  revokeOpenTickets(): number {
    return this.auth.revokeOpenTickets()
  }

  openTicketsSummary() {
    return this.auth.getOpenTicketsSummary()
  }

  authenticate(req: VerifiedAuthRequest): AuthDecision {
    return this.auth.authenticate(req)
  }

  kickNode(nodeId: NodeId): { ok: boolean; newRelayDoorToken: string } {
    const res = this.auth.kickNode(nodeId)
    if (!res.ok) {
      return { ok: false, newRelayDoorToken: res.newRelayDoorToken }
    }
    this.onlineNodes.delete(nodeId)
    for (const [actorId] of this.agentActivities) {
      const ownerRow = this.db
        .prepare('SELECT node_id FROM actors WHERE actor_id = ?')
        .get(actorId) as { node_id: string } | undefined
      if (ownerRow?.node_id === nodeId) {
        this.agentActivities.delete(actorId)
      }
    }
    this.notifyCommitted({
      events: res.events,
      wakes: [],
      ephemerals: [
        { kind: 'ephemeral', state: { type: 'door_token.rotated', relayDoorToken: res.newRelayDoorToken } },
        { kind: 'ephemeral', state: { type: 'presence', onlineNodeIds: [...this.onlineNodes] } },
      ],
    })
    return { ok: true, newRelayDoorToken: res.newRelayDoorToken }
  }

  setNodeOnline(nodeId: NodeId, online: boolean): void {
    const nodeRow = this.db.prepare('SELECT status FROM nodes WHERE node_id = ?').get(nodeId) as
      | { status: string }
      | undefined
    if (online && nodeRow?.status !== 'active') return
    const changed = online ? !this.onlineNodes.has(nodeId) : this.onlineNodes.has(nodeId)
    if (online) {
      this.onlineNodes.add(nodeId)
    } else {
      this.onlineNodes.delete(nodeId)
      // Reset ephemeral activities of actors on the disconnected node to idle
      const actorRows = this.db
        .prepare('SELECT actor_id FROM actors WHERE node_id = ?')
        .all(nodeId) as unknown as Array<{ actor_id: string }>
      for (const a of actorRows) {
        this.agentActivities.delete(a.actor_id as ActorId)
      }
    }
    if (changed) {
      this.notifyCommitted({
        events: [],
        wakes: [],
        ephemerals: [{ kind: 'ephemeral', state: { type: 'presence', onlineNodeIds: [...this.onlineNodes] } }],
      })
    }
  }

  getOnlineNodeIds(): NodeId[] {
    return [...this.onlineNodes]
  }

  getAgentActivities(): AgentActivityState[] {
    return [...this.agentActivities.values()]
  }

  acceptEphemeral(nodeId: NodeId, rawFrame: ClientEphemeralFrame): void {
    const parsed = ClientEphemeralFrameSchema.safeParse(rawFrame)
    if (!parsed.success) return
    const frame = parsed.data
    const nodeRow = this.db.prepare('SELECT status FROM nodes WHERE node_id = ?').get(nodeId) as
      | { status: string }
      | undefined
    if (nodeRow?.status !== 'active') return

    const actorRow = this.db
      .prepare('SELECT node_id, enabled, kind FROM actors WHERE actor_id = ?')
      .get(frame.state.actorId) as { node_id: string; enabled: number; kind: string } | undefined
    if (!actorRow || actorRow.node_id !== nodeId || actorRow.enabled === 0 || actorRow.kind === 'human') {
      return
    }

    if (frame.state.phase === 'idle') {
      this.agentActivities.delete(frame.state.actorId)
    } else {
      this.agentActivities.set(frame.state.actorId, frame.state)
    }

    this.notifyCommitted({
      events: [],
      wakes: [],
      ephemerals: [{ kind: 'ephemeral', state: frame.state }],
    })
  }

  /**
   * Execute a network/member command inside a single SQLite transaction with `(nodeId, reqId)`
   * idempotency, strict node/actor ownership checks, and token-bucket rate limiting (L1 §3.1, §5.3; L2 §2.3).
   */
  execute(nodeId: NodeId, rawFrame: CommandFrame): CommandResultFrame {
    const parsed = CommandFrameSchema.safeParse(rawFrame)
    if (!parsed.success) {
      const reqId = typeof (rawFrame as { reqId?: unknown })?.reqId === 'string' && rawFrame.reqId.length > 0
        ? rawFrame.reqId
        : 'invalid_req'
      return {
        kind: 'err',
        reqId,
        code: 'VALIDATION_FAILED',
        message: parsed.error.issues[0]?.message ?? 'Invalid CommandFrame',
      }
    }
    const frame = parsed.data
    const nowMs = this.now()

    const nodeRow = this.db.prepare('SELECT * FROM nodes WHERE node_id = ?').get(nodeId) as NodeRow | undefined
    if (!nodeRow || nodeRow.status !== 'active') {
      return {
        kind: 'err',
        reqId: frame.reqId,
        code: 'FORBIDDEN',
        message: 'Calling node is not an active member of this room',
      }
    }

    const actorRow = this.db
      .prepare('SELECT * FROM actors WHERE actor_id = ?')
      .get(frame.actorId) as ActorRow | undefined
    if (
      !actorRow
      || actorRow.node_id !== nodeId
      || actorRow.enabled === 0
      || actorRow.kind === 'resident_agent'
    ) {
      return {
        kind: 'err',
        reqId: frame.reqId,
        code: 'FORBIDDEN',
        message: 'Actor does not belong to calling node, is disabled, or is a resident agent',
      }
    }
    const caller = mapActorRow(actorRow)

    // Read commands do not write `event_log` or `command_receipts` (L1 §3.1 line 90)
    if (frame.action.type === 'history.page' || frame.action.type === 'search.messages') {
      if (!this.rateLimiter.tryAcquire(nodeId, frame.actorId, nowMs)) {
        return { kind: 'err', reqId: frame.reqId, code: 'RATE_LIMITED', message: 'Rate limit exceeded' }
      }
      return this.executeReadAction(frame.reqId, frame.action)
    }

    // Fast check for idempotent replay before consuming rate-limit tokens
    const existingReceipt = this.db
      .prepare('SELECT response_json FROM command_receipts WHERE node_id = ? AND req_id = ?')
      .get(nodeId, frame.reqId) as { response_json: string } | undefined
    if (existingReceipt) {
      return JSON.parse(existingReceipt.response_json) as CommandResultFrame
    }

    if (!this.rateLimiter.tryAcquire(nodeId, frame.actorId, nowMs)) {
      return { kind: 'err', reqId: frame.reqId, code: 'RATE_LIMITED', message: 'Rate limit exceeded' }
    }

    return this.executeWriteTransaction({
      nodeId,
      reqId: frame.reqId,
      caller,
      callerNodeRole: nodeRow.role,
      action: frame.action,
      causeSeqs: frame.causeSeqs,
      recordReceipt: true,
      nowMs,
    })
  }

  /**
   * Register or update a captain-hosted resident public agent (`kind = 'resident_agent'`, L1 §2.2, P2.1).
   */
  upsertResidentAgent(opts: {
    actorId?: ActorId
    handle: Handle
    displayName: string
    roleSummary: string
    capabilities?: string[]
    residentDailyTokens?: number
    enabled?: boolean
  }): ActorView {
    const nowMs = this.now()
    if (opts.actorId !== undefined && !ActorIdSchema.safeParse(opts.actorId).success) {
      throw new HubCommandFailure('VALIDATION_FAILED', `Invalid resident actorId: ${String(opts.actorId)}`)
    }
    if (!HandleSchema.safeParse(opts.handle).success) {
      throw new HubCommandFailure('VALIDATION_FAILED', `Invalid resident handle: ${String(opts.handle)}`)
    }
    const displayName = typeof opts.displayName === 'string' ? opts.displayName.trim() : ''
    if (displayName.length === 0 || displayName.length > 80) {
      throw new HubCommandFailure('VALIDATION_FAILED', 'Resident displayName must be 1..80 non-whitespace chars')
    }
    if (typeof opts.roleSummary !== 'string' || opts.roleSummary.length > 500) {
      throw new HubCommandFailure('VALIDATION_FAILED', 'Resident roleSummary must be <= 500 chars')
    }
    if (
      opts.capabilities !== undefined
      && (!Array.isArray(opts.capabilities)
        || opts.capabilities.length > 32
        || opts.capabilities.some(c => typeof c !== 'string' || c.length < 1 || c.length > 64))
    ) {
      throw new HubCommandFailure('VALIDATION_FAILED', 'Invalid resident capabilities list')
    }
    if (
      opts.residentDailyTokens !== undefined
      && (!Number.isInteger(opts.residentDailyTokens) || opts.residentDailyTokens <= 0)
    ) {
      throw new HubCommandFailure('VALIDATION_FAILED', 'residentDailyTokens must be a positive integer')
    }

    const captainNodeId = this.roomMeta.captainNodeId
    const targetId = opts.actorId ?? createActorId(nowMs)
    const enabledBool = opts.enabled ?? true
    let actor!: ActorView
    let seq = 0

    this.db.exec('BEGIN IMMEDIATE')
    try {
      const clash = this.db
        .prepare('SELECT actor_id FROM actors WHERE handle = ?')
        .get(opts.handle) as { actor_id: string } | undefined
      if (clash && clash.actor_id !== targetId) {
        throw new HubCommandFailure('HANDLE_TAKEN', `Handle @${opts.handle} is already taken`)
      }

      const existing = this.db.prepare('SELECT * FROM actors WHERE actor_id = ?').get(targetId) as ActorRow | undefined
      if (existing && existing.kind !== 'resident_agent') {
        throw new HubCommandFailure('FORBIDDEN', `Actor ${targetId} is not a resident_agent`)
      }

      const seqRes = this.db
        .prepare('INSERT INTO event_log (event_type, actor_id, payload_json, created_at) VALUES (?, ?, ?, ?)')
        .run('actor.upserted', targetId, '{}', nowMs)
      seq = Number(seqRes.lastInsertRowid)

      const enabledInt = enabledBool ? 1 : 0
      if (!existing) {
        this.db
          .prepare(`
            INSERT INTO actors (
              actor_id, node_id, kind, owner_human_actor_id, handle, display_name,
              role_summary, capabilities_json, enabled, resident_daily_tokens, created_at
            ) VALUES (?, ?, 'resident_agent', NULL, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            targetId,
            captainNodeId,
            opts.handle,
            displayName,
            opts.roleSummary,
            JSON.stringify(opts.capabilities ?? []),
            enabledInt,
            opts.residentDailyTokens ?? null,
            nowMs,
          )
      } else {
        this.db
          .prepare(`
            UPDATE actors
            SET handle = ?, display_name = ?, role_summary = ?, capabilities_json = ?,
                enabled = ?, resident_daily_tokens = ?
            WHERE actor_id = ?
          `)
          .run(
            opts.handle,
            displayName,
            opts.roleSummary,
            JSON.stringify(opts.capabilities ?? []),
            enabledInt,
            opts.residentDailyTokens ?? existing.resident_daily_tokens,
            targetId,
          )
      }

      actor = mapActorRow(this.db.prepare('SELECT * FROM actors WHERE actor_id = ?').get(targetId) as unknown as ActorRow)
      const evt: DomainEvent = { type: 'actor.upserted', actor }
      const payloadJson = JSON.stringify(evt)
      if (utf8Encoder.encode(payloadJson).byteLength > MAX_EVENT_PAYLOAD_BYTES) {
        throw new HubCommandFailure('VALIDATION_FAILED', 'Resident actor event exceeds 112 KiB limit')
      }
      this.db.prepare('UPDATE event_log SET payload_json = ? WHERE seq = ?').run(payloadJson, seq)
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }

    if (!enabledBool) {
      this.agentActivities.delete(targetId)
    }

    this.notifyCommitted({ events: [{ seq, event: { type: 'actor.upserted', actor } }], wakes: [] })
    return actor
  }

  /**
   * Dedicated in-process entry point for captain-hosted resident public agents (L2 §2.3, P2.1).
   */
  executeResident(
    actorId: ActorId,
    rawAction: CommandAction,
    causeSeqs?: number[],
  ): CommandResultFrame {
    const reqId = `res_${mintUuidV7Hex(this.now())}`
    const parsed = CommandActionSchema.safeParse(rawAction)
    if (!parsed.success) {
      return {
        kind: 'err',
        reqId,
        code: 'VALIDATION_FAILED',
        message: parsed.error.issues[0]?.message ?? 'Invalid CommandAction',
      }
    }
    const actorRow = this.db.prepare('SELECT * FROM actors WHERE actor_id = ?').get(actorId) as ActorRow | undefined
    if (!actorRow || actorRow.kind !== 'resident_agent' || actorRow.enabled === 0) {
      return {
        kind: 'err',
        reqId,
        code: 'FORBIDDEN',
        message: 'Actor is not an enabled resident agent',
      }
    }
    const action = parsed.data
    if (action.type === 'history.page' || action.type === 'search.messages') {
      return this.executeReadAction(reqId, action)
    }

    return this.executeWriteTransaction({
      nodeId: actorRow.node_id as NodeId,
      reqId,
      caller: mapActorRow(actorRow),
      // L1 v6.4 §5.3: resident agents are authorized as ordinary members (no captain privileges)
      callerNodeRole: 'member',
      action,
      causeSeqs,
      recordReceipt: false,
      nowMs: this.now(),
    })
  }

  private executeReadAction(
    reqId: string,
    action: Extract<CommandAction, { type: 'history.page' | 'search.messages' }>,
  ): CommandResultFrame {
    this.db.exec('BEGIN')
    try {
      if (action.type === 'history.page') {
        const ch = this.db
          .prepare('SELECT channel_id FROM channels WHERE channel_id = ?')
          .get(action.channelId) as { channel_id: string } | undefined
        if (!ch) {
          this.db.exec('COMMIT')
          return { kind: 'err', reqId, code: 'NOT_FOUND', message: `Channel ${action.channelId} not found` }
        }

        const clauses = ['channel_id = ?']
        const args: Array<string | number> = [action.channelId]
        if (action.threadId !== undefined) {
          clauses.push('thread_id = ?')
          args.push(action.threadId)
        }
        if (action.beforeSeq !== undefined) {
          clauses.push('seq < ?')
          args.push(action.beforeSeq)
        }
        args.push(action.limit + 1)

        const rows = this.db
          .prepare(`SELECT * FROM messages WHERE ${clauses.join(' AND ')} ORDER BY seq DESC LIMIT ?`)
          .all(...args) as unknown as MessageRow[]
        this.db.exec('COMMIT')

        const hasMore = rows.length > action.limit
        const slice = hasMore ? rows.slice(0, action.limit) : rows
        const nextBeforeSeq = hasMore ? slice.at(-1)?.seq : undefined
        const chronological = slice.reverse().map(mapMessageRow)
        return {
          kind: 'ack',
          reqId,
          data: {
            messages: chronological,
            ...(nextBeforeSeq === undefined ? {} : { nextBeforeSeq }),
          },
        }
      }

      // `search.messages` (L1 §3.4: >= 3 chars -> trigram phrase MATCH; < 3 chars -> parameterized LIKE ESCAPE '\')
      const trimmed = action.query.trim()
      const clauses: string[] = []
      const args: Array<string | number> = []

      let sql: string
      if ([...trimmed].length >= 3) {
        clauses.push('messages_fts MATCH ?')
        args.push(escapeTrigramPhrase(trimmed))
        if (action.channelId !== undefined) {
          clauses.push('m.channel_id = ?')
          args.push(action.channelId)
        }
        if (action.threadId !== undefined) {
          clauses.push('m.thread_id = ?')
          args.push(action.threadId)
        }
        if (action.beforeSeq !== undefined) {
          clauses.push('m.seq < ?')
          args.push(action.beforeSeq)
        }
        args.push(action.limit + 1)
        sql = `
          SELECT m.*
          FROM messages_fts f
          JOIN messages m ON m.seq = f.rowid
          WHERE ${clauses.join(' AND ')}
          ORDER BY m.seq DESC
          LIMIT ?
        `
      } else {
        clauses.push("m.body_md LIKE ? ESCAPE '\\'")
        args.push(escapeLikePattern(trimmed))
        if (action.channelId !== undefined) {
          clauses.push('m.channel_id = ?')
          args.push(action.channelId)
        }
        if (action.threadId !== undefined) {
          clauses.push('m.thread_id = ?')
          args.push(action.threadId)
        }
        if (action.beforeSeq !== undefined) {
          clauses.push('m.seq < ?')
          args.push(action.beforeSeq)
        }
        args.push(action.limit + 1)
        sql = `
          SELECT m.*
          FROM messages m
          WHERE ${clauses.join(' AND ')}
          ORDER BY m.seq DESC
          LIMIT ?
        `
      }

      const rows = this.db.prepare(sql).all(...args) as unknown as MessageRow[]
      this.db.exec('COMMIT')

      const hasMore = rows.length > action.limit
      const slice = hasMore ? rows.slice(0, action.limit) : rows
      const nextBeforeSeq = hasMore ? slice.at(-1)?.seq : undefined
      return {
        kind: 'ack',
        reqId,
        data: {
          messages: slice.map(mapMessageRow),
          ...(nextBeforeSeq === undefined ? {} : { nextBeforeSeq }),
        },
      }
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  private executeWriteTransaction(params: {
    nodeId: NodeId
    reqId: string
    caller: ActorView
    callerNodeRole: NodeRole
    action: Exclude<CommandAction, { type: 'history.page' | 'search.messages' }>
    causeSeqs?: readonly number[]
    recordReceipt: boolean
    nowMs: number
  }): CommandResultFrame {
    const { nodeId, reqId, caller, callerNodeRole, action, causeSeqs, recordReceipt, nowMs } = params
    const committedEvents: Array<{ seq: number; event: DomainEvent }> = []
    const committedWakes: WakeView[] = []

    const reserveSeq = (eventType: DomainEvent['type']): number => {
      const res = this.db
        .prepare('INSERT INTO event_log (event_type, actor_id, payload_json, created_at) VALUES (?, ?, ?, ?)')
        .run(eventType, caller.actorId, '{}', nowMs)
      return Number(res.lastInsertRowid)
    }

    const finalizeEvent = (seq: number, event: DomainEvent): void => {
      const payloadJson = JSON.stringify(event)
      const payloadBytes = utf8Encoder.encode(payloadJson).byteLength
      if (payloadBytes > MAX_EVENT_PAYLOAD_BYTES) {
        throw new HubCommandFailure(
          'VALIDATION_FAILED',
          `Event payload is ${payloadBytes} bytes, exceeding the ${MAX_EVENT_PAYLOAD_BYTES}-byte limit`,
        )
      }
      this.db.prepare('UPDATE event_log SET payload_json = ? WHERE seq = ?').run(payloadJson, seq)
      committedEvents.push({ seq, event })
    }

    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (recordReceipt) {
        const dup = this.db
          .prepare('SELECT response_json FROM command_receipts WHERE node_id = ? AND req_id = ?')
          .get(nodeId, reqId) as { response_json: string } | undefined
        if (dup) {
          this.db.exec('COMMIT')
          return JSON.parse(dup.response_json) as CommandResultFrame
        }
      }

      if (caller.kind === 'resident_agent' && action.type === 'wake.ack') {
        throw new HubCommandFailure('FORBIDDEN', 'Resident agents cannot execute wake.ack')
      }
      if (
        (action.type === 'actor.upsert_agent' || action.type === 'actor.set_enabled')
        && caller.kind !== 'human'
      ) {
        throw new HubCommandFailure('FORBIDDEN', `Only human actors can execute ${action.type}`)
      }

      this.db.prepare('UPDATE nodes SET last_seen_at = ? WHERE node_id = ?').run(nowMs, nodeId)
      const meta = this.roomMeta
      const hop = caller.kind === 'human' ? 0 : resolveCausalHop(this.db, causeSeqs)

      let response: CommandResultFrame

      switch (action.type) {
        case 'wake.ack': {
          const ackedCount = ackWakesForNode(this.db, nodeId, action.wakeIds, nowMs)
          response = { kind: 'ack', reqId, data: { ackedCount } }
          break
        }

        case 'channel.create': {
          const dupCh = this.db
            .prepare('SELECT channel_id FROM channels WHERE name = ?')
            .get(action.name) as { channel_id: string } | undefined
          if (dupCh) {
            throw new HubCommandFailure('HANDLE_TAKEN', `Channel #${action.name} already exists`)
          }
          const seq = reserveSeq('channel.upserted')
          const channelId = createChannelId(nowMs)
          this.db
            .prepare('INSERT INTO channels (channel_id, name, topic, archived, created_by_actor_id, created_at) VALUES (?, ?, ?, 0, ?, ?)')
            .run(channelId, action.name, action.topic ?? '', caller.actorId, nowMs)
          const channel = mapChannelRow(
            this.db.prepare('SELECT * FROM channels WHERE channel_id = ?').get(channelId) as unknown as ChannelRow,
          )
          finalizeEvent(seq, { type: 'channel.upserted', channel })
          response = { kind: 'ack', reqId, seq, data: { channel } }
          break
        }

        case 'thread.set_status': {
          const thRow = this.db
            .prepare('SELECT * FROM threads WHERE thread_id = ?')
            .get(action.threadId) as ThreadRow | undefined
          if (!thRow) {
            throw new HubCommandFailure('NOT_FOUND', `Thread ${action.threadId} does not exist`)
          }
          const seq = reserveSeq('thread.upserted')
          this.db
            .prepare('UPDATE threads SET status = ? WHERE thread_id = ?')
            .run(action.status, action.threadId)
          const thread = mapThreadRow(
            this.db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(action.threadId) as unknown as ThreadRow,
          )
          finalizeEvent(seq, { type: 'thread.upserted', thread })
          response = { kind: 'ack', reqId, seq, data: { thread } }
          break
        }

        case 'message.send': {
          const chRow = this.db
            .prepare('SELECT * FROM channels WHERE channel_id = ?')
            .get(action.channelId) as ChannelRow | undefined
          if (!chRow) {
            throw new HubCommandFailure('NOT_FOUND', `Channel ${action.channelId} does not exist`)
          }
          if (chRow.archived === 1) {
            throw new HubCommandFailure('INVALID_TRANSITION', `Channel #${chRow.name} is archived`)
          }

          let resolvedThreadId: ThreadId | undefined = action.threadId
          let newlyCreatedThread: ThreadView | undefined
          let touchedThread: ThreadView | undefined

          if (action.replyToMessageId !== undefined) {
            const rootMsg = this.db
              .prepare('SELECT * FROM messages WHERE message_id = ? AND channel_id = ?')
              .get(action.replyToMessageId, action.channelId) as MessageRow | undefined
            if (!rootMsg) {
              throw new HubCommandFailure(
                'NOT_FOUND',
                `Reply target message ${action.replyToMessageId} not found in channel ${action.channelId}`,
              )
            }
            if (rootMsg.thread_id !== null) {
              if (resolvedThreadId !== undefined && resolvedThreadId !== rootMsg.thread_id) {
                throw new HubCommandFailure(
                  'VALIDATION_FAILED',
                  'threadId conflicts with replyToMessageId existing thread',
                )
              }
              resolvedThreadId = rootMsg.thread_id as ThreadId
            } else {
              const existingThread = this.db
                .prepare('SELECT thread_id FROM threads WHERE root_message_id = ? AND channel_id = ?')
                .get(rootMsg.message_id, action.channelId) as { thread_id: string } | undefined
              if (existingThread !== undefined) {
                if (resolvedThreadId !== undefined && resolvedThreadId !== existingThread.thread_id) {
                  throw new HubCommandFailure(
                    'VALIDATION_FAILED',
                    'threadId conflicts with replyToMessageId existing thread',
                  )
                }
                resolvedThreadId = existingThread.thread_id as ThreadId
              } else {
                if (resolvedThreadId !== undefined) {
                  throw new HubCommandFailure(
                    'VALIDATION_FAILED',
                    'Cannot specify both threadId and a threadless replyToMessageId',
                  )
                }
                const newThreadId = createThreadId(nowMs)
                const rawTitle = rootMsg.body_md.replace(/\s+/g, ' ').trim().slice(0, 80)
                this.db
                  .prepare(`
                    INSERT INTO threads (thread_id, channel_id, root_message_id, title, status, last_message_at, created_at)
                    VALUES (?, ?, ?, ?, 'open', ?, ?)
                  `)
                  .run(newThreadId, action.channelId, rootMsg.message_id, rawTitle, nowMs, nowMs)
                resolvedThreadId = newThreadId
                newlyCreatedThread = mapThreadRow(
                  this.db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(newThreadId) as unknown as ThreadRow,
                )
              }
            }
          }

          if (resolvedThreadId !== undefined && newlyCreatedThread === undefined) {
            const thRow = this.db
              .prepare('SELECT * FROM threads WHERE thread_id = ? AND channel_id = ?')
              .get(resolvedThreadId, action.channelId) as ThreadRow | undefined
            if (!thRow) {
              throw new HubCommandFailure(
                'NOT_FOUND',
                `Thread ${resolvedThreadId} not found in channel ${action.channelId}`,
              )
            }
            this.db.prepare('UPDATE threads SET last_message_at = ? WHERE thread_id = ?').run(nowMs, resolvedThreadId)
            // L1 v6.4 §3.1: the refreshed thread rides on the same `message.posted` (still one seq)
            touchedThread = mapThreadRow(
              this.db.prepare('SELECT * FROM threads WHERE thread_id = ?').get(resolvedThreadId) as unknown as ThreadRow,
            )
          }

          const activeActorRows = this.db
            .prepare('SELECT * FROM actors WHERE enabled = 1')
            .all() as unknown as ActorRow[]
          const actorByHandle = new Map(activeActorRows.map(r => [r.handle, r]))
          const rawMentions = extractMentions(action.bodyMd, caller.handle, actorByHandle.keys())
          const mentionedActors: ActorRow[] = []
          const validHandles: Handle[] = []
          const offlineMentions: Handle[] = []

          for (const h of rawMentions) {
            const targetRow = actorByHandle.get(h)
            if (!targetRow) continue
            validHandles.push(h)
            mentionedActors.push(targetRow)
            const isOnline = targetRow.kind === 'resident_agent'
              || this.onlineNodes.has(targetRow.node_id as NodeId)
            if (!isOnline) {
              offlineMentions.push(h)
            }
          }

          const wakeSuppressed = hop > meta.maxAgentHops
          const seq = reserveSeq('message.posted')
          const messageId = createMessageId(nowMs)
          const blocks = action.blocks ?? []

          this.db
            .prepare(`
              INSERT INTO messages (
                message_id, seq, channel_id, thread_id, sender_actor_id, kind,
                body_md, mentions_json, blocks_json, hop, wake_suppressed, created_at
              ) VALUES (?, ?, ?, ?, ?, 'chat', ?, ?, ?, ?, ?, ?)
            `)
            .run(
              messageId,
              seq,
              action.channelId,
              resolvedThreadId ?? null,
              caller.actorId,
              action.bodyMd,
              JSON.stringify(validHandles),
              JSON.stringify(blocks),
              hop,
              wakeSuppressed ? 1 : 0,
              nowMs,
            )

          if (!wakeSuppressed) {
            for (const targetRow of mentionedActors) {
              if (targetRow.kind === 'human' || targetRow.actor_id === caller.actorId) continue
              committedWakes.push(
                insertPendingWake(this.db, {
                  targetActorId: targetRow.actor_id as ActorId,
                  triggerSeq: seq,
                  triggerMessageId: messageId,
                  hop,
                  reason: 'mention',
                  channelId: action.channelId,
                  threadId: resolvedThreadId,
                  senderActorId: caller.actorId,
                  nowMs,
                }),
              )
            }

            // Phase 2: Implicit `thread_reply` wakeup ONLY for human replies in a single-agent thread
            // when no explicit `@mention` was written and `suppressImplicitWake` is not set.
            if (
              caller.kind === 'human'
              && resolvedThreadId !== undefined
              && mentionedActors.length === 0
              && action.suppressImplicitWake !== true
            ) {
              const threadForWake = newlyCreatedThread ?? touchedThread
              const rootMsgId = threadForWake?.rootMessageId ?? null
              const priorRows = (
                rootMsgId !== null
                  ? this.db
                      .prepare(
                        'SELECT sender_actor_id, mentions_json FROM messages WHERE (thread_id = ? OR message_id = ?) AND message_id != ?',
                      )
                      .all(resolvedThreadId, rootMsgId, messageId)
                  : this.db
                      .prepare('SELECT sender_actor_id, mentions_json FROM messages WHERE thread_id = ? AND message_id != ?')
                      .all(resolvedThreadId, messageId)
              ) as unknown as { sender_actor_id: string; mentions_json: string }[]

              const activeActorById = new Map(activeActorRows.map(r => [r.actor_id, r]))
              const participantAgentIds = new Set<ActorId>()
              for (const row of priorRows) {
                const senderRow = activeActorById.get(row.sender_actor_id)
                if (senderRow && senderRow.kind !== 'human') {
                  participantAgentIds.add(senderRow.actor_id as ActorId)
                }
                try {
                  const handles = JSON.parse(row.mentions_json) as unknown
                  if (Array.isArray(handles)) {
                    for (const h of handles) {
                      if (typeof h !== 'string') continue
                      const target = actorByHandle.get(h)
                      if (target && target.kind !== 'human') {
                        participantAgentIds.add(target.actor_id as ActorId)
                      }
                    }
                  }
                } catch {
                  // Ignore malformed mentions_json
                }
              }

              if (participantAgentIds.size === 1) {
                const [soleAgentId] = participantAgentIds
                if (soleAgentId !== undefined && soleAgentId !== caller.actorId) {
                  committedWakes.push(
                    insertPendingWake(this.db, {
                      targetActorId: soleAgentId,
                      triggerSeq: seq,
                      triggerMessageId: messageId,
                      hop,
                      reason: 'thread_reply',
                      channelId: action.channelId,
                      threadId: resolvedThreadId,
                      senderActorId: caller.actorId,
                      nowMs,
                    }),
                  )
                }
              }
            }
          }

          const message = mapMessageRow(
            this.db.prepare('SELECT * FROM messages WHERE message_id = ?').get(messageId) as unknown as MessageRow,
          )
          const threadForEvent = newlyCreatedThread ?? touchedThread
          finalizeEvent(seq, {
            type: 'message.posted',
            message,
            ...(threadForEvent === undefined ? {} : { thread: threadForEvent }),
          })

          response = {
            kind: 'ack',
            reqId,
            seq,
            data: {
              messageId,
              seq,
              channel: chRow.name,
              ...(resolvedThreadId === undefined ? {} : { threadId: resolvedThreadId }),
              offlineMentions,
              wakeSuppressed,
            },
          }
          break
        }

        case 'task.create': {
          const taskId = nextTaskId(this.db)
          if (action.sourceThreadId !== undefined) {
            const th = this.db
              .prepare('SELECT thread_id FROM threads WHERE thread_id = ?')
              .get(action.sourceThreadId) as { thread_id: string } | undefined
            if (!th) {
              throw new HubCommandFailure('NOT_FOUND', `Source thread ${action.sourceThreadId} does not exist`)
            }
          }

          let assigneeKind: ActorView['kind'] | undefined
          if (action.assigneeActorId !== undefined) {
            const aRow = this.db
              .prepare('SELECT kind, enabled FROM actors WHERE actor_id = ?')
              .get(action.assigneeActorId) as { kind: ActorView['kind']; enabled: number } | undefined
            if (!aRow) throw new HubCommandFailure('NOT_FOUND', `Assignee ${action.assigneeActorId} does not exist`)
            if (aRow.enabled === 0) throw new HubCommandFailure('VALIDATION_FAILED', `Assignee ${action.assigneeActorId} is disabled`)
            assigneeKind = aRow.kind
          }

          if (action.reviewerActorId !== undefined) {
            const rRow = this.db
              .prepare('SELECT enabled FROM actors WHERE actor_id = ?')
              .get(action.reviewerActorId) as { enabled: number } | undefined
            if (!rRow) throw new HubCommandFailure('NOT_FOUND', `Reviewer ${action.reviewerActorId} does not exist`)
            if (rRow.enabled === 0) throw new HubCommandFailure('VALIDATION_FAILED', `Reviewer ${action.reviewerActorId} is disabled`)
          }

          const validDeps = action.blockedBy !== undefined && action.blockedBy.length > 0
            ? validateDependenciesDag(this.db, taskId, action.blockedBy)
            : []

          const seq = reserveSeq('task.upserted')
          const initialStatus = action.assigneeActorId !== undefined ? 'in_progress' : 'pending'
          this.db
            .prepare(`
              INSERT INTO tasks (
                task_id, revision, subject, description, status, owner_actor_id, reviewer_actor_id,
                creator_actor_id, source_thread_id, write_scopes_json, git_ref_json, result_summary,
                last_hop, updated_at, created_at
              ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, '{}', '', ?, ?, ?)
            `)
            .run(
              taskId,
              action.subject,
              action.description,
              initialStatus,
              action.assigneeActorId ?? null,
              action.reviewerActorId ?? null,
              caller.actorId,
              action.sourceThreadId ?? null,
              JSON.stringify(action.writeScopes ?? []),
              hop,
              nowMs,
              nowMs,
            )

          const insDep = this.db.prepare('INSERT INTO task_deps (task_id, depends_on_task_id) VALUES (?, ?)')
          for (const depId of validDeps) {
            insDep.run(taskId, depId)
          }

          if (
            action.assigneeActorId !== undefined
            && assigneeKind !== undefined
            && assigneeKind !== 'human'
            && action.assigneeActorId !== caller.actorId
            && hop <= meta.maxAgentHops
          ) {
            committedWakes.push(
              insertPendingWake(this.db, {
                targetActorId: action.assigneeActorId,
                triggerSeq: seq,
                hop,
                reason: 'task_assigned',
                channelId: this.resolveWakeChannelForThread(action.sourceThreadId),
                threadId: action.sourceThreadId,
                taskId,
                senderActorId: caller.actorId,
                nowMs,
              }),
            )
          }

          const task = mapTaskRow(
            this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId) as unknown as TaskRow,
          )
          const deps = getTaskDeps(this.db, taskId)
          finalizeEvent(seq, { type: 'task.upserted', task, deps })
          response = { kind: 'ack', reqId, seq, data: { task, deps } }
          break
        }

        case 'task.transition': {
          const outcome = applyTaskTransitionInTx(this.db, {
            caller,
            callerNodeRole,
            taskId: action.taskId,
            expectedRevision: action.expectedRevision,
            transition: action.transition,
            hop,
            nowMs,
          })
          const seq = reserveSeq('task.upserted')

          if (outcome.wake !== undefined && hop <= meta.maxAgentHops) {
            committedWakes.push(
              insertPendingWake(this.db, {
                targetActorId: outcome.wake.targetActorId,
                triggerSeq: seq,
                hop,
                reason: outcome.wake.reason,
                channelId: this.resolveWakeChannelForThread(outcome.task.sourceThreadId),
                threadId: outcome.task.sourceThreadId,
                taskId: outcome.task.taskId,
                senderActorId: caller.actorId,
                nowMs,
              }),
            )
          }

          finalizeEvent(seq, { type: 'task.upserted', task: outcome.task, deps: outcome.deps })
          response = { kind: 'ack', reqId, seq, data: { task: outcome.task, deps: outcome.deps } }
          break
        }

        case 'memory.write': {
          const existingDoc = this.db
            .prepare('SELECT * FROM memory_docs WHERE doc_slug = ?')
            .get(action.docSlug) as MemoryDocRow | undefined
          if (!existingDoc) {
            if (action.expectedRevision !== 0) {
              throw new HubCommandFailure(
                'CAS_CONFLICT',
                `Document ${action.docSlug} does not exist (expectedRevision must be 0 to create)`,
              )
            }
          } else if (existingDoc.revision !== action.expectedRevision) {
            throw new HubCommandFailure(
              'CAS_CONFLICT',
              `Document ${action.docSlug} is at revision ${existingDoc.revision}, expected ${action.expectedRevision}`,
              mapMemoryDocRow(existingDoc),
            )
          }

          const seq = reserveSeq('memory.upserted')
          const nextRev = (existingDoc?.revision ?? 0) + 1
          const pinned = action.pinnedInPrompt !== undefined
            ? (action.pinnedInPrompt ? 1 : 0)
            : (existingDoc?.pinned_in_prompt ?? 0)

          if (!existingDoc) {
            this.db
              .prepare(`
                INSERT INTO memory_docs (doc_slug, title, content_md, revision, pinned_in_prompt, updated_by_actor_id, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
              `)
              .run(action.docSlug, action.title, action.contentMd, nextRev, pinned, caller.actorId, nowMs)
          } else {
            this.db
              .prepare(`
                UPDATE memory_docs
                SET title = ?, content_md = ?, revision = ?, pinned_in_prompt = ?, updated_by_actor_id = ?, updated_at = ?
                WHERE doc_slug = ?
              `)
              .run(action.title, action.contentMd, nextRev, pinned, caller.actorId, nowMs, action.docSlug)
          }

          const doc = mapMemoryDocRow(
            this.db.prepare('SELECT * FROM memory_docs WHERE doc_slug = ?').get(action.docSlug) as unknown as MemoryDocRow,
          )
          finalizeEvent(seq, { type: 'memory.upserted', doc })
          response = { kind: 'ack', reqId, seq, data: { doc } }
          break
        }

        case 'actor.upsert_agent': {
          const humanRow = this.db
            .prepare("SELECT actor_id FROM actors WHERE node_id = ? AND kind = 'human'")
            .get(nodeId) as { actor_id: string } | undefined
          if (!humanRow) {
            throw new HubCommandFailure('FORBIDDEN', 'Node has no human owner actor')
          }

          const handleClash = this.db
            .prepare('SELECT actor_id FROM actors WHERE handle = ?')
            .get(action.handle) as { actor_id: string } | undefined

          let targetActorId: ActorId
          if (action.actorId !== undefined) {
            const existingAgent = this.db
              .prepare('SELECT * FROM actors WHERE actor_id = ?')
              .get(action.actorId) as ActorRow | undefined
            if (!existingAgent) {
              if (handleClash !== undefined) {
                throw new HubCommandFailure('HANDLE_TAKEN', `Handle @${action.handle} is already taken`)
              }
              targetActorId = action.actorId
              const seq = reserveSeq('actor.upserted')
              this.db
                .prepare(`
                  INSERT INTO actors (
                    actor_id, node_id, kind, owner_human_actor_id, handle, display_name,
                    role_summary, capabilities_json, profile_json, enabled, created_at
                  ) VALUES (?, ?, 'member_agent', ?, ?, ?, ?, ?, ?, 1, ?)
                `)
                .run(
                  targetActorId,
                  nodeId,
                  humanRow.actor_id,
                  action.handle,
                  action.displayName,
                  action.roleSummary,
                  JSON.stringify(action.capabilities ?? []),
                  action.profile ? JSON.stringify(action.profile) : '{}',
                  nowMs,
                )
              const actor = mapActorRow(
                this.db.prepare('SELECT * FROM actors WHERE actor_id = ?').get(targetActorId) as unknown as ActorRow,
              )
              finalizeEvent(seq, { type: 'actor.upserted', actor })
              response = { kind: 'ack', reqId, seq, data: { actor } }
              break
            }
            if (existingAgent.node_id !== nodeId || existingAgent.kind !== 'member_agent') {
              throw new HubCommandFailure('FORBIDDEN', 'Cannot modify an actor owned by another node or non-member_agent')
            }
            if (handleClash !== undefined && handleClash.actor_id !== existingAgent.actor_id) {
              throw new HubCommandFailure('HANDLE_TAKEN', `Handle @${action.handle} is already taken`)
            }
            targetActorId = existingAgent.actor_id as ActorId
            const seq = reserveSeq('actor.upserted')
            const nextProfileJson = action.profile !== undefined
              ? JSON.stringify(action.profile)
              : (existingAgent.profile_json ?? '{}')
            const nextEnabled = action.preserveEnabled ? existingAgent.enabled : 1
            this.db
              .prepare(`
                UPDATE actors
                SET handle = ?, display_name = ?, role_summary = ?, capabilities_json = ?, profile_json = ?, enabled = ?
                WHERE actor_id = ?
              `)
              .run(
                action.handle,
                action.displayName,
                action.roleSummary,
                JSON.stringify(action.capabilities ?? []),
                nextProfileJson,
                nextEnabled,
                targetActorId,
              )
            const actor = mapActorRow(
              this.db.prepare('SELECT * FROM actors WHERE actor_id = ?').get(targetActorId) as unknown as ActorRow,
            )
            finalizeEvent(seq, { type: 'actor.upserted', actor })
            response = { kind: 'ack', reqId, seq, data: { actor } }
            break
          }

          if (handleClash !== undefined) {
            throw new HubCommandFailure('HANDLE_TAKEN', `Handle @${action.handle} is already taken`)
          }
          targetActorId = createActorId(nowMs)
          const seq = reserveSeq('actor.upserted')
          this.db
            .prepare(`
              INSERT INTO actors (
                actor_id, node_id, kind, owner_human_actor_id, handle, display_name,
                role_summary, capabilities_json, profile_json, enabled, created_at
              ) VALUES (?, ?, 'member_agent', ?, ?, ?, ?, ?, ?, 1, ?)
            `)
            .run(
              targetActorId,
              nodeId,
              humanRow.actor_id,
              action.handle,
              action.displayName,
              action.roleSummary,
              JSON.stringify(action.capabilities ?? []),
              action.profile ? JSON.stringify(action.profile) : '{}',
              nowMs,
            )
          const actor = mapActorRow(
            this.db.prepare('SELECT * FROM actors WHERE actor_id = ?').get(targetActorId) as unknown as ActorRow,
          )
          finalizeEvent(seq, { type: 'actor.upserted', actor })
          response = { kind: 'ack', reqId, seq, data: { actor } }
          break
        }

        case 'actor.set_enabled': {
          const targetRow = this.db
            .prepare('SELECT * FROM actors WHERE actor_id = ?')
            .get(action.targetActorId) as ActorRow | undefined
          if (!targetRow) {
            throw new HubCommandFailure('NOT_FOUND', `Actor ${action.targetActorId} does not exist`)
          }
          if (targetRow.kind === 'human') {
            throw new HubCommandFailure('INVALID_TRANSITION', 'Cannot disable a human actor via actor.set_enabled')
          }
          if (targetRow.node_id !== nodeId && callerNodeRole !== 'captain') {
            throw new HubCommandFailure('FORBIDDEN', 'Only the owning node or captain can toggle agent enabled state')
          }
          const seq = reserveSeq('actor.upserted')
          this.db
            .prepare('UPDATE actors SET enabled = ? WHERE actor_id = ?')
            .run(action.enabled ? 1 : 0, action.targetActorId)
          if (!action.enabled) {
            this.agentActivities.delete(action.targetActorId)
          }
          const actor = mapActorRow(
            this.db.prepare('SELECT * FROM actors WHERE actor_id = ?').get(action.targetActorId) as unknown as ActorRow,
          )
          finalizeEvent(seq, { type: 'actor.upserted', actor })
          response = { kind: 'ack', reqId, seq, data: { actor } }
          break
        }
      }

      if (recordReceipt) {
        this.db
          .prepare('INSERT INTO command_receipts (node_id, req_id, seq, response_json, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(nodeId, reqId, response.kind === 'ack' ? (response.seq ?? null) : null, JSON.stringify(response), nowMs)
      }

      this.db.exec('COMMIT')

      if (++this.commitsSincePrune >= PRUNE_EVERY_COMMITS) {
        this.commitsSincePrune = 0
        pruneHubRetention(this.db, { nowMs, ...this.retentionLimits })
      }

      if (committedEvents.length > 0 || committedWakes.length > 0) {
        this.notifyCommitted({ events: committedEvents, wakes: committedWakes })
      }
      return response
    } catch (err) {
      this.db.exec('ROLLBACK')
      if (err instanceof HubCommandFailure) {
        return {
          kind: 'err',
          reqId,
          code: err.code,
          message: err.message,
          ...(err.latest === undefined ? {} : { latest: err.latest }),
        }
      }
      throw err
    }
  }

  private resolveWakeChannelForThread(threadId?: ThreadId): ChannelId {
    if (threadId !== undefined) {
      const row = this.db
        .prepare('SELECT channel_id FROM threads WHERE thread_id = ?')
        .get(threadId) as { channel_id: string } | undefined
      if (row) return row.channel_id as ChannelId
    }
    return DEFAULT_GENERAL_CHANNEL_ID
  }

  /**
   * Read a point-in-time consistent baseline snapshot split so every `sync.baseline_chunk`
   * frame stays `<= 128 KiB` (L1 v6.3 §5.2, L2 §2.3).
   */
  baseline(opts?: {
    messageLimitPerChannel?: number
    maxChunkBytes?: number
  }): { atSeq: number; parts: BaselinePart[] } {
    const msgLimit = opts?.messageLimitPerChannel ?? BASELINE_CHANNEL_MESSAGE_LIMIT
    const maxChunkBytes = opts?.maxChunkBytes ?? MAX_BASELINE_CHUNK_BYTES

    this.db.exec('BEGIN')
    try {
      const atSeq = this.headSeqInternal()
      const room = mapRoomMetaRow(this.db.prepare('SELECT * FROM room_meta WHERE id = 1').get() as unknown as RoomMetaRow)
      const nodes = (
        this.db.prepare('SELECT * FROM nodes ORDER BY joined_at ASC').all() as unknown as NodeRow[]
      ).map(mapNodeRow)
      const actors = (
        this.db.prepare('SELECT * FROM actors ORDER BY created_at ASC').all() as unknown as ActorRow[]
      ).map(mapActorRow)
      const channels = (
        this.db.prepare('SELECT * FROM channels ORDER BY created_at ASC').all() as unknown as ChannelRow[]
      ).map(mapChannelRow)
      const threads = (
        this.db.prepare('SELECT * FROM threads ORDER BY created_at ASC').all() as unknown as ThreadRow[]
      ).map(mapThreadRow)

      const rawParts: BaselinePart[] = [
        { type: 'room', room, nodes, actors },
        { type: 'channels', channels, threads },
      ]

      const msgStmt = this.db.prepare(
        'SELECT * FROM messages WHERE channel_id = ? ORDER BY seq DESC LIMIT ?',
      )
      for (const ch of channels) {
        const recentDesc = msgStmt.all(ch.channelId, msgLimit) as unknown as MessageRow[]
        const chronological = recentDesc.reverse().map(mapMessageRow)
        rawParts.push({
          type: 'messages',
          channelId: ch.channelId,
          messages: chronological,
        })
      }

      const tasks = (
        this.db.prepare('SELECT * FROM tasks ORDER BY created_at ASC').all() as unknown as TaskRow[]
      ).map(mapTaskRow)
      const deps = (
        this.db.prepare('SELECT task_id, depends_on_task_id FROM task_deps ORDER BY task_id ASC').all() as unknown as TaskDepRow[]
      ).map((d): TaskDepView => ({
        taskId: d.task_id as TaskId,
        dependsOnTaskId: d.depends_on_task_id as TaskId,
      }))
      rawParts.push({ type: 'tasks', tasks, deps })

      const docs = (
        this.db.prepare('SELECT * FROM memory_docs ORDER BY doc_slug ASC').all() as unknown as MemoryDocRow[]
      ).map(mapMemoryDocRow)
      rawParts.push({ type: 'memory', docs })

      this.db.exec('COMMIT')

      const splitParts: BaselinePart[] = []
      for (const part of rawParts) {
        splitParts.push(...splitBaselinePartToFit(atSeq, splitParts.length, part, maxChunkBytes))
      }
      return { atSeq, parts: splitParts }
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  eventsAfter(seq: number, limit: number): Array<{ seq: number; event: DomainEvent }> {
    const rows = this.db
      .prepare('SELECT seq, payload_json FROM event_log WHERE seq > ? ORDER BY seq ASC LIMIT ?')
      .all(seq, limit) as unknown as Array<{ seq: number; payload_json: string }>
    return rows.map(r => ({
      seq: r.seq,
      event: JSON.parse(r.payload_json) as DomainEvent,
    }))
  }

  minRetainedSeq(): number {
    const row = this.db.prepare('SELECT MIN(seq) AS min_seq FROM event_log').get() as { min_seq: number | null }
    return row.min_seq ?? 0
  }

  headSeq(): number {
    return this.headSeqInternal()
  }

  private headSeqInternal(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM event_log').get() as { max_seq: number }
    return row.max_seq
  }

  openWakesFor(nodeId: NodeId): WakeView[] {
    return openWakesForNode(this.db, nodeId)
  }

  /** Direct unthrottled read of local channel/thread history (for CaptainRoomNode & resident agents). */
  readMessagesLocal(opts: {
    channelId: ChannelId
    threadId?: ThreadId
    beforeSeq?: number
    limit: number
  }): { messages: MessageView[]; nextBeforeSeq?: number } {
    const res = this.executeReadAction('local_read', {
      type: 'history.page',
      channelId: opts.channelId,
      ...(opts.threadId === undefined ? {} : { threadId: opts.threadId }),
      ...(opts.beforeSeq === undefined ? {} : { beforeSeq: opts.beforeSeq }),
      limit: Math.min(100, Math.max(1, opts.limit)),
    })
    if (res.kind !== 'ack') return { messages: [] }
    return res.data as { messages: MessageView[]; nextBeforeSeq?: number }
  }

  /** Direct unthrottled full-text/LIKE message search (for CaptainRoomNode & resident agents). */
  searchMessagesLocal(opts: {
    query: string
    channelId?: ChannelId
    threadId?: ThreadId
    beforeSeq?: number
    limit: number
  }): { messages: MessageView[]; nextBeforeSeq?: number } {
    if (opts.query.trim() === '') return { messages: [] }
    const res = this.executeReadAction('local_search', {
      type: 'search.messages',
      query: opts.query,
      ...(opts.channelId === undefined ? {} : { channelId: opts.channelId }),
      ...(opts.threadId === undefined ? {} : { threadId: opts.threadId }),
      ...(opts.beforeSeq === undefined ? {} : { beforeSeq: opts.beforeSeq }),
      limit: Math.min(100, Math.max(1, opts.limit)),
    })
    if (res.kind !== 'ack') return { messages: [] }
    return res.data as { messages: MessageView[]; nextBeforeSeq?: number }
  }

  actorNodeId(actorId: ActorId): NodeId | undefined {
    const row = this.db.prepare('SELECT node_id FROM actors WHERE actor_id = ?').get(actorId) as
      | { node_id: string }
      | undefined
    return row ? (row.node_id as NodeId) : undefined
  }

  /** Fast indexed SQL unread & @mention counter for `CaptainRoomNode` (survives `event_log` pruning). */
  countUnreadForNode(afterSeq: number, nodeId: NodeId): { unreadCount: number; mentionCount: number } {
    const actors = this.db
      .prepare('SELECT actor_id, handle FROM actors WHERE node_id = ?')
      .all(nodeId) as Array<{ actor_id: string; handle: string }>
    const actorIds = actors.map(a => a.actor_id)
    const handles = actors.map(a => a.handle)

    const actorExclude = actorIds.length > 0
      ? `AND sender_actor_id NOT IN (${actorIds.map(() => '?').join(', ')})`
      : ''
    const unreadCount = (
      this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM messages WHERE seq > ? ${actorExclude}`)
        .get(afterSeq, ...actorIds) as { cnt: number }
    ).cnt

    if (handles.length === 0) {
      return { unreadCount, mentionCount: 0 }
    }
    const handlePh = handles.map(() => '?').join(', ')
    const mentionExclude = actorIds.length > 0
      ? `AND m.sender_actor_id NOT IN (${actorIds.map(() => '?').join(', ')})`
      : ''
    const mentionCount = (
      this.db
        .prepare(`
          SELECT COUNT(DISTINCT m.seq) AS cnt
          FROM messages m, json_each(m.mentions_json) j
          WHERE m.seq > ? AND j.value IN (${handlePh}) ${mentionExclude}
        `)
        .get(afterSeq, ...handles, ...actorIds) as { cnt: number }
    ).cnt

    return { unreadCount, mentionCount }
  }

  openResidentWakes(): WakeView[] {
    return openResidentWakes(this.db)
  }

  ackResidentWakes(wakeIds: readonly string[]): number {
    return ackResidentWakes(this.db, wakeIds, this.now())
  }

  pruneRetention(): void {
    pruneHubRetention(this.db, { nowMs: this.now(), ...this.retentionLimits })
  }

  onCommitted(listener: (batch: HubCommittedBatch) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private notifyCommitted(batch: HubCommittedBatch): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(batch)
      } catch (err) {
        this.onListenerError(err)
      }
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.listeners.clear()
    this.db.close()
  }
}
