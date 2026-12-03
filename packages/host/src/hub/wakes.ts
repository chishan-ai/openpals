import type { DatabaseSync } from 'node:sqlite'
import {
  mintUuidV7Hex,
  type ActorId,
  type ChannelId,
  type DomainEvent,
  type MessageId,
  type NodeId,
  type TaskId,
  type ThreadId,
  type WakeReason,
  type WakeView,
} from 'openpals-protocol'

export interface PendingWakeRow {
  wake_id: string
  target_actor_id: string
  trigger_seq: number
  trigger_message_id: string | null
  hop: number
  reason: WakeReason
  channel_id: string
  thread_id: string | null
  task_id: string | null
  sender_actor_id: string
  created_at: number
  acked_at: number | null
}

export function mapWakeRow(row: PendingWakeRow): WakeView {
  return {
    wakeId: row.wake_id,
    targetActorId: row.target_actor_id as ActorId,
    reason: row.reason,
    triggerSeq: row.trigger_seq,
    ...(row.trigger_message_id === null ? {} : { triggerMessageId: row.trigger_message_id as MessageId }),
    hop: row.hop,
    channelId: row.channel_id as ChannelId,
    ...(row.thread_id === null ? {} : { threadId: row.thread_id as ThreadId }),
    ...(row.task_id === null ? {} : { taskId: row.task_id as TaskId }),
    senderActorId: row.sender_actor_id as ActorId,
  }
}

/**
 * Compute causal `hop = max(hop of causeSeqs) + 1` (or `0` when `causeSeqs` is empty/omitted, L1 §7.7).
 * Reads `hop` from `messages` or `event_log` (`message.posted` / `task.upserted`).
 */
export function resolveCausalHop(db: DatabaseSync, causeSeqs: readonly number[] | undefined): number {
  if (causeSeqs === undefined || causeSeqs.length === 0) {
    return 0
  }
  let maxCauseHop = 0
  const stmt = db.prepare('SELECT payload_json FROM event_log WHERE seq = ?')
  const msgStmt = db.prepare('SELECT hop FROM messages WHERE seq = ?')

  for (const seq of causeSeqs) {
    const msgRow = msgStmt.get(seq) as { hop: number } | undefined
    if (msgRow !== undefined) {
      if (msgRow.hop > maxCauseHop) maxCauseHop = msgRow.hop
      continue
    }
    const evtRow = stmt.get(seq) as { payload_json: string } | undefined
    if (evtRow !== undefined) {
      try {
        const parsed = JSON.parse(evtRow.payload_json) as DomainEvent
        if (parsed.type === 'message.posted' && parsed.message.hop > maxCauseHop) {
          maxCauseHop = parsed.message.hop
        } else if (parsed.type === 'task.upserted' && parsed.task.lastHop > maxCauseHop) {
          maxCauseHop = parsed.task.lastHop
        }
      } catch {
        // Ignore unparseable legacy payload
      }
    }
  }
  return maxCauseHop + 1
}

export function insertPendingWake(
  db: DatabaseSync,
  params: {
    targetActorId: ActorId
    triggerSeq: number
    triggerMessageId?: MessageId
    hop: number
    reason: WakeReason
    channelId: ChannelId
    threadId?: ThreadId
    taskId?: TaskId
    senderActorId: ActorId
    nowMs: number
  },
): WakeView {
  const wakeId = `wake_${mintUuidV7Hex(params.nowMs)}`
  db.prepare(`
    INSERT INTO pending_wakes (
      wake_id, target_actor_id, trigger_seq, trigger_message_id, hop, reason,
      channel_id, thread_id, task_id, sender_actor_id, created_at, acked_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
  `).run(
    wakeId,
    params.targetActorId,
    params.triggerSeq,
    params.triggerMessageId ?? null,
    params.hop,
    params.reason,
    params.channelId,
    params.threadId ?? null,
    params.taskId ?? null,
    params.senderActorId,
    params.nowMs,
  )
  return {
    wakeId,
    targetActorId: params.targetActorId,
    reason: params.reason,
    triggerSeq: params.triggerSeq,
    ...(params.triggerMessageId === undefined ? {} : { triggerMessageId: params.triggerMessageId }),
    hop: params.hop,
    channelId: params.channelId,
    ...(params.threadId === undefined ? {} : { threadId: params.threadId }),
    ...(params.taskId === undefined ? {} : { taskId: params.taskId }),
    senderActorId: params.senderActorId,
  }
}

/**
 * Mark `wakeIds` acknowledged ONLY for actors belonging to `nodeId` (prevents cross-node wake ack spoofing!).
 */
export function ackWakesForNode(
  db: DatabaseSync,
  nodeId: NodeId,
  wakeIds: readonly string[],
  nowMs: number,
): number {
  const stmt = db.prepare(`
    UPDATE pending_wakes
    SET acked_at = ?
    WHERE wake_id = ?
      AND acked_at IS NULL
      AND target_actor_id IN (SELECT actor_id FROM actors WHERE node_id = ?)
  `)
  let updated = 0
  for (const id of wakeIds) {
    const res = stmt.run(nowMs, id, nodeId)
    updated += Number(res.changes)
  }
  return updated
}

export function openWakesForNode(db: DatabaseSync, nodeId: NodeId): WakeView[] {
  const rows = db.prepare(`
    SELECT w.*
    FROM pending_wakes w
    JOIN actors a ON a.actor_id = w.target_actor_id
    WHERE a.node_id = ? AND a.enabled = 1 AND a.kind != 'resident_agent' AND w.acked_at IS NULL
    ORDER BY w.trigger_seq ASC, w.created_at ASC
  `).all(nodeId) as unknown as PendingWakeRow[]
  return rows.map(mapWakeRow)
}

/** Unacked wakes targeting enabled resident agents (delivered in-process by the Hub, L1 v6.4 §7.6). */
export function openResidentWakes(db: DatabaseSync): WakeView[] {
  const rows = db.prepare(`
    SELECT w.*
    FROM pending_wakes w
    JOIN actors a ON a.actor_id = w.target_actor_id
    WHERE a.kind = 'resident_agent' AND a.enabled = 1 AND w.acked_at IS NULL
    ORDER BY w.trigger_seq ASC, w.created_at ASC
  `).all() as unknown as PendingWakeRow[]
  return rows.map(mapWakeRow)
}

/** Acknowledge resident-agent wakes after in-process delivery. */
export function ackResidentWakes(db: DatabaseSync, wakeIds: readonly string[], nowMs: number): number {
  const stmt = db.prepare(`
    UPDATE pending_wakes
    SET acked_at = ?
    WHERE wake_id = ?
      AND acked_at IS NULL
      AND target_actor_id IN (SELECT actor_id FROM actors WHERE kind = 'resident_agent')
  `)
  let updated = 0
  for (const id of wakeIds) {
    updated += Number(stmt.run(nowMs, id).changes)
  }
  return updated
}
