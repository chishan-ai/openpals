import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_GENERAL_CHANNEL_ID,
  type ActorId,
  type AgentAvatarSpec,
  type AgentDetailPayload,
  type AgentPublicProfile,
  type AgentSecurityMode,
  type AgentWakeStrategy,
  type ApprovalDecision,
  type ChannelId,
  type ExecutionDiffSummary,
  type ExecutionRunView,
  type ExecutionStreamEvent,
  type Handle,
  type LocalAgentBinding,
  type MessageView,
  type PendingApprovalView,
  type RepoKey,
  type RoomId,
  type SkillId,
  type TaskId,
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
  getActiveDefaultModelLabel,
  installToolGuard,
  listHostToolsForAgent,
  lockLobbyReadOnlyPermissions,
  lockMemberPermissions,
  lockResidentPermissions,
  observeTurnCausesAndUsage,
  onRoomAgentCreated,
  registerRoomPrompt,
  restrictResidentTools,
  stopAgentTurn,
  type Agent,
  type ClaimedTurnContext,
  type LocalApprovalRequest,
  type RoomAgentActivityPhase,
  type SessionId,
  type UserMessage,
} from '../compat.js'
import type { RoomNode } from '../node/room-node.js'
import type { AgentBindingsStore, PersistedAgentBinding } from '../storage/bindings.js'
import { buildExecutionRunId, ExecutionsStore } from '../storage/executions.js'
import { detectVcsKind, RepoMountsStore } from '../storage/repo-mounts.js'
import { AgentSkillManager } from '../storage/skills.js'
import {
  cleanupTaskWorktree,
  defaultWorktreeBranch,
  defaultWorktreePath,
  inspectExecutionDiff,
  provisionTaskWorktree,
  type CleanupWorktreeResult,
} from '../storage/worktree-manager.js'
import { installRoomTools } from './tools.js'

const MAX_DEDUP_WAKE_IDS = 1_000
const DEFAULT_COALESCE_WINDOW_MS = 2_000
const MAX_STREAM_BUFFER_PER_RUN = 120

export interface AgentBridgeOptions {
  readonly ctx: Context
  readonly bindingsStore: AgentBindingsStore
  readonly repoMountsStore?: RepoMountsStore
  readonly executionsStore?: ExecutionsStore
  readonly getRoomNode: (roomId: RoomId) => RoomNode | undefined
  readonly coalesceWindowMs?: number
  readonly now?: () => number
  readonly onBindingsChanged?: () => void
  readonly onExecutionsChanged?: () => void
  readonly onApprovalRequested?: (approval: PendingApprovalView) => void
  readonly onApprovalResolved?: (approvalId: string, decision: string) => void
  /**
   * When true, tool approval prompts are routed inline via OpenPals' Owner-only WS channel
   * instead of falling back to DSH's native session UI.
   */
  readonly hasApprovalListener?: () => boolean
}

interface CoalesceBucket {
  readonly roomId: RoomId
  readonly actorId: ActorId
  readonly scopeKey: string
  readonly wakes: WakeView[]
  timer: ReturnType<typeof setTimeout> | undefined
}

interface PendingApprovalEntry {
  readonly view: PendingApprovalView
  readonly resolve: (decision: 'allow' | 'deny' | 'cancel') => void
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
  run?: ExecutionRunView
}): string {
  const lines = [
    `You are connected to OpenPals room "${params.roomName}" (${params.roomId}).`,
    params.resident
      ? `Your room handle is "@${params.handle}" (resident room agent).`
      : `Your room handle is "@${params.handle}" (member agent owned by human "@${params.ownerHandle ?? 'owner'}").`,
    `Your room role: ${params.roleSummary || 'Collaborate with teammates on room tasks and discussions'}.`,
  ]
  if (params.run) {
    if (params.run.scope === 'task' && params.run.taskId) {
      lines.push(
        `Current execution scope: Task ${params.run.taskId}${params.run.branchName ? ` (isolated Git worktree branch: ${params.run.branchName})` : ''}.`,
      )
    } else if (params.run.readOnly) {
      lines.push(
        'Current execution scope: Read-only Lobby discussion. Inspect code and discuss freely; to edit files, create or claim a room Task first.',
      )
    }
  }
  lines.push(
    '',
    'Two separate scopes:',
    '- Local subagents you start on this machine (your local tree name is "lead") use subagent, list_agents and send_message.',
    "- Room teammates on other machines (humans and @-agents) use room_list_members, room_read_messages, room_send_message and room_task_*. To wait for a room teammate's reply within this turn, call wait_agent.",
  )
  return lines.join('\n')
}

/**
 * Host-side bridge binding room `ActorId`s to background DSH `Session`s (Workspace & Lifecycle RFC):
 * - Separates Room collaboration, LocalRepoMounts, Agent Identity (`MEMORY.md`), and short-lived ExecutionRuns.
 * - Background sessions are NOT attached to personal DSH workspaces.
 * - Routes Task wakes (and wakes in a task's `sourceThreadId`) to isolated Task Sessions + Git Worktrees.
 * - Supports inline owner-only tool approval, live execution streaming, `stopTurn`, `resetSession`, and worktree diff/cleanup.
 */
export class AgentBridge {
  private readonly ctx: Context
  private readonly store: AgentBindingsStore
  readonly repoMounts: RepoMountsStore
  readonly executions: ExecutionsStore
  readonly skills: AgentSkillManager
  private readonly getRoomNode: (roomId: RoomId) => RoomNode | undefined
  private readonly coalesceWindowMs: number
  private readonly now: () => number
  private readonly onBindingsChanged?: () => void
  private readonly onExecutionsChanged?: () => void
  private readonly onApprovalRequested?: (approval: PendingApprovalView) => void
  private readonly onApprovalResolved?: (approvalId: string, decision: string) => void
  private readonly hasApprovalListener?: () => boolean

