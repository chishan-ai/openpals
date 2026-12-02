import type { DatabaseSync } from 'node:sqlite'
import {
  HandleSchema,
  createActorId,
  mintUuidV7Hex,
  type ActorId,
  type ActorKind,
  type ActorView,
  type AuthDecision,
  type DomainEvent,
  type Handle,
  type NodeId,
  type NodeRole,
  type NodeStatus,
  type NodeView,
} from 'openpals-protocol'
import { generateSecretToken, type VerifiedAuthRequest } from 'openpals-protocol/node'

export const MAX_PENDING_PAIRINGS = 5
export const PAIRING_TTL_MS = 180_000
export const DEFAULT_TICKET_TTL_MS = 24 * 60 * 60 * 1000
export const DEFAULT_TICKET_MAX_USES = 10

export interface PendingPairingEntry {
  readonly nodeId: NodeId
  readonly publicKeyB64: string
  readonly displayName: string
  readonly ticketId: string
  readonly expiresAt: number
}

export interface NodeRow {
  node_id: string
  public_key_b64: string
  display_name: string
  role: NodeRole
  status: NodeStatus
  joined_at: number
  last_seen_at: number
}

export interface ActorRow {
  actor_id: string
  node_id: string
  kind: ActorKind
  owner_human_actor_id: string | null
  handle: string
  display_name: string
  role_summary: string
  capabilities_json: string
  enabled: number
  resident_daily_tokens: number | null
  resident_tokens_today: number
  budget_day_utc: string
  created_at: number
}

export function mapNodeRow(row: NodeRow): NodeView {
  return {
    nodeId: row.node_id as NodeId,
    publicKeyB64: row.public_key_b64,
    displayName: row.display_name,
    role: row.role,
    status: row.status,
    joinedAt: row.joined_at,
    lastSeenAt: row.last_seen_at,
  }
}

export function mapActorRow(row: ActorRow): ActorView {
  return {
    actorId: row.actor_id as ActorId,
    nodeId: row.node_id as NodeId,
    kind: row.kind,
    ...(row.owner_human_actor_id === null ? {} : { ownerHumanActorId: row.owner_human_actor_id as ActorId }),
    handle: row.handle as Handle,
    displayName: row.display_name,
    roleSummary: row.role_summary,
    capabilities: JSON.parse(row.capabilities_json) as string[],
    enabled: row.enabled === 1,
    ...(row.resident_daily_tokens === null ? {} : { residentDailyTokens: row.resident_daily_tokens }),
    residentTokensToday: row.resident_tokens_today,
    budgetDayUtc: row.budget_day_utc,
    createdAt: row.created_at,
  }
}

/** Normalize an arbitrary display name into a valid unique room `Handle` (CJK or lowercase ASCII). */
export function allocateUniqueHumanHandle(db: DatabaseSync, displayName: string, preferred?: Handle): Handle {
  if (preferred !== undefined) {
    const clash = db.prepare('SELECT actor_id FROM actors WHERE handle = ?').get(preferred)
    if (!clash) return preferred
  }
  let slug = displayName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u3400-\u9fff\uf900-\ufaff_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
  if (slug.length === 0) slug = 'member'
  if (slug.length === 1 && !/[\u3400-\u9fff\uf900-\ufaff]/.test(slug)) slug = `${slug}1`
  if (slug.length > 26) slug = slug.slice(0, 26).replace(/[-_]+$/g, '')
  if (!HandleSchema.safeParse(slug).success) slug = 'member'

  let candidate = slug
  let suffix = 2
  while (db.prepare('SELECT actor_id FROM actors WHERE handle = ?').get(candidate) !== undefined) {
    candidate = `${slug}-${suffix++}`
  }
  return candidate as Handle
}

export function appendEventRow(
  db: DatabaseSync,
  event: DomainEvent,
  actorId: ActorId | null,
  nowMs: number,
): number {
  const res = db
    .prepare('INSERT INTO event_log (event_type, actor_id, payload_json, created_at) VALUES (?, ?, ?, ?)')
    .run(event.type, actorId, JSON.stringify(event), nowMs)
  return Number(res.lastInsertRowid)
}

