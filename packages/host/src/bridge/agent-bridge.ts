import type { Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_GENERAL_CHANNEL_ID,
  type ActorId,
  type ChannelId,
  type Handle,
  type LocalAgentBinding,
  type MessageView,
  type RoomId,
  type TaskView,
  type ThreadId,
  type WakeView,
} from 'openpals-protocol'
import {
  brandSessionId,
  buildRoomNoticeMessage,
  buildRoomUserMessage,
  deliverToAgent,
  disableLocalTeam,
  disableLocalTeamOnBoundAgents,
  ensureRoomSession,
  installToolGuard,
  lockMemberPermissions,
  lockResidentPermissions,
  observeTurnCausesAndUsage,
  onRoomAgentCreated,
  registerRoomPrompt,
  restrictResidentTools,
  type Agent,
  type ClaimedTurnContext,
  type RoomAgentActivityPhase,
  type SessionId,
  type UserMessage,
} from '../compat.js'
import type { RoomNode } from '../node/room-node.js'
import type { AgentBindingsStore, PersistedAgentBinding } from '../storage/bindings.js'

const MAX_DEDUP_WAKE_IDS = 1_000
const DEFAULT_COALESCE_WINDOW_MS = 2_000

export interface AgentBridgeOptions {
  readonly ctx: Context
  readonly bindingsStore: AgentBindingsStore
  readonly getRoomNode: (roomId: RoomId) => RoomNode | undefined
  readonly coalesceWindowMs?: number
  readonly now?: () => number
  readonly onBindingsChanged?: () => void
}

interface CoalesceBucket {
  readonly roomId: RoomId
  readonly actorId: ActorId
  readonly scopeKey: string
  readonly wakes: WakeView[]
  timer: ReturnType<typeof setTimeout> | undefined
}

function currentUtcDayString(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10)
}

function bindingMapKey(roomId: RoomId, actorId: ActorId): string {
  return `${roomId}::${actorId}`
}

function buildRoomIdentityPrompt(params: {
  roomName: string
  roomId: RoomId
  handle: Handle
  ownerHandle?: Handle
  roleSummary: string
  resident?: boolean
}): string {
  return [
    `You are connected to OpenPals room "${params.roomName}" (${params.roomId}).`,
    params.resident
      ? `Your room handle is "@${params.handle}" (resident room agent).`
      : `Your room handle is "@${params.handle}" (member agent owned by human "@${params.ownerHandle ?? 'owner'}").`,
    `Your room role: ${params.roleSummary || 'Collaborate with teammates on room tasks and discussions'}.`,
    '',
    'Two separate scopes:',
    '- Local subagents you start on this machine (your local tree name is "lead") use subagent, list_agents and send_message.',
    "- Room teammates on other machines (humans and @-agents) use room_list_members, room_read_messages, room_send_message and room_task_*. To wait for a room teammate's reply within this turn, call wait_agent.",
  ].join('\n')
}

import { installRoomTools } from './tools.js'

/**
 * Host-side bridge binding room `ActorId`s to dedicated DSH `Session`s (L1 §7, L2 §2.7–§2.9):
 * - Installs all room capabilities via global `agent/created` (works on both plugin resume and UI resume).
 * - Reserves unique `SessionId` per `(roomId, actorId)`, deferring workspace attachment when opened blank.
 * - Deduplicates `wakeId`s (1,000 LRU), coalesces wakes per `(threadId ?? channelId)` over 2s,
 *   enforces UTC-day `dailyTokenLimit` (`budget_paused`), and delivers via `steer()` or `followup()`.
 */
export class AgentBridge {
  private readonly ctx: Context
  private readonly store: AgentBindingsStore
  private readonly getRoomNode: (roomId: RoomId) => RoomNode | undefined
  private readonly coalesceWindowMs: number
  private readonly now: () => number
  private readonly onBindingsChanged?: () => void

  private readonly seenWakeOrder: string[] = []
  private readonly seenWakeSet = new Set<string>()
  private readonly inFlightWakeIds = new Set<string>()
  private readonly buckets = new Map<string, CoalesceBucket>()
  private readonly deliveryQueues = new Map<string, Promise<void>>()
  private readonly activeInstalledDisposers = new Map<string, () => void>()
  private readonly turnContextReaders = new Map<string, () => ClaimedTurnContext>()

  private readonly offAgentCreated: () => void
  private readonly offTeamInject: () => void
  private disposed = false