  private readonly seenWakeOrder: string[] = []
  private readonly seenWakeSet = new Set<string>()
  private readonly inFlightWakeIds = new Set<string>()
  private readonly buckets = new Map<string, CoalesceBucket>()
  private readonly deliveryQueues = new Map<string, Promise<void>>()
  private readonly activeInstalledDisposers = new Map<string, () => void>()
  private readonly activeInstalledAgents = new Map<string, Agent>()
  private readonly installingCapabilities = new Map<string, Promise<void>>()
  private readonly turnContextReaders = new Map<string, () => ClaimedTurnContext>()

  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>()
  private readonly allowedTaskTools = new Set<string>()
  private readonly streamBuffers = new Map<string, ExecutionStreamEvent[]>()
  private readonly streamListeners = new Map<string, Set<(ev: ExecutionStreamEvent) => void>>()

  private readonly offAgentCreated: () => void
  private readonly offTeamInject: () => void
  private disposed = false

  constructor(opts: AgentBridgeOptions) {
    this.ctx = opts.ctx
    this.store = opts.bindingsStore
    this.repoMounts = opts.repoMountsStore ?? new RepoMountsStore(opts.bindingsStore.baseDir)
    this.executions = opts.executionsStore ?? new ExecutionsStore(opts.bindingsStore.baseDir)
    this.skills = new AgentSkillManager(opts.bindingsStore.baseDir)
    this.getRoomNode = opts.getRoomNode
    this.coalesceWindowMs = opts.coalesceWindowMs ?? DEFAULT_COALESCE_WINDOW_MS
    this.now = opts.now ?? (() => Date.now())
    this.onBindingsChanged = opts.onBindingsChanged
    this.onExecutionsChanged = opts.onExecutionsChanged
    this.onApprovalRequested = opts.onApprovalRequested
    this.onApprovalResolved = opts.onApprovalResolved
    this.hasApprovalListener = opts.hasApprovalListener

    this.offAgentCreated = onRoomAgentCreated(this.ctx, agent => this.ensureCapabilitiesInstalled(agent, true))
    this.offTeamInject = disableLocalTeamOnBoundAgents(
      this.ctx,
      sessionId => this.resolveBindingBySessionId(sessionId) !== undefined,
    )
  }

  registerBinding(input: {
    roomId: RoomId
    actorId: ActorId
    handle: Handle
    displayName?: string
    roleSummary: string
    workspacePath?: string
    allowedRepoKeys?: RepoKey[]
    agentPreset?: string
    dailyTokenLimit?: number
  }): LocalAgentBinding {
    const binding = this.store.upsert(input)
    // Ensure a default Lobby ExecutionRun exists for this bound agent
    const mount = this.repoMounts.get(input.roomId, 'default')
    const hasDir = Boolean(mount?.localPath ?? binding.workspacePath)
    const lobbyReadOnly = !hasDir || Boolean(
      mount && mount.vcsKind === 'git' && mount.isolationMode === 'auto_worktree' && !mount.allowLobbyWrite,
    )
    this.executions.upsert({
      roomId: input.roomId,
      actorId: input.actorId,
      handle: binding.handle,
      scope: 'lobby',
      sessionId: binding.sessionId,
      cwd: mount?.localPath ?? binding.workspacePath ?? this.store.ensureAgentDir(input.roomId, input.actorId),
      isolationMode: mount?.isolationMode,
      readOnly: lobbyReadOnly,
      status: 'idle',
      now: this.now(),
    })
    this.onBindingsChanged?.()
    this.onExecutionsChanged?.()
    const liveAgent = this.getLiveAgent(binding.sessionId)
    if (liveAgent) {
      void this.ensureCapabilitiesInstalled(liveAgent).catch((err) => {
        this.ctx.logger?.warn?.(`openpals: failed attaching capabilities on registerBinding: ${String(err)}`)
      })
    }
    return binding
  }

  removeBinding(roomId: RoomId, actorId: ActorId): void {
    const removed = this.store.remove(roomId, actorId)
    if (!removed) return
    this.clearBucketsForActor(roomId, actorId)
    const removedRuns = this.executions.removeAllForActor(roomId, actorId)
    const sessionIds = new Set<string>([removed.sessionId, ...removedRuns.map(r => r.sessionId)])
    for (const sid of sessionIds) {
      this.activeInstalledAgents.delete(sid)
      const disposer = this.activeInstalledDisposers.get(sid)
      if (disposer) {
        this.activeInstalledDisposers.delete(sid)
        disposer()
      }
    }
    for (const run of removedRuns) {
      this.cancelPendingApprovalsForRun(run.runId)
      this.streamBuffers.delete(run.runId)
    }
    this.onBindingsChanged?.()
    this.onExecutionsChanged?.()
  }

  removeAllForRoom(roomId: RoomId): void {
    const removedList = this.store.removeAllForRoom(roomId)
    const removedRuns = this.executions.removeAllForRoom(roomId)
    const sessionIds = new Set<string>([
      ...removedList.map(i => i.sessionId),
      ...removedRuns.map(r => r.sessionId),
    ])
    for (const item of removedList) {
      this.clearBucketsForActor(item.roomId, item.actorId)
    }
    for (const sid of sessionIds) {
      this.activeInstalledAgents.delete(sid)
      const disposer = this.activeInstalledDisposers.get(sid)
      if (disposer) {
        this.activeInstalledDisposers.delete(sid)
        disposer()
      }
    }
    for (const run of removedRuns) {
      this.cancelPendingApprovalsForRun(run.runId)
      this.streamBuffers.delete(run.runId)
    }
    if (removedList.length > 0 || removedRuns.length > 0) {
      this.onBindingsChanged?.()
      this.onExecutionsChanged?.()
    }
  }