export class HubAuthManager {
  private readonly pendingPairings = new Map<NodeId, PendingPairingEntry>()

  constructor(
    private readonly db: DatabaseSync,
    private relayDoorToken: string,
    private readonly now: () => number,
    private readonly emitCommitted: (events: Array<{ seq: number; event: DomainEvent }>) => void,
  ) {}

  get currentRelayDoorToken(): string {
    return this.relayDoorToken
  }

  setRelayDoorToken(nextToken: string): void {
    this.relayDoorToken = nextToken
  }

  pruneExpiredPairings(nowMs = this.now()): void {
    for (const [nodeId, entry] of this.pendingPairings) {
      if (entry.expiresAt <= nowMs) {
        this.pendingPairings.delete(nodeId)
      }
    }
  }

  listPendingPairings(): PendingPairingEntry[] {
    this.pruneExpiredPairings()
    return [...this.pendingPairings.values()]
  }

  createTicket(opts?: {
    maxUses?: number
    ttlMs?: number
    ticketId?: string
  }): { ticketId: string; maxUses: number; expiresAt: number } {
    const nowMs = this.now()
    const ticketId = opts?.ticketId ?? `tk_${mintUuidV7Hex(nowMs).slice(0, 20)}`
    const maxUses = opts?.maxUses ?? DEFAULT_TICKET_MAX_USES
    const expiresAt = nowMs + (opts?.ttlMs ?? DEFAULT_TICKET_TTL_MS)
    this.db
      .prepare('INSERT INTO invite_tickets (ticket_id, max_uses, used_count, expires_at, revoked, created_at) VALUES (?, ?, 0, ?, 0, ?)')
      .run(ticketId, maxUses, expiresAt, nowMs)
    return { ticketId, maxUses, expiresAt }
  }

  revokeOpenTickets(): number {
    const res = this.db
      .prepare('UPDATE invite_tickets SET revoked = 1 WHERE revoked = 0')
      .run()
    return Number(res.changes)
  }

  getOpenTicketsSummary(nowMs = this.now()): {
    openTicketCount: number
    totalMaxUses: number
    totalUsedCount: number
    latestExpiresAt?: number
  } {
    const rows = this.db
      .prepare(
        'SELECT max_uses, used_count, expires_at FROM invite_tickets WHERE revoked = 0 AND expires_at > ? AND used_count < max_uses ORDER BY created_at DESC',
      )
      .all(nowMs) as Array<{ max_uses: number; used_count: number; expires_at: number }>
    let totalMaxUses = 0
    let totalUsedCount = 0
    let latestExpiresAt: number | undefined
    for (const r of rows) {
      totalMaxUses += r.max_uses
      totalUsedCount += r.used_count
      if (latestExpiresAt === undefined || r.expires_at > latestExpiresAt) {
        latestExpiresAt = r.expires_at
      }
    }
    return {
      openTicketCount: rows.length,
      totalMaxUses,
      totalUsedCount,
      ...(latestExpiresAt === undefined ? {} : { latestExpiresAt }),
    }
  }

  private isTicketValid(ticketId: string | undefined, nowMs: number): boolean {
    if (ticketId === undefined || ticketId === '') return false
    const row = this.db
      .prepare('SELECT max_uses, used_count, expires_at, revoked FROM invite_tickets WHERE ticket_id = ?')
      .get(ticketId) as { max_uses: number; used_count: number; expires_at: number; revoked: number } | undefined
    if (!row) return false
    return row.revoked === 0 && row.expires_at > nowMs && row.used_count < row.max_uses
  }

