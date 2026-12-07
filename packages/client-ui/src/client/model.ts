import type { ConnectionWebSocket } from '@deepseek-ai/dsh-client-connection/client'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'
import { getSoloSandboxPreset } from './invite-share-utils.js'
import {
  BrowserDownstreamFrameSchema,
  DEFAULT_GENERAL_CHANNEL_ID,
  HANDLE_PATTERN,
  mintUuidV7Hex,
  type ActorId,
  type ActorView,
  type AgentActivityState,
  type AgentAvatarSpec,
  type AgentDetailPayload,
  type AgentPresetOption,
  type AgentSecurityMode,
  type AgentWakeStrategy,
  type ApprovalDecision,
  type BaselinePart,
  type BrowserUpstreamFrame,
  type ChannelId,
  type ChannelView,
  type CommandAction,
  type CommandResultFrame,
  type DomainEvent,
  type ExecutionDiffSummary,
  type ExecutionRunView,
  type ExecutionStreamEvent,
  type Handle,
  type InviteMode,
  type InviteStatusView,
  type InviteTicketSummary,
  type LocalAgentBinding,
  type LocalRepoMount,
  type LocalRoomSummary,
  type LocalWorkspaceSummary,
  type MemoryDocView,
  type MessageBlock,
  type MessageId,
  type MessageView,
  type NodeId,
  type NodeView,
  type PendingApprovalView,
  type PushFrame,
  type RepoIsolationMode,
  type RepoKey,
  type RoomId,
  type RoomMetaView,
  type SkillId,
  type SyncFrame,
  type TaskDepView,
  type TaskId,
  type TaskTransition,
  type TaskView,
  type ThreadId,
  type ThreadStatus,
  type ThreadView,
} from 'openpals-protocol'

export type DialogState =
  | null
  | { readonly kind: 'host'; readonly initialMode?: InviteMode; readonly initialName?: string }
  | { readonly kind: 'join' }
  | { readonly kind: 'invite'; readonly roomId: RoomId; readonly latestInvite?: string }
  | { readonly kind: 'bind_agent'; readonly roomId: RoomId }
  | { readonly kind: 'mount_repo'; readonly roomId: RoomId; readonly editingMount?: LocalRepoMount }

export type InspectorTab = 'tasks' | 'members' | 'execution' | null
export type AgentDetailTab = 'overview' | 'skills' | 'memory' | 'activity' | 'settings'

export interface ActiveRoomViewState {
  readonly roomId: RoomId
  readonly room?: RoomMetaView
  readonly nodes: readonly NodeView[]
  readonly actors: readonly ActorView[]
  readonly channels: readonly ChannelView[]
  readonly threads: readonly ThreadView[]
  readonly tasks: readonly TaskView[]
  readonly taskDeps: readonly TaskDepView[]
  readonly memoryDocs: readonly MemoryDocView[]
  readonly onlineNodeIds: readonly NodeId[]
  readonly agentActivities: readonly AgentActivityState[]
  readonly messagesByChannel: Readonly<Record<string, readonly MessageView[]>>
  readonly lastAppliedSeq: number
}

export interface ClientRoomUiSnapshot {
  readonly wsConnected: boolean
  readonly uiWorkspaceAvailable: boolean
  readonly localNodeId: NodeId | null
  readonly rooms: readonly LocalRoomSummary[]
  readonly bindings: readonly LocalAgentBinding[]
  readonly mounts: readonly LocalRepoMount[]
  readonly executions: readonly ExecutionRunView[]
  readonly pendingApprovals: readonly PendingApprovalView[]
  readonly selectedRunId: string | null
  readonly streamByRunId: Readonly<Record<string, readonly ExecutionStreamEvent[]>>
  readonly localWorkspaces: readonly LocalWorkspaceSummary[]
  readonly agentPresets: readonly AgentPresetOption[]
  readonly inviteStatusByRoom: Readonly<Record<string, InviteStatusView>>
  readonly latestTicketByRoom: Readonly<Record<string, InviteTicketSummary>>
  readonly channelUnreadByRoom: Readonly<Record<string, Readonly<Record<string, number>>>>
  readonly totalMentions: number
  readonly activeRoomId: RoomId | null
  readonly activeChannelId: ChannelId
  readonly activeThreadId: ThreadId | null
  readonly draftThreadRootMessageId: MessageId | null
  readonly activeAgentId: ActorId | null
  readonly activeAgentTab: AgentDetailTab
  readonly agentDetailByKey: Readonly<Record<string, AgentDetailPayload>>
  readonly channelDraftPrefill: string | null
  readonly inspectorTab: InspectorTab
  readonly lastInspectorTab: Exclude<InspectorTab, null>
  readonly activeRoom: ActiveRoomViewState | null
  readonly searchQuery: string
  readonly searchResults: readonly MessageView[] | null
  readonly searchBusy: boolean
  readonly dialog: DialogState
  readonly lastError: string | null
}