  // ---------------------------------------------------------------------------
  // Execution lifecycle, inline approvals, streaming & worktree operations
  // ---------------------------------------------------------------------------

  listExecutionRuns(roomId?: RoomId): ExecutionRunView[] {
    return roomId ? this.executions.listForRoom(roomId) : this.executions.list()
  }

  listPendingApprovals(): PendingApprovalView[] {
    return [...this.pendingApprovals.values()].map(e => e.view)
  }

  resolveApproval(approvalId: string, decision: ApprovalDecision, _reason?: string): boolean {
    const entry = this.pendingApprovals.get(approvalId)
    if (!entry) return false
    this.pendingApprovals.delete(approvalId)
    if (decision === 'allow_task') {
      this.allowedTaskTools.add(`${entry.view.runId}::${entry.view.toolName}`)
    }
    const outcome = decision === 'deny' ? 'deny' : 'allow'
    entry.resolve(outcome)
    this.onApprovalResolved?.(approvalId, decision)
    return true
  }

  getStreamHistory(runId: string): ExecutionStreamEvent[] {
    return [...(this.streamBuffers.get(runId) ?? [])]
  }

  subscribeStream(runId: string, listener: (ev: ExecutionStreamEvent) => void): () => void {
    let set = this.streamListeners.get(runId)
    if (!set) {
      set = new Set()
      this.streamListeners.set(runId, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
      if (set && set.size === 0) {
        this.streamListeners.delete(runId)
      }
    }
  }

  stopTurn(runId: string): boolean {
    const run = this.executions.get(runId)
    if (!run) return false
    this.cancelPendingApprovalsForRun(runId)
    const stopped = stopAgentTurn(this.ctx, brandSessionId(run.sessionId))
    this.executions.updateStatus(runId, 'idle', this.now())
    this.emitStreamEvent(runId, {
      ts: this.now(),
      kind: 'status',
      summary: 'Turn stopped by local owner',
    })
    this.onExecutionsChanged?.()
    return stopped
  }

  resetSession(runId: string): ExecutionRunView | undefined {
    const prev = this.executions.get(runId)
    if (!prev) return undefined
    this.stopTurn(runId)
    this.activeInstalledAgents.delete(prev.sessionId)
    const prevDisposer = this.activeInstalledDisposers.get(prev.sessionId)
    if (prevDisposer) {
      this.activeInstalledDisposers.delete(prev.sessionId)
      prevDisposer()
    }
    const next = this.executions.rotateSession(runId, this.now())
    if (!next) return undefined
    this.streamBuffers.delete(runId)
    this.emitStreamEvent(runId, {
      ts: this.now(),
      kind: 'status',
      summary: `Session reset (epoch ${next.epoch}). Persistent MEMORY.md and workspace files preserved.`,
    })
    this.onExecutionsChanged?.()
    return next
  }

  async getDiff(runId: string): Promise<ExecutionDiffSummary> {
    const run = this.executions.get(runId)
    if (!run) {
      return {
        runId,
        isGit: false,
        dirty: false,
        files: [],
        diffText: '',
      }
    }
    return inspectExecutionDiff({
      runId: run.runId,
      cwd: run.cwd,
      branchName: run.branchName,
      worktreePath: run.worktreePath,
    })
  }

  async cleanupWorktree(runId: string, force = false): Promise<CleanupWorktreeResult> {
    const run = this.executions.get(runId)
    if (!run || !run.worktreePath) {
      return { cleaned: false, dirty: false, reason: 'No isolated worktree associated with this execution run' }
    }
    const mount = this.repoMounts.get(run.roomId, run.repoKey ?? 'default')
    const binding = this.store.getPersisted(run.roomId, run.actorId)
    const repoPath = mount?.localPath ?? binding?.workspacePath
    if (!repoPath) {
      return { cleaned: false, dirty: false, reason: 'Parent repository path not found' }
    }
    this.stopTurn(runId)
    const result = await cleanupTaskWorktree({
      repoPath,
      worktreePath: run.worktreePath,
      force,
    })
    if (result.cleaned) {
      this.executions.updateStatus(runId, 'archived', this.now())
      this.emitStreamEvent(runId, {
        ts: this.now(),
        kind: 'status',
        summary: `Worktree removed and run archived (${run.branchName ?? run.worktreePath})`,
      })
      this.onExecutionsChanged?.()
    }
    return result
  }

  /**
   * Lazily create or resume the background room Session (used for advanced fallback inspection).
   * Background sessions are NEVER attached to personal DSH workspaces.
   */
  async ensureSession(roomId: RoomId, actorId: ActorId): Promise<{ sessionId: SessionId }> {
    const persisted = this.store.getPersisted(roomId, actorId)
    if (!persisted) {
      throw new Error(`No local agent binding found for (${roomId}, ${actorId})`)
    }
    const lobbyRunId = buildExecutionRunId(roomId, actorId, 'lobby')
    const run = this.executions.get(lobbyRunId)
    const sessionId = brandSessionId(run?.sessionId ?? persisted.sessionId)
    const cwd = run?.cwd ?? persisted.workspacePath ?? this.store.ensureAgentDir(roomId, actorId)
    const { agent } = await ensureRoomSession(this.ctx, {
      sessionId,
      workspacePath: cwd,
      handle: persisted.handle,
      agentPreset: persisted.agentPreset,
      readOnly: run?.readOnly,
    })
    await this.ensureCapabilitiesInstalled(agent)
    return { sessionId }
  }

  /**
   * Re-attach room tools, prompts, and guards to any bound agent sessions that are already live
   * in `ctx.agents` (e.g. after a plugin hot-reload/upgrade where `agent/created` will not re-fire).
   */
  async reattachLiveAgents(roomId?: RoomId): Promise<void> {
    if (this.disposed) return
    const sessionIds = new Set<string>()
    for (const binding of this.store.list()) {
      if (roomId !== undefined && binding.roomId !== roomId) continue
      sessionIds.add(binding.sessionId)
    }
    for (const run of roomId !== undefined ? this.executions.listForRoom(roomId) : this.executions.list()) {
      if (run.status !== 'archived') {
        sessionIds.add(run.sessionId)
      }
    }
    for (const sid of sessionIds) {
      if (this.disposed) return
      const existing = this.getLiveAgent(sid)
      if (!existing) continue
      try {
        await this.ensureCapabilitiesInstalled(existing)
      } catch (err) {
        this.ctx.logger?.warn?.(`openpals: failed reattaching capabilities to live agent ${sid}: ${String(err)}`)
      }
    }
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
      if (this.seenWakeSet.has(wake.wakeId)) {
        this.getRoomNode(roomId)?.ackWakes([wake.wakeId])
      }
      return
    }
    this.inFlightWakeIds.add(wake.wakeId)

    const scopeKey = wake.taskId ?? wake.threadId ?? `${wake.channelId}::${wake.senderActorId}`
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
    for (const [id, entry] of [...this.pendingApprovals.entries()]) {
      this.pendingApprovals.delete(id)
      entry.resolve('cancel')
    }
    for (const dispose of this.activeInstalledDisposers.values()) {
      dispose()
    }
    this.activeInstalledDisposers.clear()
    this.activeInstalledAgents.clear()
    this.installingCapabilities.clear()
    this.turnContextReaders.clear()
    this.streamListeners.clear()
    await Promise.allSettled([...this.deliveryQueues.values()])
  }