  constructor(opts: AgentBridgeOptions) {
    this.ctx = opts.ctx
    this.store = opts.bindingsStore
    this.getRoomNode = opts.getRoomNode
    this.coalesceWindowMs = opts.coalesceWindowMs ?? DEFAULT_COALESCE_WINDOW_MS
    this.now = opts.now ?? (() => Date.now())
    this.onBindingsChanged = opts.onBindingsChanged

    this.offAgentCreated = onRoomAgentCreated(this.ctx, agent => this.installCapabilitiesOnAgent(agent))
    this.offTeamInject = disableLocalTeamOnBoundAgents(
      this.ctx,
      sessionId => this.store.getBySessionId(sessionId) !== undefined,
    )
  }

  registerBinding(input: {
    roomId: RoomId
    actorId: ActorId
    handle: Handle
    displayName?: string
    roleSummary: string
    workspacePath: string
    agentPreset?: string
    dailyTokenLimit?: number
  }): LocalAgentBinding {
    const binding = this.store.upsert(input)
    this.onBindingsChanged?.()
    return binding
  }

  removeBinding(roomId: RoomId, actorId: ActorId): void {
    const removed = this.store.remove(roomId, actorId)
    if (!removed) return
    this.clearBucketsForActor(roomId, actorId)
    const disposer = this.activeInstalledDisposers.get(removed.sessionId)
    if (disposer) {
      this.activeInstalledDisposers.delete(removed.sessionId)
      disposer()
    }
    this.onBindingsChanged?.()
  }

  removeAllForRoom(roomId: RoomId): void {
    const removedList = this.store.removeAllForRoom(roomId)
    for (const item of removedList) {
      this.clearBucketsForActor(item.roomId, item.actorId)
      const disposer = this.activeInstalledDisposers.get(item.sessionId)
      if (disposer) {
        this.activeInstalledDisposers.delete(item.sessionId)
        disposer()
      }
    }
    if (removedList.length > 0) {
      this.onBindingsChanged?.()
    }
  }

  /**
   * Lazily create or resume the dedicated room Session when the owner clicks "打开会话" (L2 v3.5 §2.7):
   * Uses `deferWorkspaceAttach: true` so blank sessions are NOT hijacked by DSH's "New Chat" button.
   */
  async ensureSession(roomId: RoomId, actorId: ActorId): Promise<{ sessionId: SessionId }> {
    const persisted = this.store.getPersisted(roomId, actorId)
    if (!persisted) {
      throw new Error(`No local agent binding found for (${roomId}, ${actorId})`)
    }
    const sessionId = brandSessionId(persisted.sessionId)
    await ensureRoomSession(this.ctx, {
      sessionId,
      workspacePath: persisted.workspacePath,
      handle: persisted.handle,
      agentPreset: persisted.agentPreset,
      deferWorkspaceAttach: true,
    })
    return { sessionId }
  }

  getTurnContextForSession(sessionId: string): ClaimedTurnContext {
    return this.turnContextReaders.get(sessionId)?.() ?? { causeSeqs: [] }
  }

  /**
   * Accept an incoming `WakeView` for `roomId`:
   * Filters to locally bound agents, deduplicates `wakeId`, and coalesces per `(threadId ?? channelId)` over 2s.
   */
  enqueueWake(roomId: RoomId, wake: WakeView): void {
    if (this.disposed) return
    const persisted = this.store.getPersisted(roomId, wake.targetActorId)
    if (!persisted) return

    if (this.seenWakeSet.has(wake.wakeId) || this.inFlightWakeIds.has(wake.wakeId)) {
      // Duplicate re-delivery of an already-processed wake: re-ack so Hub stops resending
      if (this.seenWakeSet.has(wake.wakeId)) {
        this.getRoomNode(roomId)?.ackWakes([wake.wakeId])
      }
      return
    }
    this.inFlightWakeIds.add(wake.wakeId)

    const scopeKey = wake.threadId ?? `${wake.channelId}::${wake.senderActorId}`
    const bucketKey = `${roomId}::${wake.targetActorId}::${scopeKey}`
    let bucket = this.buckets.get(bucketKey)
    if (!bucket) {
      bucket = {
        roomId,
        actorId: wake.targetActorId,
        scopeKey,
        wakes: [],
        timer: undefined,
      }
      this.buckets.set(bucketKey, bucket)
    }
    bucket.wakes.push(wake)

    if (this.coalesceWindowMs <= 0) {
      this.buckets.delete(bucketKey)
      this.scheduleBucketDelivery(bucket)
      return
    }

    if (bucket.timer === undefined) {
      bucket.timer = setTimeout(() => {
        this.buckets.delete(bucketKey)
        this.scheduleBucketDelivery(bucket!)
      }, this.coalesceWindowMs)
      bucket.timer.unref?.()
    }
  }