interface PendingRpc {
  readonly resolve: (data: unknown) => void
  readonly reject: (err: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

interface PendingCmd {
  readonly resolve: (res: CommandResultFrame) => void
  readonly timer: ReturnType<typeof setTimeout>
}

const DEFAULT_AGENT_PRESETS: readonly AgentPresetOption[] = Object.freeze([
  { id: 'standard', name: 'Standard', isDefault: true },
])

function emptyActiveRoom(roomId: RoomId): ActiveRoomViewState {
  return {
    roomId,
    nodes: [],
    actors: [],
    channels: [],
    threads: [],
    tasks: [],
    taskDeps: [],
    memoryDocs: [],
    onlineNodeIds: [],
    agentActivities: [],
    messagesByChannel: {},
    lastAppliedSeq: 0,
  }
}

const DEFAULT_ZH_PERSONAS = ['小林', '阿杰', '知夏', '明远', '星河', '苏铭', '子轩', '老陈'] as const
const DEFAULT_EN_PERSONAS = ['alex', 'maya', 'leo', 'sam', 'noah', 'iris', 'kai', 'zoe'] as const

/** Pick a valid, collision-free, human-like persona name for a newly added local Agent. */
export function suggestAgentHandle(params: {
  personaPool?: readonly string[]
  locale?: 'zh' | 'en'
  ownerHandle?: string
  workspacePath?: string
  existingHandles?: ReadonlySet<string>
  excludeCurrent?: string
} = {}): string {
  const rawPool = params.personaPool && params.personaPool.length > 0
    ? params.personaPool
    : params.locale === 'en'
      ? DEFAULT_EN_PERSONAS
      : DEFAULT_ZH_PERSONAS

  const taken = new Set<string>()
  if (params.existingHandles) {
    for (const h of params.existingHandles) taken.add(h.toLowerCase())
  }
  if (params.ownerHandle) {
    taken.add(params.ownerHandle.toLowerCase())
  }
  const currentNorm = params.excludeCurrent?.trim().replace(/^@+/, '').toLowerCase()

  const normalizedPool = rawPool
    .map(p => p.trim().toLowerCase())
    .filter(p => HANDLE_PATTERN.test(p))
  const list = normalizedPool.length > 0 ? normalizedPool : [...DEFAULT_ZH_PERSONAS]
  const currentIdx = currentNorm ? list.indexOf(currentNorm) : -1
  const startIdx = currentIdx >= 0 ? currentIdx + 1 : 0

  for (let offset = 0; offset < list.length; offset++) {
    const candidate = list[(startIdx + offset) % list.length]!
    if (candidate !== currentNorm && !taken.has(candidate)) {
      return candidate
    }
  }

  const base = list[startIdx % list.length]!
  for (let i = 2; i < 100; i++) {
    const candidate = `${base}-${i}`
    if (HANDLE_PATTERN.test(candidate) && candidate !== currentNorm && !taken.has(candidate)) {
      return candidate
    }
  }
  return base
}

function mergeMessagesSorted(existing: readonly MessageView[], incoming: readonly MessageView[]): MessageView[] {
  const map = new Map<number, MessageView>()
  for (const m of existing) map.set(m.seq, m)
  for (const m of incoming) map.set(m.seq, m)
  return [...map.values()].sort((a, b) => a.seq - b.seq)
}

/**
 * Framework-agnostic state model over `/openpals/ws` (L2 §4.3):
 * Exposes a stable `HostObservable<ClientRoomUiSnapshot>` consumed by DSH slot `inject` hooks.
 */
export class ClientRoomModel {
  private snapshot: ClientRoomUiSnapshot = Object.freeze({
    wsConnected: false,
    uiWorkspaceAvailable: false,
    localNodeId: null,
    rooms: [],
    bindings: [],
    mounts: [],
    executions: [],
    pendingApprovals: [],
    selectedRunId: null,
    streamByRunId: {},
    localWorkspaces: [],
    agentPresets: DEFAULT_AGENT_PRESETS,
    inviteStatusByRoom: {},
    latestTicketByRoom: {},
    channelUnreadByRoom: {},
    totalMentions: 0,
    activeRoomId: null,
    activeChannelId: DEFAULT_GENERAL_CHANNEL_ID,
    activeThreadId: null,
    draftThreadRootMessageId: null,
    activeAgentId: null,
    activeAgentTab: 'overview',
    agentDetailByKey: {},
    channelDraftPrefill: null,
    inspectorTab: 'tasks',
    lastInspectorTab: 'tasks',
    activeRoom: null,
    searchQuery: '',
    searchResults: null,
    searchBusy: false,
    dialog: null,
    lastError: null,
  })

  private stagingParts: BaselinePart[] = []
  private stagingAtSeq: number | null = null
  private readonly listeners = new Set<() => void>()
  private readonly pendingRpcs = new Map<string, PendingRpc>()
  private readonly pendingCmds = new Map<string, PendingCmd>()
  private socket: ConnectionWebSocket | undefined
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private disposed = false

  readonly observable: HostObservable<ClientRoomUiSnapshot> = {
    getSnapshot: () => this.snapshot,
    subscribe: (listener) => {
      this.listeners.add(listener)
      return () => {
        this.listeners.delete(listener)
      }
    },
  }

  constructor(
    private readonly openSocket: (path: string) => ConnectionWebSocket,
    opts?: { autoConnect?: boolean },
  ) {
    if (opts?.autoConnect ?? typeof window !== 'undefined') {
      this.connect()
    }
  }

  get current(): ClientRoomUiSnapshot {
    return this.snapshot
  }

  connect(): void {
    if (this.disposed) return
    const ws = this.openSocket('/openpals/ws')
    this.socket = ws

    ws.addEventListener('open', () => {
      this.update({ wsConnected: true })
    })

    ws.addEventListener('message', (ev) => {
      if (typeof ev.data !== 'string') return
      let raw: unknown
      try {
        raw = JSON.parse(ev.data)
      } catch {
        return
      }
      const parsed = BrowserDownstreamFrameSchema.safeParse(raw)
      if (!parsed.success) return
      this.handleDownstream(parsed.data)
    })

    ws.addEventListener('close', () => {
      this.failPendingOnDisconnect('Browser WebSocket disconnected')
      this.update({ wsConnected: false })
      if (!this.disposed) {
        if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer)
        this.reconnectTimer = setTimeout(() => this.connect(), 1_000)
      }
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer)
    this.failPendingOnDisconnect('ClientRoomModel disposed')
    this.socket?.close()
    this.listeners.clear()
  }

  // ---------------------------------------------------------------------------
  // UI Navigation & Dialog Actions
  // ---------------------------------------------------------------------------

  selectRoom(roomId: RoomId | null): void {
    if (this.snapshot.activeRoomId === roomId) return
    if (this.snapshot.selectedRunId) {
      this.sendRaw({ kind: 'execution.unsubscribe', runId: this.snapshot.selectedRunId })
    }
    this.stagingParts = []
    this.stagingAtSeq = null
    const targetSummary = roomId ? this.snapshot.rooms.find(r => r.roomId === roomId) : undefined
    const terminalMemberErr =
      targetSummary?.role === 'member' && targetSummary.connection === 'idle' && targetSummary.lastError
        ? targetSummary.lastError
        : null
    this.update({
      activeRoomId: roomId,
      activeChannelId: DEFAULT_GENERAL_CHANNEL_ID,
      activeThreadId: null,
      draftThreadRootMessageId: null,
      activeAgentId: null,
      activeAgentTab: 'overview',
      selectedRunId: null,
      activeRoom: roomId ? emptyActiveRoom(roomId) : null,
      searchQuery: '',
      searchResults: null,
      searchBusy: false,
      lastError: terminalMemberErr,
    })
    this.sendRaw({ kind: 'room.set_active', roomId })
  }

  selectChannel(channelId: ChannelId): void {
    const roomId = this.snapshot.activeRoomId
    const nextChannelUnread = roomId && this.snapshot.channelUnreadByRoom[roomId]?.[channelId]
      ? {
          ...this.snapshot.channelUnreadByRoom,
          [roomId]: {
            ...this.snapshot.channelUnreadByRoom[roomId],
            [channelId]: 0,
          },
        }
      : this.snapshot.channelUnreadByRoom
    this.update({
      activeChannelId: channelId,
      activeThreadId: null,
      draftThreadRootMessageId: null,
      activeAgentId: null,
      channelUnreadByRoom: nextChannelUnread,
    })
    this.autoMarkActiveRoomRead()
  }

  startDraftThread(rootMessageId: MessageId): void {
    const remembered = this.snapshot.inspectorTab ?? this.snapshot.lastInspectorTab
    this.update({
      activeThreadId: null,
      draftThreadRootMessageId: rootMessageId,
      inspectorTab: null,
      lastInspectorTab: remembered,
    })
  }

  selectThread(threadId: ThreadId | null): void {
    if (threadId !== null) {
      const remembered = this.snapshot.inspectorTab ?? this.snapshot.lastInspectorTab
      this.update({
        activeThreadId: threadId,
        draftThreadRootMessageId: null,
        inspectorTab: null,
        lastInspectorTab: remembered,
      })
    } else {
      this.update({ activeThreadId: null, draftThreadRootMessageId: null })
    }
    if (threadId !== null) {
      const chId = this.snapshot.activeChannelId
      const summary = this.snapshot.rooms.find(r => r.roomId === this.snapshot.activeRoomId)
      if (summary && (summary.connection === 'hosting' || summary.connection === 'connected')) {
        void this.sendRoomCommand({
          type: 'history.page',
          channelId: chId,
          threadId,
          limit: 100,
        }).then((res) => {
          if (res.kind === 'ack' && this.snapshot.activeRoom) {
            const pageMsgs = (res.data as { messages?: MessageView[] } | undefined)?.messages
            if (pageMsgs && pageMsgs.length > 0) {
              const cur = this.snapshot.activeRoom
              const merged = mergeMessagesSorted(cur.messagesByChannel[chId] ?? [], pageMsgs)
              this.update({
                activeRoom: {
                  ...cur,
                  messagesByChannel: { ...cur.messagesByChannel, [chId]: merged },
                },
              })
            }
          }
        }).catch(() => {})
      }
    }
  }

  openInspectorTab(tab: 'tasks' | 'members' | 'execution'): void {
    if (
      this.snapshot.inspectorTab === tab &&
      this.snapshot.activeThreadId === null &&
      this.snapshot.draftThreadRootMessageId === null
    ) {
      return
    }
    this.update({
      inspectorTab: tab,
      lastInspectorTab: tab,
      activeThreadId: null,
      draftThreadRootMessageId: null,
    })
  }

  setInspectorTab(tab: InspectorTab): void {
    const next = tab === null ? null : (this.snapshot.inspectorTab === tab ? null : tab)
    if (next !== null) {
      this.update({
        inspectorTab: next,
        lastInspectorTab: next,
        activeThreadId: null,
        draftThreadRootMessageId: null,
      })
    } else {
      this.update({ inspectorTab: null })
    }
  }

  openDialog(dialog: DialogState): void {
    this.update({ dialog, lastError: null })
    if (dialog?.kind === 'bind_agent' || dialog?.kind === 'mount_repo') {
      void this.refreshLocalWorkspaces().catch(() => {})
    }
    if (dialog?.kind === 'invite') {
      void this.fetchInviteStatus(dialog.roomId).catch(() => {})
    }
  }

  closeDialog(): void {
    this.update({ dialog: null })
  }

  clearError(): void {
    this.update({ lastError: null })
  }

  setUiWorkspaceAvailable(available: boolean): void {
    if (this.snapshot.uiWorkspaceAvailable === available) return
    this.update({ uiWorkspaceAvailable: available })
  }

  // ---------------------------------------------------------------------------
  // Registry & Room RPC Actions
  // ---------------------------------------------------------------------------

  async hostRoom(input: { name: string; mode: InviteMode; relayUrl?: string }): Promise<{ roomId: RoomId; invite: string }> {
    const res = await this.callRegistry<{ roomId: RoomId; invite: string }>(
      {
        kind: 'registry.host_open',
        name: input.name,
        mode: input.mode,
        ...(input.relayUrl ? { relayUrl: input.relayUrl } : {}),
      },
      input.mode === 'tunnel' ? 90_000 : 12_000,
    )
    this.selectRoom(res.roomId)
    this.openDialog({ kind: 'invite', roomId: res.roomId, latestInvite: res.invite })
    return res
  }

  /**
   * 1-click local dual-agent sandbox (onboarding-and-invite-sharing.md v1.0):
   * Hosts a local-only `direct` room without popping the invite modal, idempotently
   * binds two discussion-only local agents (`@fe-dev`, `@reviewer`), prefills a
   * ready-to-send prompt (zero unsolicited token spend), and opens the Members tab.
   */
  async launchSoloSandboxRoom(locale: 'zh' | 'en'): Promise<{ roomId: RoomId }> {
    const preset = getSoloSandboxPreset(locale)
    this.update({ lastError: null })
    try {
      const res = await this.callRegistry<{ roomId: RoomId; invite: string }>(
        {
          kind: 'registry.host_open',
          name: preset.roomName,
          mode: 'direct',
        },
        12_000,
      )
      this.selectRoom(res.roomId)
      this.closeDialog()

      const existingHandles = new Set(
        this.snapshot.bindings
          .filter(b => b.roomId === res.roomId)
          .map(b => b.handle.toLowerCase()),
      )

      for (const agent of preset.agents) {
        if (existingHandles.has(agent.handle.toLowerCase())) continue
        try {
          await this.callRegistry<{ binding: LocalAgentBinding }>({
            kind: 'registry.bind_local_agent',
            roomId: res.roomId,
            handle: agent.handle,
            displayName: agent.displayName,
            roleSummary: agent.roleSummary,
          })
          existingHandles.add(agent.handle.toLowerCase())
        } catch {
          // Idempotent re-entry: ignore already-bound handle conflicts in an existing sandbox room
          // and clear the transient error banner written by callRegistry.
          this.clearError()
        }
      }

      this.prefillMentionInChannel(preset.starterPrompt)
      this.openInspectorTab('members')
      return { roomId: res.roomId }
    } catch (err) {
      this.update({ lastError: err instanceof Error ? err.message : String(err) })
      throw err
    }
  }

  async resumeHostingRoom(summary: LocalRoomSummary): Promise<void> {
    const res = await this.callRegistry<{ roomId: RoomId; invite: string }>(
      {
        kind: 'registry.host_open',
        name: summary.roomName,
        mode: summary.mode,
      },
      summary.mode === 'tunnel' ? 90_000 : 12_000,
    )
    this.stagingParts = []
    this.stagingAtSeq = null
    this.update({
      activeRoomId: res.roomId,
      lastError: null,
    })
    this.sendRaw({ kind: 'room.set_active', roomId: res.roomId })
    if (summary.mode === 'tunnel') {
      this.openDialog({ kind: 'invite', roomId: res.roomId, latestInvite: res.invite })
    }
  }

  async joinRoom(input: { inviteUri: string; displayName?: string }): Promise<{ roomId: RoomId }> {
    const res = await this.callRegistry<{ roomId: RoomId }>({
      kind: 'registry.member_join',
      inviteUri: input.inviteUri,
      ...(input.displayName ? { displayName: input.displayName } : {}),
    })
    if (this.snapshot.activeRoomId === res.roomId) {
      this.stagingParts = []
      this.stagingAtSeq = null
      const summary = this.snapshot.rooms.find(r => r.roomId === res.roomId)
      const terminalErr =
        summary?.role === 'member' && summary.connection === 'idle' && summary.lastError
          ? summary.lastError
          : null
      this.update({ lastError: terminalErr })
      this.sendRaw({ kind: 'room.set_active', roomId: res.roomId })
    } else {
      this.selectRoom(res.roomId)
    }
    this.closeDialog()
    return res
  }

  async leaveOrStopRoom(roomId: RoomId): Promise<void> {
    await this.callRegistry({
      kind: 'registry.room_leave_or_stop',
      roomId,
    })
    if (this.snapshot.activeRoomId === roomId) {
      const fallback = this.snapshot.rooms.find(r => r.roomId !== roomId)?.roomId ?? null
      this.selectRoom(fallback)
    }
  }

  async createInvite(roomId: RoomId, opts?: { maxUses?: number; ttlHours?: number }): Promise<string> {
    const res = await this.callRegistry<{
      invite: string
      ticket?: InviteTicketSummary
      status?: InviteStatusView
    }>({
      kind: 'registry.invite_create',
      roomId,
      ...(opts?.maxUses === undefined ? {} : { maxUses: opts.maxUses }),
      ...(opts?.ttlHours === undefined ? {} : { ttlHours: opts.ttlHours }),
    })
    this.update({
      ...(res.ticket
        ? { latestTicketByRoom: { ...this.snapshot.latestTicketByRoom, [roomId]: res.ticket } }
        : {}),
      ...(res.status
        ? { inviteStatusByRoom: { ...this.snapshot.inviteStatusByRoom, [roomId]: res.status } }
        : {}),
      ...(this.snapshot.dialog?.kind === 'invite' && this.snapshot.dialog.roomId === roomId
        ? { dialog: { kind: 'invite', roomId, latestInvite: res.invite } }
        : {}),
    })
    return res.invite
  }

  async fetchInviteStatus(roomId: RoomId): Promise<InviteStatusView> {
    const res = await this.callRegistry<{ status: InviteStatusView }>({
      kind: 'registry.invite_status',
      roomId,
    })
    this.update({
      inviteStatusByRoom: {
        ...this.snapshot.inviteStatusByRoom,
        [roomId]: res.status,
      },
    })
    return res.status
  }

  async revokeInvites(roomId: RoomId, rotatePsk: boolean): Promise<void> {
    await this.callRegistry({
      kind: 'registry.invite_revoke',
      roomId,
      rotatePsk,
    })
    const nextLatest = { ...this.snapshot.latestTicketByRoom }
    delete nextLatest[roomId]
    this.update({
      latestTicketByRoom: nextLatest,
      ...(this.snapshot.dialog?.kind === 'invite' && this.snapshot.dialog.roomId === roomId
        ? { dialog: { kind: 'invite', roomId } }
        : {}),
    })
    void this.fetchInviteStatus(roomId).catch(() => {})
  }

  async kickNode(roomId: RoomId, nodeId: NodeId): Promise<void> {
    await this.callRegistry({
      kind: 'registry.node_kick',
      roomId,
      nodeId,
    })
  }

  async bindAgent(input: {
    roomId: RoomId
    handle: Handle
    displayName: string
    roleSummary: string
    workspacePath?: string
    allowedRepoKeys?: RepoKey[]
    agentPreset?: string
    dailyTokenLimit?: number
  }): Promise<LocalAgentBinding> {
    const res = await this.callRegistry<{ binding: LocalAgentBinding }>({
      kind: 'registry.bind_local_agent',
      roomId: input.roomId,
      handle: input.handle,
      displayName: input.displayName,
      roleSummary: input.roleSummary,
      ...(input.workspacePath?.trim() ? { workspacePath: input.workspacePath.trim() } : {}),
      ...(input.allowedRepoKeys?.length ? { allowedRepoKeys: input.allowedRepoKeys } : {}),
      ...(input.agentPreset ? { agentPreset: input.agentPreset } : {}),
      ...(input.dailyTokenLimit !== undefined ? { dailyTokenLimit: input.dailyTokenLimit } : {}),
    })
    this.closeDialog()
    return res.binding
  }

  async unbindAgent(roomId: RoomId, actorId: ActorId): Promise<void> {
    await this.callRegistry({
      kind: 'registry.unbind_local_agent',
      roomId,
      actorId,
    })
  }

  async ensureAgentSession(roomId: RoomId, actorId: ActorId): Promise<string> {
    const res = await this.callRegistry<{ sessionId: string }>({
      kind: 'registry.ensure_agent_session',
      roomId,
      actorId,
    })
    return res.sessionId
  }

  async refreshLocalWorkspaces(): Promise<readonly LocalWorkspaceSummary[]> {
    const res = await this.callRegistry<{ workspaces: LocalWorkspaceSummary[] }>({
      kind: 'registry.list_workspaces',
    })
    this.update({ localWorkspaces: res.workspaces })
    return res.workspaces
  }

  // ---------------------------------------------------------------------------
  // Active Room Human Commands
  // ---------------------------------------------------------------------------

  findLocalHumanActor(): ActorView | undefined {
    const room = this.snapshot.activeRoom
    if (!room) return undefined
    if (this.snapshot.localNodeId) {
      const exact = room.actors.find(a => a.nodeId === this.snapshot.localNodeId && a.kind === 'human')
      if (exact) return exact
    }
    const summary = this.snapshot.rooms.find(r => r.roomId === this.snapshot.activeRoomId)
    if (!summary) return undefined
    if (summary.role === 'captain' && room.room) {
      return room.actors.find(a => a.nodeId === room.room!.captainNodeId && a.kind === 'human')
    }
    const boundForRoom = this.snapshot.bindings.find(b => b.roomId === room.roomId)
    if (boundForRoom) {
      const boundActor = room.actors.find(a => a.actorId === boundForRoom.actorId)
      if (boundActor?.ownerHumanActorId) {
        return room.actors.find(a => a.actorId === boundActor.ownerHumanActorId)
      }
    }
    return room.actors.find(a => a.kind === 'human' && a.nodeId !== room.room?.captainNodeId)
  }

  async sendRoomCommand(action: CommandAction, explicitActorId?: ActorId): Promise<CommandResultFrame> {
    const roomId = this.snapshot.activeRoomId
    if (!roomId) {
      throw new Error('No active room selected')
    }
    const actorId = explicitActorId ?? this.findLocalHumanActor()?.actorId
    if (!actorId) {
      throw new Error('Local human actor is not ready yet')
    }
    const reqId = `ui_${mintUuidV7Hex()}`
    return await new Promise<CommandResultFrame>((resolve, reject) => {
      if (this.socket?.readyState !== 1) {
        reject(new Error('Host WebSocket is not connected'))
        return
      }
      const timer = setTimeout(() => {
        this.pendingCmds.delete(reqId)
        reject(new Error('Room command timed out'))
      }, 12_000)
      this.pendingCmds.set(reqId, { resolve, timer })
      this.sendRaw({
        kind: 'room.cmd',
        roomId,
        frame: {
          kind: 'cmd',
          reqId,
          actorId,
          action,
        },
      })
    })
  }

  async createChannel(name: string, topic?: string): Promise<void> {
    const res = await this.sendRoomCommand({
      type: 'channel.create',
      name: name.trim().replace(/^#+/, '').toLowerCase() as Handle,
      ...(topic ? { topic } : {}),
    })
    if (res.kind === 'err') {
      this.update({ lastError: `${res.code}: ${res.message}` })
      throw new Error(res.message)
    }
    const ch = (res.data as { channel?: ChannelView } | undefined)?.channel
    if (ch) {
      this.selectChannel(ch.channelId)
    }
  }

  async sendMessage(params: {
    bodyMd: string
    channelId?: ChannelId
    threadId?: ThreadId
    replyToMessageId?: MessageId
    blocks?: MessageBlock[]
    suppressImplicitWake?: boolean
  }): Promise<void> {
    const text = params.bodyMd.trim()
    if (!text) return
    const channelId = params.channelId ?? this.snapshot.activeChannelId
    const res = await this.sendRoomCommand({
      type: 'message.send',
      channelId,
      ...(params.threadId ? { threadId: params.threadId } : {}),
      ...(params.replyToMessageId ? { replyToMessageId: params.replyToMessageId } : {}),
      bodyMd: text,
      ...(params.blocks && params.blocks.length > 0 ? { blocks: params.blocks } : {}),
      ...(params.suppressImplicitWake ? { suppressImplicitWake: true } : {}),
    })
    if (res.kind === 'err') {
      this.update({ lastError: `${res.code}: ${res.message}` })
      throw new Error(res.message)
    }
    const data = res.data as { threadId?: ThreadId; seq?: number } | undefined
    if (params.replyToMessageId && data?.threadId) {
      this.selectThread(data.threadId)
    }
    if (data?.seq !== undefined && this.snapshot.activeRoomId) {
      this.sendRaw({ kind: 'room.mark_read', roomId: this.snapshot.activeRoomId, upToSeq: data.seq })
    }
  }

  async searchMessages(query: string, channelId?: ChannelId): Promise<readonly MessageView[]> {
    const clean = query.trim()
    if (!clean) {
      this.clearSearch()
      return []
    }
    this.update({ searchQuery: clean, searchBusy: true })
    try {
      const res = await this.sendRoomCommand({
        type: 'search.messages',
        query: clean,
        ...(channelId ? { channelId } : {}),
        limit: 30,
      })
      if (res.kind === 'err') {
        this.update({ searchBusy: false, lastError: `${res.code}: ${res.message}` })
        return []
      }
      const hits = (res.data as { messages?: MessageView[] } | undefined)?.messages ?? []
      this.update({ searchResults: hits, searchBusy: false })
      return hits
    } catch (err) {
      this.update({ searchBusy: false })
      throw err
    }
  }

  clearSearch(): void {
    this.update({ searchQuery: '', searchResults: null, searchBusy: false })
  }

  async setThreadStatus(threadId: ThreadId, status: ThreadStatus): Promise<void> {
    const res = await this.sendRoomCommand({
      type: 'thread.set_status',
      threadId,
      status,
    })
    if (res.kind === 'err') {
      this.update({ lastError: `${res.code}: ${res.message}` })
      throw new Error(res.message)
    }
  }

  async createTask(input: {
    subject: string
    description: string
    assigneeActorId?: ActorId
    reviewerActorId?: ActorId
    blockedBy?: TaskId[]
    writeScopes?: string[]
    sourceThreadId?: ThreadId
  }): Promise<TaskView> {
    const res = await this.sendRoomCommand({
      type: 'task.create',
      subject: input.subject.trim(),
      description: input.description,
      ...(input.assigneeActorId ? { assigneeActorId: input.assigneeActorId } : {}),
      ...(input.reviewerActorId ? { reviewerActorId: input.reviewerActorId } : {}),
      ...(input.blockedBy && input.blockedBy.length > 0 ? { blockedBy: input.blockedBy } : {}),
      ...(input.writeScopes && input.writeScopes.length > 0 ? { writeScopes: input.writeScopes } : {}),
      ...(input.sourceThreadId ? { sourceThreadId: input.sourceThreadId } : {}),
    })
    if (res.kind === 'err') {
      this.update({ lastError: `${res.code}: ${res.message}` })
      throw new Error(res.message)
    }
    return (res.data as { task: TaskView }).task
  }

  async transitionTask(taskId: TaskId, expectedRevision: number, transition: TaskTransition): Promise<void> {
    const res = await this.sendRoomCommand({
      type: 'task.transition',
      taskId,
      expectedRevision,
      transition,
    })
    if (res.kind === 'err') {
      this.update({ lastError: `${res.code}: ${res.message}` })
      throw new Error(res.message)
    }
  }

  selectExecutionRun(runId: string | null, openInspector = true): void {
    const prev = this.snapshot.selectedRunId
    if (prev && prev !== runId) {
      this.sendRaw({ kind: 'execution.unsubscribe', runId: prev })
    }
    this.update({
      selectedRunId: runId,
      ...(openInspector && runId
        ? {
            inspectorTab: 'execution' as const,
            lastInspectorTab: 'execution' as const,
            activeThreadId: null,
            draftThreadRootMessageId: null,
          }
        : {}),
    })
    if (runId && runId !== prev) {
      this.sendRaw({ kind: 'execution.subscribe', runId })
    }
  }

  async decideApproval(approvalId: string, decision: ApprovalDecision, reason?: string): Promise<void> {
    await this.callRegistry({
      kind: 'approval.decide',
      approvalId,
      decision,
      ...(reason ? { reason } : {}),
    })
  }

  async stopExecutionTurn(runId: string): Promise<boolean> {
    const data = await this.callRegistry<{ stopped?: boolean }>({
      kind: 'execution.stop_turn',
      runId,
    })
    return Boolean(data?.stopped)
  }

  async resetExecutionSession(runId: string): Promise<ExecutionRunView | undefined> {
    const data = await this.callRegistry<{ run?: ExecutionRunView }>({
      kind: 'execution.reset_session',
      runId,
    })
    const nextStream = { ...this.snapshot.streamByRunId }
    delete nextStream[runId]
    this.update({ streamByRunId: nextStream })
    return data?.run
  }

  async cleanupExecutionWorktree(
    runId: string,
    force = false,
  ): Promise<{ cleaned: boolean; dirty: boolean; reason?: string }> {
    const data = await this.callRegistry<{ cleaned?: boolean; dirty?: boolean; reason?: string }>({
      kind: 'execution.cleanup_worktree',
      runId,
      force,
    })
    return {
      cleaned: Boolean(data?.cleaned),
      dirty: Boolean(data?.dirty),
      ...(data?.reason ? { reason: data.reason } : {}),
    }
  }

  async getExecutionDiff(runId: string): Promise<ExecutionDiffSummary> {
    return await this.callRegistry<ExecutionDiffSummary>({
      kind: 'execution.get_diff',
      runId,
    })
  }

  async upsertRepoMount(input: {
    roomId: RoomId
    repoKey?: RepoKey
    localPath: string
    isolationMode?: RepoIsolationMode
    setupCommand?: string
    copyFiles?: string[]
    allowLobbyWrite?: boolean
  }): Promise<LocalRepoMount> {
    const data = await this.callRegistry<{ mount: LocalRepoMount }>({
      kind: 'mount.upsert',
      roomId: input.roomId,
      repoKey: input.repoKey ?? 'default',
      localPath: input.localPath,
      ...(input.isolationMode ? { isolationMode: input.isolationMode } : {}),
      ...(input.setupCommand ? { setupCommand: input.setupCommand } : {}),
      ...(input.copyFiles ? { copyFiles: input.copyFiles } : {}),
      ...(input.allowLobbyWrite !== undefined ? { allowLobbyWrite: input.allowLobbyWrite } : {}),
    })
    return data.mount
  }

  async removeRepoMount(roomId: RoomId, repoKey: RepoKey): Promise<boolean> {
    const data = await this.callRegistry<{ removed?: boolean }>({
      kind: 'mount.remove',
      roomId,
      repoKey,
    })
    return Boolean(data?.removed)
  }

  // ---------------------------------------------------------------------------
  // Agent Detail Page (agent-detail-page.md v1.1)
  // ---------------------------------------------------------------------------

  openAgentDetail(actorId: ActorId, tab: AgentDetailTab = 'overview'): void {
    const roomId = this.snapshot.activeRoomId
    this.update({
      activeAgentId: actorId,
      activeAgentTab: tab,
    })
    if (roomId && this.snapshot.bindings.some(b => b.roomId === roomId && b.actorId === actorId)) {
      void this.loadAgentDetail(roomId, actorId).catch(() => {
        // Ignore transient offline/unbound errors; UI displays binding summary
      })
    }
  }

  closeAgentDetail(): void {
    this.update({ activeAgentId: null })
  }

  selectAgentDetailTab(tab: AgentDetailTab): void {
    this.update({ activeAgentTab: tab })
  }

  prefillMentionInChannel(text: string): void {
    this.update({
      activeAgentId: null,
      channelDraftPrefill: text,
    })
  }

  clearChannelDraftPrefill(): void {
    if (this.snapshot.channelDraftPrefill !== null) {
      this.update({ channelDraftPrefill: null })
    }
  }

  async loadAgentDetail(roomId: RoomId, actorId: ActorId): Promise<AgentDetailPayload> {
    const data = await this.callRegistry<{ detail: AgentDetailPayload }>({
      kind: 'agent.get_detail',
      roomId,
      actorId,
    })
    const key = `${roomId}::${actorId}`
    this.update({
      agentDetailByKey: {
        ...this.snapshot.agentDetailByKey,
        [key]: data.detail,
      },
    })
    return data.detail
  }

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
    const data = await this.callRegistry<{ detail: AgentDetailPayload }>({
      kind: 'agent.update_config',
      roomId,
      actorId,
      patch,
    })
    const key = `${roomId}::${actorId}`
    this.update({
      agentDetailByKey: {
        ...this.snapshot.agentDetailByKey,
        [key]: data.detail,
      },
    })
    return data.detail
  }

  async writeAgentMemory(roomId: RoomId, actorId: ActorId, contentMd: string): Promise<{ memoryContent: string; memoryBytes: number }> {
    const data = await this.callRegistry<{ memoryContent: string; memoryBytes: number }>({
      kind: 'agent.memory_write',
      roomId,
      actorId,
      contentMd,
    })
    const key = `${roomId}::${actorId}`
    const prev = this.snapshot.agentDetailByKey[key]
    if (prev) {
      this.update({
        agentDetailByKey: {
          ...this.snapshot.agentDetailByKey,
          [key]: {
            ...prev,
            memoryContent: data.memoryContent,
            memoryBytes: data.memoryBytes,
          },
        },
      })
    }
    return data
  }

  async setAgentEnabled(actorId: ActorId, enabled: boolean): Promise<void> {
    const res = await this.sendRoomCommand({
      type: 'actor.set_enabled',
      targetActorId: actorId,
      enabled,
    })
    if (res.kind === 'err') {
      throw new Error(res.message)
    }
  }

  // ---------------------------------------------------------------------------
  // Downstream Frame Folding
  // ---------------------------------------------------------------------------

  private handleDownstream(frame: ReturnType<typeof BrowserDownstreamFrameSchema.parse>): void {
    switch (frame.kind) {
      case 'registry.snapshot': {
        const totalMentions = frame.rooms.reduce((s, r) => s + r.mentionCount, 0)
        const currentActiveStillExists = frame.rooms.some(r => r.roomId === this.snapshot.activeRoomId)
        const nextActiveId = currentActiveStillExists
          ? this.snapshot.activeRoomId
          : (frame.rooms[0]?.roomId ?? null)
        const switched = nextActiveId !== this.snapshot.activeRoomId
        this.update({
          ...(frame.localNodeId ? { localNodeId: frame.localNodeId } : {}),
          rooms: frame.rooms,
          bindings: frame.bindings,
          ...(frame.mounts ? { mounts: frame.mounts } : {}),
          ...(frame.executions ? { executions: frame.executions } : {}),
          ...(frame.approvals ? { pendingApprovals: frame.approvals } : {}),
          ...(frame.localWorkspaces ? { localWorkspaces: frame.localWorkspaces } : {}),
          ...(frame.agentPresets && frame.agentPresets.length > 0 ? { agentPresets: frame.agentPresets } : {}),
          totalMentions,
          activeRoomId: nextActiveId,
          ...(switched ? { activeRoom: nextActiveId ? emptyActiveRoom(nextActiveId) : null, activeThreadId: null } : {}),
        })
        if (switched || nextActiveId !== null) {
          this.sendRaw({ kind: 'room.set_active', roomId: nextActiveId })
        }
        return
      }

      case 'mounts.updated': {
        this.update({ mounts: frame.mounts })
        return
      }

      case 'executions.updated': {
        this.update({ executions: frame.executions })
        return
      }

      case 'approval.requested': {
        const exists = this.snapshot.pendingApprovals.some(a => a.approvalId === frame.approval.approvalId)
        if (!exists) {
          this.update({
            pendingApprovals: [...this.snapshot.pendingApprovals, frame.approval],
          })
        }
        return
      }

      case 'approval.resolved': {
        const next = this.snapshot.pendingApprovals.filter(a => a.approvalId !== frame.approvalId)
        if (next.length !== this.snapshot.pendingApprovals.length) {
          this.update({ pendingApprovals: next })
        }
        return
      }

      case 'execution.stream': {
        const prevList = this.snapshot.streamByRunId[frame.runId] ?? []
        const nextList = [...prevList, frame.event].slice(-120)
        this.update({
          streamByRunId: {
            ...this.snapshot.streamByRunId,
            [frame.runId]: nextList,
          },
        })
        return
      }

      case 'registry.updated': {
        const idx = this.snapshot.rooms.findIndex(r => r.roomId === frame.room.roomId)
        const prevRoom = idx === -1 ? undefined : this.snapshot.rooms[idx]
        const nextRooms = idx === -1
          ? [...this.snapshot.rooms, frame.room]
          : this.snapshot.rooms.map((r, i) => (i === idx ? frame.room : r))
        const totalMentions = nextRooms.reduce((s, r) => s + r.mentionCount, 0)
        // Surface terminal handshake/admission failure on member rooms (`connection === 'idle'` + `lastError`)
        const nextLastError =
          frame.room.role === 'member'
          && frame.room.connection === 'idle'
          && frame.room.lastError
          && frame.room.lastError !== prevRoom?.lastError
            ? frame.room.lastError
            : frame.room.roomId === this.snapshot.activeRoomId && frame.room.connection === 'connected'
              ? null
              : this.snapshot.lastError
        // Clear stale online presence / agent activities if the active room went offline or stopped!
        const isActiveOffline =
          frame.room.roomId === this.snapshot.activeRoomId
          && frame.room.connection !== 'hosting'
          && frame.room.connection !== 'connected'
          && this.snapshot.activeRoom !== null
          && (this.snapshot.activeRoom.onlineNodeIds.length > 0 || this.snapshot.activeRoom.agentActivities.length > 0)
        this.update({
          rooms: nextRooms,
          totalMentions,
          lastError: nextLastError,
          ...(isActiveOffline && this.snapshot.activeRoom
            ? {
                activeRoom: {
                  ...this.snapshot.activeRoom,
                  onlineNodeIds: [],
                  agentActivities: [],
                },
              }
            : {}),
        })
        if (this.snapshot.activeRoomId === null && nextRooms.length === 1) {
          this.selectRoom(frame.room.roomId)
        }
        return
      }

      case 'bindings.updated': {
        this.update({ bindings: frame.bindings })
        return
      }

      case 'registry.result': {
        const pending = this.pendingRpcs.get(frame.reqId)
        if (!pending) return
        clearTimeout(pending.timer)
        this.pendingRpcs.delete(frame.reqId)
        if (frame.ok) {
          pending.resolve(frame.data)
        } else {
          this.update({ lastError: frame.error })
          pending.reject(new Error(frame.error))
        }
        return
      }

      case 'room.cmd_result': {
        const pending = this.pendingCmds.get(frame.result.reqId)
        if (!pending) return
        clearTimeout(pending.timer)
        this.pendingCmds.delete(frame.result.reqId)
        pending.resolve(frame.result)
        return
      }

      case 'room.sync': {
        if (frame.roomId !== this.snapshot.activeRoomId) return
        this.applySyncFrame(frame.roomId, frame.payload)
        return
      }

      case 'room.push': {
        if (frame.roomId !== this.snapshot.activeRoomId) return
        this.applyPushFrame(frame.roomId, frame.payload)
        return
      }
    }
  }

  private applySyncFrame(roomId: RoomId, payload: SyncFrame): void {
    switch (payload.kind) {
      case 'sync.hello':
        return
      case 'sync.baseline_chunk':
        if (payload.index === 0) {
          this.stagingParts = [payload.part]
          this.stagingAtSeq = payload.atSeq
          return
        }
        if (this.stagingAtSeq !== payload.atSeq || this.stagingParts.length !== payload.index) {
          // Ignore orphan mid-stream chunk if browser subscribed after chunk 0
          this.stagingParts = []
          this.stagingAtSeq = null
          return
        }
        this.stagingParts.push(payload.part)
        return
      case 'sync.baseline_end': {
        if (this.stagingAtSeq !== payload.atSeq || this.stagingParts.length !== payload.totalChunks) {
          this.stagingParts = []
          this.stagingAtSeq = null
          return
        }
        this.stagingAtSeq = null
        let next = emptyActiveRoom(roomId)
        const messagesByChannel: Record<string, MessageView[]> = {}
        const nodes: NodeView[] = []
        const actors: ActorView[] = []
        const channels: ChannelView[] = []
        const threads: ThreadView[] = []
        const tasks: TaskView[] = []
        const taskDeps: TaskDepView[] = []
        const memoryDocs: MemoryDocView[] = []
        let roomMeta: RoomMetaView | undefined

        for (const part of this.stagingParts.splice(0)) {
          if (part.type === 'room') {
            roomMeta = part.room
            nodes.push(...part.nodes)
            actors.push(...part.actors)
          } else if (part.type === 'channels') {
            channels.push(...part.channels)
            threads.push(...part.threads)
          } else if (part.type === 'messages') {
            messagesByChannel[part.channelId] = mergeMessagesSorted(
              messagesByChannel[part.channelId] ?? [],
              part.messages,
            )
          } else if (part.type === 'tasks') {
            tasks.push(...part.tasks.filter(t => t.status !== 'deleted'))
            taskDeps.push(...part.deps)
          } else if (part.type === 'memory') {
            memoryDocs.push(...part.docs)
          }
        }

        next = {
          roomId,
          ...(roomMeta ? { room: roomMeta } : {}),
          nodes,
          actors,
          channels,
          threads,
          tasks,
          taskDeps,
          memoryDocs,
          onlineNodeIds: [],
          agentActivities: [],
          messagesByChannel,
          lastAppliedSeq: payload.atSeq,
        }
        const validChannel = channels.some(c => c.channelId === this.snapshot.activeChannelId)
          ? this.snapshot.activeChannelId
          : (channels[0]?.channelId ?? DEFAULT_GENERAL_CHANNEL_ID)
        this.update({ activeRoom: next, activeChannelId: validChannel })
        this.autoMarkActiveRoomRead()
        return
      }
      case 'sync.catchup_done':
        if (this.snapshot.activeRoom) {
          // Reset ephemeral slices before Hub's fresh post-catchup `presence` + `agent.activity` frames arrive!
          this.update({
            activeRoom: {
              ...this.snapshot.activeRoom,
              onlineNodeIds: [],
              agentActivities: [],
              lastAppliedSeq: Math.max(this.snapshot.activeRoom.lastAppliedSeq, payload.headSeq),
            },
          })
          this.autoMarkActiveRoomRead()
        }
        return
    }
  }

  private applyPushFrame(roomId: RoomId, payload: PushFrame): void {
    const cur = this.snapshot.activeRoom ?? emptyActiveRoom(roomId)
    if (payload.kind === 'wake') return

    if (payload.kind === 'ephemeral') {
      const st = payload.state
      if (st.type === 'presence') {
        this.update({ activeRoom: { ...cur, onlineNodeIds: st.onlineNodeIds } })
      } else if (st.type === 'agent.activity') {
        const filtered = cur.agentActivities.filter(a => a.actorId !== st.actorId)
        const nextActs = st.phase === 'idle' ? filtered : [...filtered, st]
        this.update({ activeRoom: { ...cur, agentActivities: nextActs } })
      }
      return
    }

    // `payload.kind === 'evt'`
    const next = this.foldEvent(cur, payload.seq, payload.event)
    let nextChannelUnread = this.snapshot.channelUnreadByRoom
    if (payload.event.type === 'message.posted') {
      const msg = payload.event.message
      const localHumanId = this.findLocalHumanActor()?.actorId
      if (msg.channelId !== this.snapshot.activeChannelId && msg.senderActorId !== localHumanId) {
        const roomUnread = nextChannelUnread[roomId] ?? {}
        nextChannelUnread = {
          ...nextChannelUnread,
          [roomId]: {
            ...roomUnread,
            [msg.channelId]: (roomUnread[msg.channelId] ?? 0) + 1,
          },
        }
      }
    }
    this.update({ activeRoom: next, channelUnreadByRoom: nextChannelUnread })
    this.autoMarkActiveRoomRead()
  }

  private foldEvent(cur: ActiveRoomViewState, seq: number, ev: DomainEvent): ActiveRoomViewState {
    switch (ev.type) {
      case 'room.updated':
        return { ...cur, room: ev.room, lastAppliedSeq: seq }
      case 'node.upserted': {
        const nodes = cur.nodes.some(n => n.nodeId === ev.node.nodeId)
          ? cur.nodes.map(n => (n.nodeId === ev.node.nodeId ? ev.node : n))
          : [...cur.nodes, ev.node]
        return { ...cur, nodes, lastAppliedSeq: seq }
      }
      case 'actor.upserted': {
        const actors = cur.actors.some(a => a.actorId === ev.actor.actorId)
          ? cur.actors.map(a => (a.actorId === ev.actor.actorId ? ev.actor : a))
          : [...cur.actors, ev.actor]
        return { ...cur, actors, lastAppliedSeq: seq }
      }
      case 'channel.upserted': {
        const channels = cur.channels.some(c => c.channelId === ev.channel.channelId)
          ? cur.channels.map(c => (c.channelId === ev.channel.channelId ? ev.channel : c))
          : [...cur.channels, ev.channel]
        return { ...cur, channels, lastAppliedSeq: seq }
      }
      case 'thread.upserted': {
        const threads = cur.threads.some(t => t.threadId === ev.thread.threadId)
          ? cur.threads.map(t => (t.threadId === ev.thread.threadId ? ev.thread : t))
          : [...cur.threads, ev.thread]
        return { ...cur, threads, lastAppliedSeq: seq }
      }
      case 'message.posted': {
        const chId = ev.message.channelId
        const prevMsgs = cur.messagesByChannel[chId] ?? []
        const nextMsgs = mergeMessagesSorted(prevMsgs, [ev.message])
        let threads = cur.threads
        if (ev.thread) {
          threads = threads.some(t => t.threadId === ev.thread!.threadId)
            ? threads.map(t => (t.threadId === ev.thread!.threadId ? ev.thread! : t))
            : [...threads, ev.thread]
        }
        return {
          ...cur,
          threads,
          messagesByChannel: {
            ...cur.messagesByChannel,
            [chId]: nextMsgs,
          },
          lastAppliedSeq: seq,
        }
      }
      case 'task.upserted': {
        const tasks = ev.task.status === 'deleted'
          ? cur.tasks.filter(t => t.taskId !== ev.task.taskId)
          : cur.tasks.some(t => t.taskId === ev.task.taskId)
            ? cur.tasks.map(t => (t.taskId === ev.task.taskId ? ev.task : t))
            : [...cur.tasks, ev.task]
        const otherDeps = cur.taskDeps.filter(d => d.taskId !== ev.task.taskId)
        const taskDeps = ev.task.status === 'deleted' ? otherDeps : [...otherDeps, ...ev.deps]
        return { ...cur, tasks, taskDeps, lastAppliedSeq: seq }
      }
      case 'memory.upserted': {
        const memoryDocs = cur.memoryDocs.some(d => d.docSlug === ev.doc.docSlug)
          ? cur.memoryDocs.map(d => (d.docSlug === ev.doc.docSlug ? ev.doc : d))
          : [...cur.memoryDocs, ev.doc]
        return { ...cur, memoryDocs, lastAppliedSeq: seq }
      }
    }
  }

  private autoMarkActiveRoomRead(): void {
    const active = this.snapshot.activeRoom
    if (active && active.lastAppliedSeq > 0) {
      this.sendRaw({
        kind: 'room.mark_read',
        roomId: active.roomId,
        upToSeq: active.lastAppliedSeq,
      })
    }
  }

  private async callRegistry<T = unknown>(
    payload: { readonly kind: BrowserUpstreamFrame['kind']; readonly [key: string]: unknown },
    timeoutMs = 12_000,
  ): Promise<T> {
    const reqId = `reg_${mintUuidV7Hex()}`
    return await new Promise<T>((resolve, reject) => {
      if (this.socket?.readyState !== 1) {
        const err = new Error('Host WebSocket is not connected')
        this.update({ lastError: err.message })
        reject(err)
        return
      }
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(reqId)
        const err = new Error(`Registry request ${payload.kind} timed out`)
        this.update({ lastError: err.message })
        reject(err)
      }, timeoutMs)
      this.pendingRpcs.set(reqId, {
        resolve: d => resolve(d as T),
        reject,
        timer,
      })
      this.sendRaw({ ...payload, reqId } as unknown as BrowserUpstreamFrame)
    })
  }

  private failPendingOnDisconnect(reason: string): void {
    for (const [, p] of this.pendingRpcs) {
      clearTimeout(p.timer)
      p.reject(new Error(reason))
    }
    this.pendingRpcs.clear()
    for (const [, p] of this.pendingCmds) {
      clearTimeout(p.timer)
      p.resolve({ kind: 'err', reqId: 'disconnected', code: 'FORBIDDEN', message: reason })
    }
    this.pendingCmds.clear()
  }

  private sendRaw(frame: BrowserUpstreamFrame): void {
    if (this.socket?.readyState === 1) {
      this.socket.send(JSON.stringify(frame))
    }
  }

  private update(patch: Partial<ClientRoomUiSnapshot>): void {
    this.snapshot = Object.freeze({ ...this.snapshot, ...patch })
    for (const listener of [...this.listeners]) {
      listener()
    }
  }
}