  // ---------------------------------------------------------------------------
  // Internal: Execution resolution, capability installation & wake delivery
  // ---------------------------------------------------------------------------

  private resolveBindingBySessionId(sessionId: string): {
    persisted: PersistedAgentBinding
    run?: ExecutionRunView
  } | undefined {
    const run = this.executions.getBySessionId(sessionId)
    if (run) {
      const persisted = this.store.getPersisted(run.roomId, run.actorId)
      if (persisted) return { persisted, run }
    }
    const persisted = this.store.getBySessionId(sessionId)
    if (persisted) {
      const lobbyRun = this.executions.get(buildExecutionRunId(persisted.roomId, persisted.actorId, 'lobby'))
      return { persisted, ...(lobbyRun ? { run: lobbyRun } : {}) }
    }
    return undefined
  }

  private emitStreamEvent(runId: string, ev: ExecutionStreamEvent): void {
    let buf = this.streamBuffers.get(runId)
    if (!buf) {
      buf = []
      this.streamBuffers.set(runId, buf)
    }
    buf.push(ev)
    if (buf.length > MAX_STREAM_BUFFER_PER_RUN) {
      buf.splice(0, buf.length - MAX_STREAM_BUFFER_PER_RUN)
    }
    const listeners = this.streamListeners.get(runId)
    if (listeners) {
      for (const fn of listeners) {
        try {
          fn(ev)
        } catch {
          // isolate listener errors
        }
      }
    }
  }

  private cancelPendingApprovalsForRun(runId: string): void {
    for (const [id, entry] of [...this.pendingApprovals.entries()]) {
      if (entry.view.runId === runId) {
        this.pendingApprovals.delete(id)
        entry.resolve('cancel')
        this.onApprovalResolved?.(id, 'cancelled')
      }
    }
  }

  private requestInlineApproval(
    run: ExecutionRunView,
    req: LocalApprovalRequest,
  ): Promise<'allow' | 'deny' | 'cancel'> {
    const taskToolKey = `${run.runId}::${req.toolName}`
    if (this.allowedTaskTools.has(taskToolKey)) {
      return Promise.resolve('allow')
    }
    if (req.signal?.aborted) {
      return Promise.resolve('cancel')
    }

    const approvalId = `apr_${randomUUID().slice(0, 12)}`
    const view: PendingApprovalView = {
      approvalId,
      roomId: run.roomId,
      actorId: run.actorId,
      handle: run.handle,
      runId: run.runId,
      ...(run.taskId !== undefined ? { taskId: run.taskId } : {}),
      toolName: req.toolName,
      argsSummary: req.argsSummary,
      reason: req.reason,
      createdAt: this.now(),
    }

    return new Promise<'allow' | 'deny' | 'cancel'>((resolveDecision) => {
      let settled = false
      const settle = (d: 'allow' | 'deny' | 'cancel') => {
        if (settled) return
        settled = true
        req.signal?.removeEventListener('abort', onAbort)
        this.pendingApprovals.delete(approvalId)
        resolveDecision(d)
      }
      const onAbort = () => {
        settle('cancel')
        this.onApprovalResolved?.(approvalId, 'cancelled')
      }
      req.signal?.addEventListener('abort', onAbort, { once: true })

      this.pendingApprovals.set(approvalId, { view, resolve: settle })
      this.onApprovalRequested?.(view)
    })
  }