  authenticate(req: VerifiedAuthRequest): AuthDecision {
    const nowMs = this.now()
    this.pruneExpiredPairings(nowMs)

    const existingNode = this.db
      .prepare('SELECT * FROM nodes WHERE node_id = ?')
      .get(req.nodeId) as NodeRow | undefined

    if (req.mode === 'resume') {
      if (!existingNode) {
        return { kind: 'rejected', code: 'INVALID_TICKET', message: 'Node is not a member of this room' }
      }
      if (existingNode.status === 'revoked' || existingNode.public_key_b64 !== req.publicKeyB64) {
        return { kind: 'rejected', code: 'NODE_REVOKED', message: 'Node access has been revoked' }
      }
      const humanRow = this.db
        .prepare("SELECT * FROM actors WHERE node_id = ? AND kind = 'human'")
        .get(req.nodeId) as ActorRow | undefined
      if (!humanRow || humanRow.enabled === 0) {
        return { kind: 'rejected', code: 'NODE_REVOKED', message: 'Node human actor is disabled' }
      }
      this.db.prepare('UPDATE nodes SET last_seen_at = ? WHERE node_id = ?').run(nowMs, req.nodeId)
      return {
        kind: 'accepted',
        role: existingNode.role,
        actor: mapActorRow(humanRow),
        relayDoorToken: this.relayDoorToken,
      }
    }

    // `join` mode
    if (existingNode && (existingNode.status === 'revoked' || existingNode.public_key_b64 !== req.publicKeyB64)) {
      return { kind: 'rejected', code: 'NODE_REVOKED', message: 'Node has been revoked from this room' }
    }
    if (!this.isTicketValid(req.ticketId, nowMs)) {
      return { kind: 'rejected', code: 'INVALID_TICKET', message: 'Invite ticket is invalid, expired, or exhausted' }
    }
    if (!this.pendingPairings.has(req.nodeId) && this.pendingPairings.size >= MAX_PENDING_PAIRINGS) {
      return { kind: 'rejected', code: 'PAIRING_QUEUE_FULL', message: 'Too many pending pairing requests' }
    }

    this.pendingPairings.set(req.nodeId, {
      nodeId: req.nodeId,
      publicKeyB64: req.publicKeyB64,
      displayName: req.displayName,
      ticketId: req.ticketId!,
      expiresAt: nowMs + PAIRING_TTL_MS,
    })
    return { kind: 'pairing', expiresInSec: Math.floor(PAIRING_TTL_MS / 1000) }
  }