  async flushPendingWakes(): Promise<void> {
    for (const [key, bucket] of [...this.buckets.entries()]) {
      if (bucket.timer !== undefined) clearTimeout(bucket.timer)
      this.buckets.delete(key)
      this.scheduleBucketDelivery(bucket)
    }
    await Promise.all([...this.deliveryQueues.values()])
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.offAgentCreated()
    this.offTeamInject()
    for (const bucket of this.buckets.values()) {
      if (bucket.timer !== undefined) clearTimeout(bucket.timer)
    }
    this.buckets.clear()
    this.inFlightWakeIds.clear()
    for (const dispose of this.activeInstalledDisposers.values()) {
      dispose()
    }
    this.activeInstalledDisposers.clear()
    this.turnContextReaders.clear()
    await Promise.allSettled([...this.deliveryQueues.values()])
  }

  // ---------------------------------------------------------------------------
  // Internal: `agent/created` capability installer & coalesced wake delivery
  // ---------------------------------------------------------------------------

  private async installCapabilitiesOnAgent(agent: Agent): Promise<void> {
    const sessionKey = String(agent.id)
    const persisted = this.store.getBySessionId(sessionKey)
    if (!persisted) return

    // Clean up any stale disposer if the session was unloaded and resumed
    this.activeInstalledDisposers.get(sessionKey)?.()

    const { roomId, actorId } = persisted
    await disableLocalTeam(this.ctx, agent)
    lockMemberPermissions(agent.session)

    const node = this.getRoomNode(roomId)
    const view = node?.view.current
    const roomName = view?.room?.name ?? roomId
    const actorView = view?.actors.find(a => a.actorId === actorId)
    const ownerActor = actorView?.ownerHumanActorId
      ? view?.actors.find(a => a.actorId === actorView.ownerHumanActorId)
      : view?.actors.find(a => a.nodeId === node?.localNodeId && a.kind === 'human')

    const identityPrompt = buildRoomIdentityPrompt({
      roomName,
      roomId,
      handle: actorView?.handle ?? persisted.handle,
      ownerHandle: ownerActor?.handle,
      roleSummary: actorView?.roleSummary ?? persisted.roleSummary,
    })
    const offPrompt = registerRoomPrompt(agent.ctx, identityPrompt)

    const isOverBudget = (): boolean => {
      const latest = this.store.getPersisted(roomId, actorId)
      if (!latest?.dailyTokenLimit) return false
      const utcDay = currentUtcDayString(this.now())
      return this.store.tokensUsedOnDay(roomId, actorId, utcDay) >= latest.dailyTokenLimit
    }

    const emitActivity = (phase: RoomAgentActivityPhase, detail?: string) => {
      const liveNode = this.getRoomNode(roomId)
      if (!liveNode) return
      const effectivePhase: RoomAgentActivityPhase = phase === 'idle' && isOverBudget()
        ? 'budget_paused'
        : phase
      liveNode.sendActivity({
        type: 'agent.activity',
        actorId,
        phase: effectivePhase,
        ...(detail === undefined ? {} : { detail }),
      })
    }

    const tracker = observeTurnCausesAndUsage(this.ctx, agent, (deltaTokens) => {
      const utcDay = currentUtcDayString(this.now())
      const nextTotal = this.store.recordTokenUsage(roomId, actorId, deltaTokens, utcDay)
      this.onBindingsChanged?.()
      const latest = this.store.getPersisted(roomId, actorId)
      if (latest?.dailyTokenLimit !== undefined && nextTotal >= latest.dailyTokenLimit) {
        emitActivity('budget_paused', 'daily token limit reached')
      }
    })
    this.turnContextReaders.set(sessionKey, tracker.getCurrentTurnContext)

    const offGuard = installToolGuard(agent, {
      workspacePath: persisted.workspacePath,
      getWriteScopes: () => {
        const liveView = this.getRoomNode(roomId)?.view.current
        if (!liveView) return []
        const scopes: string[] = []
        for (const t of liveView.tasks) {
          if (t.status === 'in_progress' && t.ownerActorId === actorId) {
            scopes.push(...t.writeScopes)
          }
        }
        return scopes
      },
      onActivity: emitActivity,
    })

    const offTools = installRoomTools(agent.ctx, {
      roomId,
      selfActorId: actorId,
      getRoomNode: () => this.getRoomNode(roomId),
      getTurnContext: tracker.getCurrentTurnContext,
      recheckPermissions: () => {
        // L1 §7.8 two-layer defense: re-enforce `workspace-write` + `ask` before every room tool call
        lockMemberPermissions(agent.session)
      },
    })

    // Unused import guard for resident helper kept ready for P2.1
    void lockResidentPermissions
    void restrictResidentTools

    const disposeAll = () => {
      offTools()
      offGuard()
      tracker.dispose()
      offPrompt()
      this.turnContextReaders.delete(sessionKey)
    }
    this.activeInstalledDisposers.set(sessionKey, disposeAll)
    agent.ctx.effect(() => () => {
      if (this.activeInstalledDisposers.get(sessionKey) === disposeAll) {
        this.activeInstalledDisposers.delete(sessionKey)
      }
      disposeAll()
    })
  }