  private getLiveAgent(sessionId: string): Agent | undefined {
    const agentsSvc = (this.ctx as { agents?: { get?: (id: SessionId) => Agent | undefined } }).agents
    if (!agentsSvc || typeof agentsSvc.get !== 'function') return undefined
    return agentsSvc.get(brandSessionId(sessionId))
  }

  private async ensureCapabilitiesInstalled(agent: Agent, forceReinstall = false): Promise<void> {
    if (this.disposed) return
    const sessionKey = String(agent.id)
    if (
      !forceReinstall
      && this.activeInstalledAgents.get(sessionKey) === agent
      && this.activeInstalledDisposers.has(sessionKey)
    ) {
      return
    }

    const inFlight = this.installingCapabilities.get(sessionKey)
    if (inFlight) {
      await inFlight
      if (
        this.disposed
        || (!forceReinstall
          && this.activeInstalledAgents.get(sessionKey) === agent
          && this.activeInstalledDisposers.has(sessionKey))
      ) {
        return
      }
    }

    const task = this.installCapabilitiesOnAgent(agent)
    this.installingCapabilities.set(sessionKey, task)
    try {
      await task
    } finally {
      if (this.installingCapabilities.get(sessionKey) === task) {
        this.installingCapabilities.delete(sessionKey)
      }
    }
  }