  decidePairing(nodeId: NodeId, approve: boolean): AuthDecision {
    const nowMs = this.now()
    const pending = this.pendingPairings.get(nodeId)
    this.pendingPairings.delete(nodeId)
    if (!pending || pending.expiresAt <= nowMs) {
      return { kind: 'rejected', code: 'PAIRING_TIMEOUT', message: 'Pairing request expired or does not exist' }
    }
    if (!approve) {
      return { kind: 'rejected', code: 'PAIRING_DENIED', message: 'Captain declined the pairing request' }
    }

    const committedEvents: Array<{ seq: number; event: DomainEvent }> = []
    let resultActor!: ActorView
    let resultRole: NodeRole = 'member'

    this.db.exec('BEGIN IMMEDIATE')
    try {
      const existingNode = this.db
        .prepare('SELECT * FROM nodes WHERE node_id = ?')
        .get(nodeId) as NodeRow | undefined
      if (existingNode && (existingNode.status === 'revoked' || existingNode.public_key_b64 !== pending.publicKeyB64)) {
        this.db.exec('ROLLBACK')
        return { kind: 'rejected', code: 'NODE_REVOKED', message: 'Node has been revoked' }
      }
      if (!this.isTicketValid(pending.ticketId, nowMs)) {
        this.db.exec('ROLLBACK')
        return { kind: 'rejected', code: 'INVALID_TICKET', message: 'Ticket became invalid before pairing approval' }
      }

      this.db
        .prepare('UPDATE invite_tickets SET used_count = used_count + 1 WHERE ticket_id = ?')
        .run(pending.ticketId)

      if (!existingNode) {
        this.db
          .prepare('INSERT INTO nodes (node_id, public_key_b64, display_name, role, status, joined_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(nodeId, pending.publicKeyB64, pending.displayName, 'member', 'active', nowMs, nowMs)
      } else {
        resultRole = existingNode.role
        this.db
          .prepare('UPDATE nodes SET display_name = ?, last_seen_at = ? WHERE node_id = ?')
          .run(pending.displayName, nowMs, nodeId)
      }

      const nodeRow = this.db.prepare('SELECT * FROM nodes WHERE node_id = ?').get(nodeId) as unknown as NodeRow
      const nodeEvent: DomainEvent = { type: 'node.upserted', node: mapNodeRow(nodeRow) }

      let humanRow = this.db
        .prepare("SELECT * FROM actors WHERE node_id = ? AND kind = 'human'")
        .get(nodeId) as ActorRow | undefined
      if (!humanRow) {
        const actorId = createActorId(nowMs)
        const handle = allocateUniqueHumanHandle(this.db, pending.displayName)
        this.db
          .prepare(`
            INSERT INTO actors (
              actor_id, node_id, kind, owner_human_actor_id, handle, display_name,
              role_summary, capabilities_json, enabled, created_at
            ) VALUES (?, ?, 'human', NULL, ?, ?, '', '[]', 1, ?)
          `)
          .run(actorId, nodeId, handle, pending.displayName, nowMs)
        humanRow = this.db.prepare('SELECT * FROM actors WHERE actor_id = ?').get(actorId) as unknown as ActorRow
      } else {
        this.db
          .prepare('UPDATE actors SET display_name = ?, enabled = 1 WHERE actor_id = ?')
          .run(pending.displayName, humanRow.actor_id)
        humanRow = this.db.prepare('SELECT * FROM actors WHERE actor_id = ?').get(humanRow.actor_id) as unknown as ActorRow
      }

      resultActor = mapActorRow(humanRow)
      const actorEvent: DomainEvent = { type: 'actor.upserted', actor: resultActor }

      const seq1 = appendEventRow(this.db, nodeEvent, resultActor.actorId, nowMs)
      const seq2 = appendEventRow(this.db, actorEvent, resultActor.actorId, nowMs)
      committedEvents.push({ seq: seq1, event: nodeEvent }, { seq: seq2, event: actorEvent })

      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }

    this.emitCommitted(committedEvents)
    return {
      kind: 'accepted',
      role: resultRole,
      actor: resultActor,
      relayDoorToken: this.relayDoorToken,
    }
  }

  kickNode(nodeId: NodeId): {
    ok: boolean
    newRelayDoorToken: string
    events: Array<{ seq: number; event: DomainEvent }>
  } {
    const nowMs = this.now()
    this.pendingPairings.delete(nodeId)
    const existingNode = this.db
      .prepare('SELECT * FROM nodes WHERE node_id = ?')
      .get(nodeId) as NodeRow | undefined
    if (!existingNode || existingNode.role === 'captain') {
      return { ok: false, newRelayDoorToken: this.relayDoorToken, events: [] }
    }

    const nextDoorToken = generateSecretToken()
    const events: Array<{ seq: number; event: DomainEvent }> = []

    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare("UPDATE nodes SET status = 'revoked', last_seen_at = ? WHERE node_id = ?")
        .run(nowMs, nodeId)
      const updatedNode = mapNodeRow(
        this.db.prepare('SELECT * FROM nodes WHERE node_id = ?').get(nodeId) as unknown as NodeRow,
      )
      const nodeEvt: DomainEvent = { type: 'node.upserted', node: updatedNode }
      events.push({ seq: appendEventRow(this.db, nodeEvt, null, nowMs), event: nodeEvt })

      this.db.prepare('UPDATE actors SET enabled = 0 WHERE node_id = ?').run(nodeId)
      const actorRows = this.db
        .prepare('SELECT * FROM actors WHERE node_id = ? ORDER BY created_at ASC')
        .all(nodeId) as unknown as ActorRow[]
      for (const aRow of actorRows) {
        const actorEvt: DomainEvent = { type: 'actor.upserted', actor: mapActorRow(aRow) }
        events.push({ seq: appendEventRow(this.db, actorEvt, null, nowMs), event: actorEvt })
      }
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }

    this.relayDoorToken = nextDoorToken
    return { ok: true, newRelayDoorToken: nextDoorToken, events }
  }
}