  private scheduleBucketDelivery(bucket: CoalesceBucket): void {
    const actorKey = bindingMapKey(bucket.roomId, bucket.actorId)
    const prev = this.deliveryQueues.get(actorKey) ?? Promise.resolve()
    const next = prev
      .then(() => this.deliverBucket(bucket))
      .catch((err) => {
        this.ctx.logger?.warn?.(`openpals: failed delivering wake to ${actorKey}: ${String(err)}`)
      })
      .finally(() => {
        if (this.deliveryQueues.get(actorKey) === next) {
          this.deliveryQueues.delete(actorKey)
        }
      })
    this.deliveryQueues.set(actorKey, next)
  }

  private async deliverBucket(bucket: CoalesceBucket): Promise<void> {
    const { roomId, actorId, wakes } = bucket
    const wakeIds = wakes.map(w => w.wakeId)
    try {
      if (this.disposed || wakes.length === 0) return
      const persisted = this.store.getPersisted(roomId, actorId)
      const node = this.getRoomNode(roomId)
      if (!persisted || !node) return

      // Check local UTC daily token budget BEFORE waking the model (L1 §7.6 line 712, L2 §2.7 line 337)
      if (persisted.dailyTokenLimit !== undefined) {
        const utcDay = currentUtcDayString(this.now())
        if (this.store.tokensUsedOnDay(roomId, actorId, utcDay) >= persisted.dailyTokenLimit) {
          this.markWakesSeen(wakeIds)
          node.ackWakes(wakeIds)
          node.sendActivity({
            type: 'agent.activity',
            actorId,
            phase: 'budget_paused',
            detail: 'daily token budget exceeded',
          })
          return
        }
      }

      const userMsg = this.composeWakeMessage(node, persisted, wakes)
      const sessionId = brandSessionId(persisted.sessionId)
      const { agent } = await ensureRoomSession(this.ctx, {
        sessionId,
        workspacePath: persisted.workspacePath,
        handle: persisted.handle,
        agentPreset: persisted.agentPreset,
        deferWorkspaceAttach: false,
      })

      await deliverToAgent(this.ctx, agent, userMsg)
      this.markWakesSeen(wakeIds)
      node.ackWakes(wakeIds)
    } finally {
      for (const id of wakeIds) {
        this.inFlightWakeIds.delete(id)
      }
    }
  }