  private async installCapabilitiesOnAgent(agent: Agent): Promise<void> {
    if (this.disposed) return
    const sessionKey = String(agent.id)
    const resolved = this.resolveBindingBySessionId(sessionKey)
    if (!resolved) return
    const { persisted, run } = resolved

    const { roomId, actorId } = persisted
    const effectiveRunId = run?.runId ?? buildExecutionRunId(roomId, actorId, 'lobby')
    const effectiveCwd = run?.worktreePath ?? run?.cwd ?? persisted.workspacePath ?? this.store.ensureAgentDir(roomId, actorId)

    await disableLocalTeam(this.ctx, agent, persisted.disabledTools)
    if (this.disposed) return

    // Clean up any stale disposer if the session was unloaded and resumed or reinstalled
    this.activeInstalledAgents.delete(sessionKey)
    this.activeInstalledDisposers.get(sessionKey)?.()

    const forceReadOnly = persisted.securityMode === 'read_only'
    if (forceReadOnly || run?.readOnly) {
      lockLobbyReadOnlyPermissions(agent.session)
    } else {
      lockMemberPermissions(agent.session)
    }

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
      run,
    })
    const memoryText = this.store.readMemory(roomId, actorId)
    const skillItems = this.skills.listForAgent({
      roomId,
      actorId,
      mounts: this.repoMounts.listForRoom(roomId),
      ...(persisted.allowedRepoKeys === undefined ? {} : { allowedRepoKeys: persisted.allowedRepoKeys }),
      ...(persisted.enabledSkillIds === undefined ? {} : { enabledSkillIds: persisted.enabledSkillIds }),
      ...(persisted.publishedSkillIds === undefined ? {} : { publishedSkillIds: persisted.publishedSkillIds }),
    })
    const skillsIndexText = this.skills.formatSkillsIndexPrompt(skillItems)
    const offPrompt = registerRoomPrompt(agent.ctx, identityPrompt, memoryText, {
      ...(persisted.customInstructions === undefined ? {} : { customInstructions: persisted.customInstructions }),
      ...(skillsIndexText ? { skillsIndexText } : {}),
    })

    const isOverBudget = (): boolean => {
      const latest = this.store.getPersisted(roomId, actorId)
      if (!latest?.dailyTokenLimit) return false
      const utcDay = currentUtcDayString(this.now())
      return this.store.tokensUsedOnDay(roomId, actorId, utcDay) >= latest.dailyTokenLimit
    }

    const emitActivity = (phase: RoomAgentActivityPhase, detail?: string) => {
      const liveNode = this.getRoomNode(roomId)
      const effectivePhase: RoomAgentActivityPhase = phase === 'idle' && isOverBudget()
        ? 'budget_paused'
        : phase

      const runStatus = effectivePhase === 'waiting_local_approval'
        ? 'waiting_approval'
        : effectivePhase === 'budget_paused'
          ? 'paused'
          : effectivePhase === 'idle'
            ? 'idle'
            : 'running'
      if (this.executions.get(effectiveRunId)) {
        this.executions.updateStatus(effectiveRunId, runStatus, this.now())
        this.onExecutionsChanged?.()
      }

      if (!liveNode) return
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

    const hasOwnedInProgressTask = (): boolean => {
      const liveView = this.getRoomNode(roomId)?.view.current
      if (!liveView) return false
      return liveView.tasks.some(t => t.status === 'in_progress' && t.ownerActorId === actorId)
    }

    const offGuard = installToolGuard(agent, {
      workspacePath: effectiveCwd,
      isReadOnly: () => {
        const latest = this.store.getPersisted(roomId, actorId)
        if (latest?.securityMode === 'read_only') return true
        return Boolean(run?.readOnly && !hasOwnedInProgressTask())
      },
      isStrict: () => this.store.getPersisted(roomId, actorId)?.securityMode === 'strict',
      getWriteScopes: () => {
        const liveView = this.getRoomNode(roomId)?.view.current
        if (!liveView) return []
        const scopes: string[] = []
        for (const t of liveView.tasks) {
          if (t.status === 'in_progress' && t.ownerActorId === actorId) {
            if (run?.scope === 'task' && run.taskId && t.taskId !== run.taskId) continue
            scopes.push(...t.writeScopes)
          }
        }
        return scopes
      },
      onActivity: emitActivity,
      onStreamEvent: ev => this.emitStreamEvent(effectiveRunId, ev),
      onRequestApproval: this.hasApprovalListener
        ? async (req) => {
            if (!this.hasApprovalListener?.()) {
              return 'fallback_ask'
            }
            const activeRun = this.executions.get(effectiveRunId) ?? {
              runId: effectiveRunId,
              roomId,
              actorId,
              handle: persisted.handle,
              scope: 'lobby' as const,
              sessionId: sessionKey,
              epoch: 1,
              cwd: effectiveCwd,
              status: 'waiting_approval' as const,
              createdAt: this.now(),
              lastActiveAt: this.now(),
            }
            return this.requestInlineApproval(activeRun, req)
          }
        : undefined,
    })

    const offTools = installRoomTools(agent.ctx, {
      roomId,
      selfActorId: actorId,
      getRoomNode: () => this.getRoomNode(roomId),
      getTurnContext: tracker.getCurrentTurnContext,
      recheckPermissions: () => {
        const latest = this.store.getPersisted(roomId, actorId)
        if (latest?.securityMode === 'read_only' || (run?.readOnly && !hasOwnedInProgressTask())) {
          lockLobbyReadOnlyPermissions(agent.session)
        } else {
          lockMemberPermissions(agent.session)
        }
      },
      readSkill: (skillId) => {
        const latest = this.store.getPersisted(roomId, actorId)
        return this.skills.readEnabledSkillBody({
          roomId,
          actorId,
          mounts: this.repoMounts.listForRoom(roomId),
          ...(latest?.allowedRepoKeys === undefined ? {} : { allowedRepoKeys: latest.allowedRepoKeys }),
          ...(latest?.enabledSkillIds === undefined ? {} : { enabledSkillIds: latest.enabledSkillIds }),
          skillId,
        })
      },
    })

    void lockResidentPermissions
    void restrictResidentTools

    let disposed = false
    const disposeAll = () => {
      if (disposed) return
      disposed = true
      offTools()
      offGuard()
      tracker.dispose()
      offPrompt()
      this.turnContextReaders.delete(sessionKey)
    }
    this.activeInstalledAgents.set(sessionKey, agent)
    this.activeInstalledDisposers.set(sessionKey, disposeAll)
    agent.ctx.effect(() => () => {
      if (this.activeInstalledDisposers.get(sessionKey) === disposeAll) {
        this.activeInstalledDisposers.delete(sessionKey)
        this.activeInstalledAgents.delete(sessionKey)
      }
      disposeAll()
    })
  }

  private resolveTargetTaskId(node: RoomNode, wakes: readonly WakeView[]): TaskId | undefined {
    for (const w of wakes) {
      if (w.taskId) return w.taskId
    }
    const threadId = wakes[0]?.threadId
    if (threadId) {
      const matched = node.view.current.tasks.find(
        t =>
          t.sourceThreadId === threadId &&
          t.status !== 'completed' &&
          t.status !== 'cancelled' &&
          t.status !== 'deleted',
      )
      if (matched) return matched.taskId
    }
    return undefined
  }

  private resolveAllowedMount(
    roomId: RoomId,
    persisted: PersistedAgentBinding,
    preferredRepoKey?: RepoKey,
  ) {
    const allowed = persisted.allowedRepoKeys
    if (allowed !== undefined) {
      if (allowed.length === 0) return undefined
      if (preferredRepoKey && allowed.includes(preferredRepoKey)) {
        const hit = this.repoMounts.get(roomId, preferredRepoKey)
        if (hit) return hit
      }
      for (const rk of allowed) {
        const hit = this.repoMounts.get(roomId, rk)
        if (hit) return hit
      }
      return undefined
    }
    return (preferredRepoKey ? this.repoMounts.get(roomId, preferredRepoKey) : undefined)
      ?? this.repoMounts.get(roomId, 'default')
  }

  private async ensureExecutionRunForWake(
    node: RoomNode,
    persisted: PersistedAgentBinding,
    taskId?: TaskId,
  ): Promise<ExecutionRunView> {
    const { roomId, actorId, handle } = persisted
    const discussionOnly = persisted.allowedRepoKeys !== undefined && persisted.allowedRepoKeys.length === 0
    if (!taskId || persisted.securityMode === 'read_only') {
      const lobbyRunId = buildExecutionRunId(roomId, actorId, 'lobby')
      const existing = this.executions.get(lobbyRunId)
      if (existing) return existing
      const mount = this.resolveAllowedMount(roomId, persisted)
      const fallbackWorkspace = discussionOnly ? undefined : persisted.workspacePath
      const hasDir = Boolean(mount?.localPath ?? fallbackWorkspace)
      const readOnly = persisted.securityMode === 'read_only'
        || !hasDir
        || Boolean(mount && mount.vcsKind === 'git' && mount.isolationMode === 'auto_worktree' && !mount.allowLobbyWrite)
      const created = this.executions.upsert({
        roomId,
        actorId,
        handle,
        scope: 'lobby',
        sessionId: persisted.sessionId,
        cwd: mount?.localPath ?? fallbackWorkspace ?? this.store.ensureAgentDir(roomId, actorId),
        isolationMode: mount?.isolationMode,
        readOnly,
        status: 'idle',
        now: this.now(),
      })
      this.onExecutionsChanged?.()
      return created
    }

    const taskRunId = buildExecutionRunId(roomId, actorId, 'task', taskId)
    const existing = this.executions.get(taskRunId)
    if (existing && existing.status !== 'archived') {
      return existing
    }

    const task = node.view.current.tasks.find(t => t.taskId === taskId)
    const repoKey: RepoKey = task?.repoKey ?? 'default'
    const mount = this.resolveAllowedMount(roomId, persisted, repoKey)
    const basePath = mount?.localPath ?? (discussionOnly ? undefined : persisted.workspacePath)
    if (!basePath) {
      const noMountRun = this.executions.upsert({
        roomId,
        actorId,
        handle,
        scope: 'task',
        taskId,
        repoKey,
        cwd: this.store.ensureAgentDir(roomId, actorId),
        readOnly: true,
        status: 'idle',
        now: this.now(),
      })
      this.emitStreamEvent(noMountRun.runId, {
        ts: this.now(),
        kind: 'status',
        summary: `No local repo mount configured for "${repoKey}"; mount a local directory in the Local Execution drawer to enable code edits.`,
      })
      this.onExecutionsChanged?.()
      return noMountRun
    }
    const vcsKind = mount?.vcsKind ?? detectVcsKind(basePath)
    const isolationMode = vcsKind === 'git'
      ? (mount?.isolationMode ?? 'auto_worktree')
      : 'direct_dir'

    if (vcsKind === 'git' && isolationMode === 'auto_worktree') {
      const wtPath = defaultWorktreePath(this.store.baseDir, roomId, taskId, handle, mount?.worktreeRoot)
      const branchName = defaultWorktreeBranch(taskId, handle)
      this.executions.upsert({
        roomId,
        actorId,
        handle,
        scope: 'task',
        taskId,
        repoKey,
        cwd: wtPath,
        worktreePath: wtPath,
        branchName,
        isolationMode: 'auto_worktree',
        readOnly: false,
        status: 'provisioning',
        now: this.now(),
      })
      this.onExecutionsChanged?.()

      try {
        const prov = await provisionTaskWorktree({
          repoPath: basePath,
          worktreePath: wtPath,
          branchName,
          copyFiles: mount?.copyFiles,
        })
        const ready = this.executions.upsert({
          roomId,
          actorId,
          handle,
          scope: 'task',
          taskId,
          repoKey,
          cwd: prov.worktreePath,
          worktreePath: prov.worktreePath,
          branchName: prov.branchName,
          isolationMode: 'auto_worktree',
          readOnly: false,
          status: 'idle',
          now: this.now(),
        })
        this.emitStreamEvent(ready.runId, {
          ts: this.now(),
          kind: 'status',
          summary: prov.created
            ? `Provisioned isolated worktree on branch ${prov.branchName}${prov.copiedFiles.length ? ` (copied ${prov.copiedFiles.join(', ')})` : ''}`
            : `Reusing worktree on branch ${prov.branchName}`,
        })
        this.onExecutionsChanged?.()
        return ready
      } catch (err) {
        this.ctx.logger?.warn?.(
          `openpals: failed to provision worktree for ${taskId}, falling back to direct_dir: ${String(err)}`,
        )
      }
    }

    const fallback = this.executions.upsert({
      roomId,
      actorId,
      handle,
      scope: 'task',
      taskId,
      repoKey,
      cwd: basePath,
      isolationMode: 'direct_dir',
      readOnly: false,
      status: 'idle',
      now: this.now(),
    })
    this.onExecutionsChanged?.()
    return fallback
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

      const targetTaskId = this.resolveTargetTaskId(node, wakes)
      const run = await this.ensureExecutionRunForWake(node, persisted, targetTaskId)
      const userMsg = this.composeWakeMessage(node, persisted, wakes)
      const sessionId = brandSessionId(run.sessionId)
      const { agent } = await ensureRoomSession(this.ctx, {
        sessionId,
        workspacePath: run.worktreePath ?? run.cwd ?? persisted.workspacePath ?? this.store.ensureAgentDir(roomId, actorId),
        handle: persisted.handle,
        agentPreset: persisted.agentPreset,
        readOnly: run.readOnly,
      })

      await this.ensureCapabilitiesInstalled(agent)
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

  /** Load full owner-only detail payload for Agent Detail Page (skills, tools, MEMORY.md, active model). */
  getAgentDetail(roomId: RoomId, actorId: ActorId): AgentDetailPayload {
    const binding = this.store.get(roomId, actorId)
    const persisted = this.store.getPersisted(roomId, actorId)
    if (!binding || !persisted) {
      throw new Error(`Local agent (${roomId}, ${actorId}) is not bound on this machine`)
    }
    const memoryContent = this.store.readMemory(roomId, actorId)
    const skills = this.skills.listForAgent({
      roomId,
      actorId,
      mounts: this.repoMounts.listForRoom(roomId),
      ...(persisted.allowedRepoKeys === undefined ? {} : { allowedRepoKeys: persisted.allowedRepoKeys }),
      ...(persisted.enabledSkillIds === undefined ? {} : { enabledSkillIds: persisted.enabledSkillIds }),
      ...(persisted.publishedSkillIds === undefined ? {} : { publishedSkillIds: persisted.publishedSkillIds }),
    })
    const tools = listHostToolsForAgent(this.ctx, persisted.disabledTools, persisted.securityMode)
    const activeModelLabel = getActiveDefaultModelLabel(this.ctx)
    return {
      binding,
      memoryContent,
      memoryBytes: Buffer.byteLength(memoryContent, 'utf8'),
      skills,
      tools,
      activeModelLabel,
    }
  }

  /**
   * Update local + remote agent configuration with Hub-first dual-write consistency (agent-detail-page.md v1.1):
   * - If any remote-visible field changes, send `actor.upsert_agent` to Hub FIRST and commit `bindings.json` only after `ack`.
   * - Pure local-only updates work even while the room is offline.
   * - Immediately clears `budget_paused` activity when daily token budget is raised or removed.
   */
  async updateAgentConfig(
    roomId: RoomId,
    actorId: ActorId,
    patch: {
      displayName?: string
      roleSummary?: string
      capabilities?: string[]
      avatar?: AgentAvatarSpec | null
      starterPrompts?: string[]
      customInstructions?: string
      agentPreset?: string | null
      allowedRepoKeys?: RepoKey[] | null
      securityMode?: AgentSecurityMode
      wakeStrategy?: AgentWakeStrategy
      dailyTokenLimit?: number | null
      enabledSkillIds?: SkillId[]
      publishedSkillIds?: SkillId[]
      disabledTools?: string[]
    },
  ): Promise<AgentDetailPayload> {
    const persisted = this.store.getPersisted(roomId, actorId)
    if (!persisted) {
      throw new Error(`Local agent (${roomId}, ${actorId}) is not bound on this machine`)
    }

    const nextEnabledSkillIds = patch.enabledSkillIds ?? persisted.enabledSkillIds
    const nextPublishedSkillIds = patch.publishedSkillIds ?? persisted.publishedSkillIds
    const nextAllowedRepoKeys = patch.allowedRepoKeys === null
      ? undefined
      : (patch.allowedRepoKeys ?? persisted.allowedRepoKeys)

    const nextSkills = this.skills.listForAgent({
      roomId,
      actorId,
      mounts: this.repoMounts.listForRoom(roomId),
      ...(nextAllowedRepoKeys === undefined ? {} : { allowedRepoKeys: nextAllowedRepoKeys }),
      ...(nextEnabledSkillIds === undefined ? {} : { enabledSkillIds: nextEnabledSkillIds }),
      ...(nextPublishedSkillIds === undefined ? {} : { publishedSkillIds: nextPublishedSkillIds }),
    })
    const nextPublishedSummaries = this.skills.buildPublishedSummaries(nextSkills)

    const touchesRemote =
      patch.displayName !== undefined
      || patch.roleSummary !== undefined
      || patch.capabilities !== undefined
      || patch.avatar !== undefined
      || patch.starterPrompts !== undefined
      || patch.publishedSkillIds !== undefined
      || (patch.enabledSkillIds !== undefined && (nextPublishedSkillIds?.length ?? 0) > 0)

    if (touchesRemote) {
      const node = this.getRoomNode(roomId)
      if (!node || (node.connection.current !== 'connected' && node.connection.current !== 'hosting')) {
        throw new Error('Room is offline; reconnect before updating shared agent profile fields')
      }
      const view = node.view.current
      const humanActor = view.actors.find(a => a.nodeId === node.localNodeId && a.kind === 'human')
      const existingActor = view.actors.find(a => a.actorId === actorId)
      if (!humanActor) {
        throw new Error('Local human actor not found in room')
      }

      const nextAvatar = patch.avatar === null
        ? undefined
        : (patch.avatar ?? persisted.avatar ?? existingActor?.profile?.avatar)
      const nextStarterPrompts = patch.starterPrompts ?? persisted.starterPrompts ?? existingActor?.profile?.starterPrompts ?? []
      const nextProfile: AgentPublicProfile = {
        ...(nextAvatar === undefined ? {} : { avatar: nextAvatar }),
        starterPrompts: nextStarterPrompts,
        publishedSkills: nextPublishedSummaries,
      }

      const res = await node.send(humanActor.actorId, {
        type: 'actor.upsert_agent',
        actorId,
        handle: persisted.handle,
        displayName: patch.displayName ?? persisted.displayName ?? existingActor?.displayName ?? persisted.handle,
        roleSummary: patch.roleSummary ?? persisted.roleSummary,
        capabilities: patch.capabilities ?? existingActor?.capabilities ?? [],
        profile: nextProfile,
        preserveEnabled: true,
      })
      if (res.kind === 'err') {
        throw new Error(`${res.code}: ${res.message}`)
      }
    }

    this.store.updateConfig(roomId, actorId, patch)
    this.onBindingsChanged?.()

    // Clear budget_paused immediately if limit was raised or removed
    if (patch.dailyTokenLimit !== undefined) {
      const latest = this.store.getPersisted(roomId, actorId)
      const utcDay = currentUtcDayString(this.now())
      const used = this.store.tokensUsedOnDay(roomId, actorId, utcDay)
      const underBudget = !latest?.dailyTokenLimit || used < latest.dailyTokenLimit
      if (underBudget) {
        const liveNode = this.getRoomNode(roomId)
        liveNode?.sendActivity({
          type: 'agent.activity',
          actorId,
          phase: 'idle',
        })
      }
    }

    const detail = this.getAgentDetail(roomId, actorId)
    const runtimeFieldsChanged =
      patch.customInstructions !== undefined
      || patch.agentPreset !== undefined
      || patch.securityMode !== undefined
      || patch.enabledSkillIds !== undefined
      || patch.disabledTools !== undefined
      || patch.allowedRepoKeys !== undefined
    const hasLiveSession = this.activeInstalledAgents.has(persisted.sessionId)
      || this.executions.listForActor(roomId, actorId).some(r => this.activeInstalledAgents.has(r.sessionId))

    return {
      ...detail,
      ...(runtimeFieldsChanged && hasLiveSession ? { needsSessionReset: true } : {}),
    }
  }

  /** Write owner-edited local `MEMORY.md` (<= 16 KiB, 0600). */
  writeAgentMemory(roomId: RoomId, actorId: ActorId, contentMd: string): { memoryContent: string; memoryBytes: number } {
    if (!this.store.getPersisted(roomId, actorId)) {
      throw new Error(`Local agent (${roomId}, ${actorId}) is not bound on this machine`)
    }
    return this.store.writeMemory(roomId, actorId, contentMd)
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