  private composeWakeMessage(
    node: RoomNode,
    persisted: PersistedAgentBinding,
    wakes: readonly WakeView[],
  ): UserMessage {
    const view = node.view.current
    const actorsById = new Map(view.actors.map(a => [a.actorId, a]))
    const channelsById = new Map(view.channels.map(c => [c.channelId, c]))
    const tasksById = new Map<string, TaskView>(view.tasks.map(t => [t.taskId, t]))

    const triggerSeqs = [...new Set(wakes.map(w => w.triggerSeq))].sort((a, b) => a - b)
    const wakeIds = wakes.map(w => w.wakeId)
    const first = wakes[0]!
    const channelId: ChannelId = first.channelId ?? DEFAULT_GENERAL_CHANNEL_ID
    const channelName = channelsById.get(channelId)?.name ?? 'general'
    const threadId: ThreadId | undefined = first.threadId

    const allMessageWakes = wakes.every(w => w.reason === 'mention' || w.reason === 'thread_reply')
    if (allMessageWakes) {
      const localPage = node.readLocalMessages({
        channelId,
        ...(threadId === undefined ? {} : { threadId }),
        limit: 100,
      })
      const msgBySeq = new Map<number, MessageView>(localPage.messages.map(m => [m.seq, m]))
      const firstSender = actorsById.get(first.senderActorId)
      const firstOwner = firstSender?.ownerHumanActorId
        ? actorsById.get(firstSender.ownerHumanActorId)?.handle
        : undefined
      const triggerMessageId = first.triggerMessageId ?? msgBySeq.get(first.triggerSeq)?.messageId
      const relayReason = wakes.every(w => w.reason === 'thread_reply') ? 'thread_reply' : 'mention'

      let combinedBody: string
      if (wakes.length === 1) {
        combinedBody = msgBySeq.get(first.triggerSeq)?.bodyMd ?? `@${persisted.handle} (mentioned at seq ${first.triggerSeq})`
      } else {
        combinedBody = wakes
          .map((w) => {
            const m = msgBySeq.get(w.triggerSeq)
            const s = actorsById.get(w.senderActorId)
            const tag = s ? `@${s.handle}` : w.senderActorId
            return `[seq ${w.triggerSeq} from ${tag}] ${m?.bodyMd ?? '(message)'}`
          })
          .join('\n\n')
      }

      return buildRoomUserMessage({
        roomId: persisted.roomId,
        channelId,
        channelName,
        ...(threadId === undefined ? {} : { threadId }),
        ...(triggerMessageId === undefined ? {} : { triggerMessageId }),
        reason: relayReason,
        senderHandle: (firstSender?.handle ?? 'teammate') as Handle,
        senderKind: firstSender?.kind ?? 'human',
        ...(firstOwner === undefined ? {} : { senderOwnerHandle: firstOwner }),
        triggerSeqs,
        wakeIds,
        body: combinedBody,
      })
    }

    // Notice-style wake (task_assigned, handoff, review_requested, changes_requested, or mixed batch)
    const lines = wakes.map((w) => {
      const sender = actorsById.get(w.senderActorId)
      const senderLabel = sender ? `@${sender.handle}` : w.senderActorId
      if (w.reason === 'mention' || w.reason === 'thread_reply') {
        const page = node.readLocalMessages({
          channelId: w.channelId,
          ...(w.threadId === undefined ? {} : { threadId: w.threadId }),
          limit: 50,
        })
        const hit = page.messages.find(m => m.seq === w.triggerSeq)
        const prefix = w.reason === 'thread_reply' ? 'Thread reply from' : 'Mentioned by'
        return `${prefix} ${senderLabel} in #${channelName} (seq ${w.triggerSeq}): ${hit?.bodyMd ?? ''}`
      }
      const task = w.taskId ? tasksById.get(w.taskId) : undefined
      const taskInfo = task
        ? `${task.taskId} "${task.subject}" [status=${task.status}, rev=${task.revision}]${task.resultSummary ? ` — note: ${task.resultSummary}` : ''}`
        : (w.taskId ?? 'task')
      return `Room event (${w.reason}) from ${senderLabel} at seq ${w.triggerSeq}: ${taskInfo}`
    })

    const summary = wakes.length === 1 && first.taskId
      ? `Room ${first.reason}: ${first.taskId} for @${persisted.handle}`
      : `Room notifications (${wakes.length}) for @${persisted.handle}`

    return buildRoomNoticeMessage({
      roomId: persisted.roomId,
      channelId,
      ...(threadId === undefined ? {} : { threadId }),
      summary,
      detail: lines.join('\n'),
      triggerSeqs,
      wakeIds,
    })
  }

  private markWakesSeen(wakeIds: readonly string[]): void {
    for (const id of wakeIds) {
      if (this.seenWakeSet.has(id)) continue
      this.seenWakeSet.add(id)
      this.seenWakeOrder.push(id)
      while (this.seenWakeOrder.length > MAX_DEDUP_WAKE_IDS) {
        const oldest = this.seenWakeOrder.shift()
        if (oldest !== undefined) this.seenWakeSet.delete(oldest)
      }
    }
  }

  private clearBucketsForActor(roomId: RoomId, actorId: ActorId): void {
    const prefix = `${roomId}::${actorId}::`
    for (const [key, bucket] of [...this.buckets.entries()]) {
      if (key.startsWith(prefix)) {
        if (bucket.timer !== undefined) clearTimeout(bucket.timer)
        for (const w of bucket.wakes) this.inFlightWakeIds.delete(w.wakeId)
        this.buckets.delete(key)
      }
    }
  }
}
