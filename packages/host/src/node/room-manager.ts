import { existsSync, rmSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { basename, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  listAvailableAgentPresets,
  listLocalWorkspaces as readRegistryWorkspaces,
  type SessionId,
} from '../compat.js'
import {
  DEFAULT_PUBLIC_RELAY_URL,
  createRoomId,
  formatInviteUri,
  parseInviteUri,
  resolveInviteWebSocketUrl,
  type ActorId,
  type ActorView,
  type AgentAvatarSpec,
  type AgentDetailPayload,
  type AgentPresetOption,
  type AgentSecurityMode,
  type AgentWakeStrategy,
  type ApprovalDecision,
  type BaselinePart,
  type CommandAction,
  type CommandResultFrame,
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
  type NodeId,
  type PendingApprovalView,
  type PushFrame,
  type RepoIsolationMode,
  type RepoKey,
  type RoomId,
  type SkillId,
  type SyncFrame,
} from 'openpals-protocol'
import {
  computePublicKeyFingerprint,
  deriveRelayJoinToken,
  generatePsk,
  generateSecretToken,
  sha256Hex,
  type HostedRoomSecurity,
  type NodeIdentity,
} from 'openpals-protocol/node'
import { AgentBridge } from '../bridge/agent-bridge.js'
import { RoomHub } from '../hub/room-hub.js'
import {
  CloudflaredQuickTunnelManager,
  type TunnelProvider,
} from '../hub-worker/cloudflared-tunnel.js'
import { HubWorkerSupervisor } from '../hub-worker/supervisor.js'
import { MirrorStore } from './mirror-store.js'
import {
  CaptainRoomNode,
  MemberRoomNode,
  MutableObservable,
  type Observable,
  type RoomNode,
} from './room-node.js'
import { HubSyncCoordinator } from './sync-session.js'
import { AgentBindingsStore, canonicalWorkspacePath } from '../storage/bindings.js'
import {
  RoomRegistryStore,
  ensurePrivateDir,
  loadOrCreateIdentity,
  readRoomSecrets,
  roomDir,
  writeRoomSecrets,
} from '../storage/local-files.js'
import { DirectTransport, type Transport } from '../transport/direct-transport.js'
import { RelayTransport } from '../transport/relay-transport.js'

export interface BindAgentRequest {
  readonly roomId: RoomId
  readonly handle: Handle
  readonly displayName: string
  readonly roleSummary: string
  readonly workspacePath?: string
  readonly allowedRepoKeys?: RepoKey[]
  readonly agentPreset?: string
  readonly dailyTokenLimit?: number
}

export interface RoomManagerOptions {
  readonly ctx: Context
  readonly dataDir?: string
  readonly displayName?: string
  readonly listenHost?: string
  readonly listenPort?: number
  readonly hostRoom?: string
  readonly joinInvite?: string
  readonly relayUrl?: string
  readonly tunnel?: 'none' | 'cloudflared' | 'ssh'
  readonly tunnelProvider?: TunnelProvider
  readonly coalesceWindowMs?: number
  readonly now?: () => number
  readonly transportFactory?: (mode: InviteMode) => Transport
}

interface HostedRoomBundle {
  readonly kind: 'captain'
  readonly roomId: RoomId
  readonly hub: RoomHub
  psk: Uint8Array
  relay?: {
    readonly url: string
    readonly hostToken: string
  }
  readonly coordinator: HubSyncCoordinator
  readonly node: CaptainRoomNode
  readonly offSummary: () => void
  readonly offWake: () => void
}

interface JoinedRoomBundle {
  readonly kind: 'member'
  readonly roomId: RoomId
  readonly mirror: MirrorStore
  readonly node: MemberRoomNode
  readonly offSummary: () => void
  readonly offWake: () => void
}

type ActiveRoomBundle = HostedRoomBundle | JoinedRoomBundle

function defaultDisplayName(): string {
  try {
    const u = userInfo().username?.trim()
    if (u) return u
  } catch {
    // Fallback below
  }
  return 'Member'
}

export type ApprovalEvent =
  | { readonly kind: 'requested'; readonly approval: PendingApprovalView }
  | { readonly kind: 'resolved'; readonly approvalId: string; readonly decision: string }

/**
 * Multi-room container managing hosted `RoomHub`s, joined `MemberRoomNode`s, shared `HubWorkerSupervisor`,
 * and `AgentBridge` lifecycle on a single DSH Host instance (L2 v3.5 §2.2).
 */
export class RoomManager {
  readonly dataDir: string
  readonly identity: NodeIdentity
  readonly registry: RoomRegistryStore
  readonly bindingsStore: AgentBindingsStore
  readonly agentBridge: AgentBridge

  readonly rooms: MutableObservable<readonly LocalRoomSummary[]>
  readonly bindings: MutableObservable<readonly LocalAgentBinding[]>
  readonly mounts: MutableObservable<readonly LocalRepoMount[]>
  readonly executions: MutableObservable<readonly ExecutionRunView[]>

  private readonly ctx: Context
  private readonly defaultName: string
  private readonly supervisor: HubWorkerSupervisor
  private readonly tunnelProvider: TunnelProvider
  private readonly transportFactory: (mode: InviteMode) => Transport
  private readonly activeRooms = new Map<RoomId, ActiveRoomBundle>()
  private readonly approvalListeners = new Set<(ev: ApprovalEvent) => void>()
  private readonly now: () => number
  private disposed = false

  constructor(private readonly opts: RoomManagerOptions) {
    this.ctx = opts.ctx
    this.now = opts.now ?? (() => Date.now())
    this.dataDir = opts.dataDir ?? join(process.env['DSH_HOME'] ?? join(homedir(), '.dsh'), 'openpals')
    ensurePrivateDir(this.dataDir)

    this.defaultName = opts.displayName?.trim() || defaultDisplayName()
    this.identity = loadOrCreateIdentity(this.dataDir, this.now())
    this.registry = new RoomRegistryStore(this.dataDir)
    this.bindingsStore = new AgentBindingsStore(this.dataDir)

    this.supervisor = new HubWorkerSupervisor({
      listenHost: opts.listenHost,
      listenPort: opts.listenPort ?? 0,
      // Defer opening an inbound TCP port until a `direct`/`tunnel` room is hosted (unless explicit port > 0)
      lazyListen: !(opts.listenPort && opts.listenPort > 0),
    })

    this.tunnelProvider = opts.tunnelProvider ?? new CloudflaredQuickTunnelManager({
      dataDir: this.dataDir,
      logger: this.ctx.logger,
    })

    const directTransport = new DirectTransport()
    const relayTransport = new RelayTransport()
    this.transportFactory = opts.transportFactory ?? ((mode) => {
      return mode === 'relay' ? relayTransport : directTransport
    })

    this.rooms = new MutableObservable<readonly LocalRoomSummary[]>(this.computeRoomSummaries())
    this.bindings = new MutableObservable<readonly LocalAgentBinding[]>(this.bindingsStore.list())

    // 1. Register `agent/created` hook BEFORE any session or room resumes (L2 §2.2 line 164)
    this.agentBridge = new AgentBridge({
      ctx: this.ctx,
      bindingsStore: this.bindingsStore,
      getRoomNode: id => this.activeRooms.get(id)?.node,
      coalesceWindowMs: opts.coalesceWindowMs,
      now: this.now,
      onBindingsChanged: () => {
        if (!this.disposed) this.bindings.set(this.bindingsStore.list())
      },
      onExecutionsChanged: () => {
        if (!this.disposed) this.executions.set(this.agentBridge.listExecutionRuns())
      },
      onApprovalRequested: (approval) => {
        if (this.disposed) return
        for (const fn of this.approvalListeners) {
          try {
            fn({ kind: 'requested', approval })
          } catch {
            // isolate listener errors
          }
        }
      },
      onApprovalResolved: (approvalId, decision) => {
        if (this.disposed) return
        for (const fn of this.approvalListeners) {
          try {
            fn({ kind: 'resolved', approvalId, decision })
          } catch {
            // isolate listener errors
          }
        }
      },
      hasApprovalListener: () => this.approvalListeners.size > 0,
    })

    this.mounts = new MutableObservable<readonly LocalRepoMount[]>(this.agentBridge.repoMounts.list())
    this.executions = new MutableObservable<readonly ExecutionRunView[]>(this.agentBridge.listExecutionRuns())
    this.bindingsStore.setAutoWorktreeChecker((roomId, canonicalPath) =>
      this.agentBridge.repoMounts
        .listForRoom(roomId)
        .some(m => m.isolationMode === 'auto_worktree' && canonicalWorkspacePath(m.localPath) === canonicalPath),
    )
    this.bindings.set(this.bindingsStore.list())
  }

  subscribeApprovals(fn: (ev: ApprovalEvent) => void): () => void {
    this.approvalListeners.add(fn)
    return () => {
      this.approvalListeners.delete(fn)
    }
  }

  listPendingApprovals(): PendingApprovalView[] {
    return this.agentBridge.listPendingApprovals()
  }

  resolveApproval(approvalId: string, decision: ApprovalDecision, reason?: string): boolean {
    return this.agentBridge.resolveApproval(approvalId, decision, reason)
  }

  upsertRepoMount(input: {
    roomId: RoomId
    repoKey?: RepoKey
    localPath: string
    isolationMode?: RepoIsolationMode
    setupCommand?: string
    copyFiles?: string[]
    allowLobbyWrite?: boolean
  }): LocalRepoMount {
    const mount = this.agentBridge.repoMounts.upsert({ ...input, now: this.now() })
    if (!this.disposed) {
      this.mounts.set(this.agentBridge.repoMounts.list())
      this.bindings.set(this.bindingsStore.list())
    }
    return mount
  }

  removeRepoMount(roomId: RoomId, repoKey: RepoKey): boolean {
    const removed = this.agentBridge.repoMounts.remove(roomId, repoKey)
    if (removed && !this.disposed) {
      this.mounts.set(this.agentBridge.repoMounts.list())
      this.bindings.set(this.bindingsStore.list())
    }
    return removed
  }

  stopExecutionTurn(runId: string): boolean {
    return this.agentBridge.stopTurn(runId)
  }

  resetExecutionSession(runId: string): ExecutionRunView | undefined {
    return this.agentBridge.resetSession(runId)
  }

  async cleanupExecutionWorktree(runId: string, force?: boolean) {
    return this.agentBridge.cleanupWorktree(runId, force)
  }

  async getExecutionDiff(runId: string): Promise<ExecutionDiffSummary> {
    return this.agentBridge.getDiff(runId)
  }

  getExecutionStreamHistory(runId: string): ExecutionStreamEvent[] {
    return this.agentBridge.getStreamHistory(runId)
  }

  subscribeExecutionStream(runId: string, fn: (ev: ExecutionStreamEvent) => void): () => void {
    return this.agentBridge.subscribeStream(runId, fn)
  }

  getAgentDetail(roomId: RoomId, actorId: ActorId): AgentDetailPayload {
    return this.agentBridge.getAgentDetail(roomId, actorId)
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
    return this.agentBridge.updateAgentConfig(roomId, actorId, patch)
  }

  writeAgentMemory(roomId: RoomId, actorId: ActorId, contentMd: string): { memoryContent: string; memoryBytes: number } {
    return this.agentBridge.writeAgentMemory(roomId, actorId, contentMd)
  }

  get workerPort(): number {
    return this.supervisor.address?.port ?? 0
  }

  get defaultRelayUrl(): string | undefined {
    return this.opts.relayUrl?.trim() || undefined
  }

  getRoomNode(roomId: RoomId): RoomNode | undefined {
    return this.activeRooms.get(roomId)?.node
  }

  /** Read preserved local snapshot of a stopped (`idle`) Captain room so UI can browse history read-only. */
  readStoppedRoomSnapshot(roomId: RoomId): { atSeq: number; parts: BaselinePart[] } | undefined {
    if (this.activeRooms.has(roomId)) return undefined
    const reg = this.registry.get(roomId)
    if (!reg || reg.role !== 'captain') return undefined
    const dir = roomDir(this.dataDir, roomId)
    if (!existsSync(join(dir, 'room.v1.sqlite'))) return undefined
    const hub = RoomHub.open(dir, { now: this.now })
    try {
      return hub.baseline()
    } finally {
      hub.close()
    }
  }

  /** Boot startup flow: restore `autoConnect` rooms, then apply `hostRoom` / `joinInvite` startup args. */
  async start(): Promise<void> {
    const entries = this.registry.list().filter(e => e.autoConnect)
    for (const entry of entries) {
      try {
        if (entry.role === 'captain') {
          const relayUrl = entry.mode === 'relay'
            ? (this.defaultRelayUrl ?? resolveInviteWebSocketUrl({ authority: entry.authority, tls: entry.tls }))
            : undefined
          await this.openHostedRoomInternal({
            existingRoomId: entry.roomId,
            name: entry.roomName,
            mode: entry.mode,
            relayUrl,
            waitRelayBind: false,
          })
        } else {
          this.mountMemberRoomInternal({
            roomId: entry.roomId,
            displayName: this.defaultName,
          })
        }
      } catch (err) {
        this.ctx.logger?.warn?.(`openpals: failed auto-connecting room ${entry.roomId}: ${String(err)}`)
      }
    }

    if (this.opts.hostRoom?.trim()) {
      const mode: InviteMode = this.opts.relayUrl
        ? 'relay'
        : this.opts.tunnel === 'cloudflared'
          ? 'tunnel'
          : 'direct'
      await this.hostRoom({
        name: this.opts.hostRoom.trim(),
        mode,
        ...(this.opts.relayUrl ? { relayUrl: this.opts.relayUrl } : {}),
      })
    }

    if (this.opts.joinInvite?.trim()) {
      const rawInvite = this.opts.joinInvite.trim()
      const parsedTarget = parseInviteUri(rawInvite)
      const prevReg = this.registry.get(parsedTarget.roomId)
      const alreadyResumed = Boolean(prevReg?.captainPubKeyB64 && this.activeRooms.has(parsedTarget.roomId))
      if (!alreadyResumed) {
        await this.joinRoom({
          inviteUri: rawInvite,
          displayName: this.defaultName,
        })
      }
    }
  }

  async hostRoom(req: {
    name: string
    mode: InviteMode
    relayUrl?: string
  }): Promise<{ roomId: RoomId; invite: string }> {
    const cleanName = req.name.trim()
    if (!cleanName) throw new Error('Room name must not be empty')

    // L2 §2.2: if a hosted room with the same name already exists on this machine, reopen it!
    const existingEntry = this.registry.list().find(e => e.role === 'captain' && e.roomName === cleanName)
    const fallbackRelayUrl = existingEntry?.mode === 'relay' && existingEntry.authority
      ? resolveInviteWebSocketUrl({ authority: existingEntry.authority, tls: existingEntry.tls })
      : undefined
    const relayUrl = req.mode === 'relay'
      ? (req.relayUrl?.trim() || this.defaultRelayUrl || fallbackRelayUrl || DEFAULT_PUBLIC_RELAY_URL)
      : undefined
    if (req.mode === 'relay' && !relayUrl) {
      throw new Error('Hosting a relay room requires a relayUrl')
    }
    const bundle = await this.openHostedRoomInternal({
      existingRoomId: existingEntry?.roomId,
      name: cleanName,
      mode: req.mode,
      relayUrl,
      waitRelayBind: req.mode === 'relay',
    })

    const invite = await this.createInvite(bundle.roomId)
    return { roomId: bundle.roomId, invite }
  }

  async joinRoom(req: {
    inviteUri: string
    displayName?: string
  }): Promise<{ roomId: RoomId }> {
    const target = parseInviteUri(req.inviteUri)
    const existing = this.activeRooms.get(target.roomId)
    if (existing) {
      if (existing.kind === 'captain') {
        throw new Error(`Room ${target.roomId} is already hosted on this machine`)
      }
      this.teardownActiveRoom(target.roomId)
    }

    // Seed registry metadata (captainPubKeyB64 is filled once handshake succeeds)
    const prevReg = this.registry.get(target.roomId)
    if (prevReg) {
      this.registry.update(target.roomId, {
        mode: target.mode,
        authority: target.authority,
        tls: target.tls,
        autoConnect: true,
      })
    }

    this.mountMemberRoomInternal({
      roomId: target.roomId,
      displayName: req.displayName?.trim() || this.defaultName,
      initialInvite: target,
    })
    return { roomId: target.roomId }
  }

  async leaveOrStop(roomId: RoomId): Promise<void> {
    const reg = this.registry.get(roomId)
    const active = this.activeRooms.get(roomId)
    const isCaptain = active?.kind === 'captain' || reg?.role === 'captain'

    if (isCaptain) {
      // Captain: stop hosting & mark `autoConnect: false`, preserving `room.v1.sqlite` & `secrets.json` (L2 §2.2)
      this.teardownActiveRoom(roomId)
      if (reg) {
        this.registry.update(roomId, { autoConnect: false })
      }
      this.refreshRoomsObservable()
      return
    }

    // Member: unbind local agents, close mirror, delete local mirror directory & registry entry
    this.agentBridge.removeAllForRoom(roomId)
    this.teardownActiveRoom(roomId)
    this.registry.remove(roomId)
    rmSync(roomDir(this.dataDir, roomId), { recursive: true, force: true })
    this.refreshRoomsObservable()
  }

  async createInvite(roomId: RoomId, opts?: { maxUses?: number; ttlHours?: number }): Promise<string> {
    const { invite } = await this.createInviteWithMeta(roomId, opts)
    return invite
  }

  async createInviteWithMeta(
    roomId: RoomId,
    opts?: { maxUses?: number; ttlHours?: number },
  ): Promise<{ invite: string; ticket: InviteTicketSummary; status: InviteStatusView }> {
    const bundle = this.requireHostedRoom(roomId)
    let reg = this.registry.get(roomId)
    const mode = reg?.mode ?? 'direct'
    if (mode === 'tunnel' && !this.tunnelProvider.currentEndpoint) {
      const ep = await this.tunnelProvider.acquire(`http://${this.supervisor.authority}`)
      if (reg) {
        this.registry.update(roomId, { authority: ep.authority, tls: ep.tls })
        reg = this.registry.get(roomId)
      }
    }
    const authority = mode === 'direct' ? this.supervisor.authority : reg?.authority
    if (!authority) {
      throw new Error(`Missing authority for hosted room ${roomId} (mode=${mode})`)
    }
    const ttlMs = opts?.ttlHours !== undefined ? opts.ttlHours * 3_600_000 : undefined
    const ticket = bundle.hub.createTicket({
      maxUses: opts?.maxUses,
      ttlMs,
    })

    const invite = formatInviteUri({
      mode,
      authority,
      roomId,
      ticketId: ticket.ticketId,
      captainKeyFp: computePublicKeyFingerprint(this.identity.publicKeyRaw),
      psk: bundle.psk,
      tls: reg?.tls ?? false,
    })
    return {
      invite,
      ticket: {
        ticketId: ticket.ticketId,
        maxUses: ticket.maxUses,
        usedCount: 0,
        expiresAt: ticket.expiresAt,
      },
      status: bundle.hub.openTicketsSummary(),
    }
  }

  getInviteStatus(roomId: RoomId): InviteStatusView {
    const bundle = this.requireHostedRoom(roomId)
    return bundle.hub.openTicketsSummary()
  }

  async listAgentPresets(): Promise<AgentPresetOption[]> {
    return await listAvailableAgentPresets(this.ctx)
  }

  async revokeInvites(roomId: RoomId, opts?: { rotatePsk?: boolean }): Promise<void> {
    const bundle = this.requireHostedRoom(roomId)
    bundle.hub.revokeOpenTickets()
    if (opts?.rotatePsk) {
      const nextPsk = generatePsk()
      bundle.psk = nextPsk
      const prevSecrets = readRoomSecrets(this.dataDir, roomId)
      writeRoomSecrets(this.dataDir, {
        roomId,
        psk: nextPsk,
        relayDoorToken: bundle.hub.relayDoorToken,
        ...(prevSecrets?.relayHostToken ? { relayHostToken: prevSecrets.relayHostToken } : {}),
      })
      const nextSecurity = this.buildRoomSecurity(roomId, nextPsk, bundle.hub.relayDoorToken, bundle.relay)
      bundle.coordinator.updateSecurity(nextSecurity)
      if (nextSecurity.relay) {
        this.supervisor.updateRelayTokens(roomId, nextSecurity.relay.joinTokenHash, nextSecurity.relay.doorTokenHash)
      }
    }
  }

  async kickNode(roomId: RoomId, nodeId: NodeId): Promise<void> {
    const bundle = this.requireHostedRoom(roomId)
    const res = bundle.coordinator.kickNode(nodeId)
    if (res.ok) {
      const prevSecrets = readRoomSecrets(this.dataDir, roomId)
      writeRoomSecrets(this.dataDir, {
        roomId,
        psk: bundle.psk,
        relayDoorToken: res.newRelayDoorToken,
        ...(prevSecrets?.relayHostToken ? { relayHostToken: prevSecrets.relayHostToken } : {}),
      })
      if (this.registry.get(roomId)) {
        this.registry.update(roomId, { relayDoorToken: res.newRelayDoorToken })
      }
      if (bundle.relay) {
        const nextSecurity = this.buildRoomSecurity(roomId, bundle.psk, res.newRelayDoorToken, bundle.relay)
        bundle.coordinator.updateSecurity(nextSecurity)
        this.supervisor.updateRelayTokens(roomId, nextSecurity.relay!.joinTokenHash, nextSecurity.relay!.doorTokenHash)
      }
    }
    this.refreshRoomsObservable()
  }

  async bindAgent(req: BindAgentRequest): Promise<LocalAgentBinding> {
    const bundle = this.activeRooms.get(req.roomId)
    if (!bundle) {
      throw new Error(`Room ${req.roomId} is not active`)
    }
    const humanActor = this.findLocalHumanActor(bundle.node)
    if (!humanActor) {
      throw new Error(`Room ${req.roomId} is not connected yet (human actor unavailable)`)
    }

    const existingForHandle = this.bindingsStore
      .listForRoom(req.roomId)
      .find(b => b.handle === req.handle)

    const res = await bundle.node.send(humanActor.actorId, {
      type: 'actor.upsert_agent',
      ...(existingForHandle ? { actorId: existingForHandle.actorId } : {}),
      handle: req.handle,
      displayName: req.displayName.trim(),
      roleSummary: req.roleSummary,
    })
    if (res.kind === 'err') {
      throw new Error(`${res.code}: ${res.message}`)
    }

    const actor = (res.data as { actor: ActorView }).actor
    const trimmedWorkspace = req.workspacePath?.trim()
    if (trimmedWorkspace && !this.agentBridge.repoMounts.get(req.roomId, 'default')) {
      this.upsertRepoMount({
        roomId: req.roomId,
        repoKey: 'default',
        localPath: trimmedWorkspace,
      })
    }
    const binding = this.agentBridge.registerBinding({
      roomId: req.roomId,
      actorId: actor.actorId,
      handle: actor.handle,
      displayName: actor.displayName,
      roleSummary: actor.roleSummary,
      ...(trimmedWorkspace ? { workspacePath: trimmedWorkspace } : {}),
      ...(req.allowedRepoKeys === undefined ? {} : { allowedRepoKeys: req.allowedRepoKeys }),
      agentPreset: req.agentPreset,
      dailyTokenLimit: req.dailyTokenLimit,
    })

    // Deliver any open wakes that arrived for this actor before binding completed
    if (bundle.kind === 'captain') {
      for (const wake of bundle.hub.openWakesFor(this.identity.nodeId)) {
        if (wake.targetActorId === actor.actorId) {
          this.agentBridge.enqueueWake(req.roomId, wake)
        }
      }
    }

    return binding
  }

  async unbindAgent(roomId: RoomId, actorId: ActorId): Promise<void> {
    const bundle = this.activeRooms.get(roomId)
    if (bundle) {
      const humanActor = this.findLocalHumanActor(bundle.node)
      if (humanActor && (bundle.node.connection.current === 'hosting' || bundle.node.connection.current === 'connected')) {
        await bundle.node.send(humanActor.actorId, {
          type: 'actor.set_enabled',
          targetActorId: actorId,
          enabled: false,
        })
      }
    }
    this.agentBridge.removeBinding(roomId, actorId)
  }

  async ensureAgentSession(roomId: RoomId, actorId: ActorId): Promise<{ sessionId: SessionId }> {
    return await this.agentBridge.ensureSession(roomId, actorId)
  }

  /** Return deduplicated local workspaces from DSH `workspaceRegistry` plus previously bound directories. */
  listLocalWorkspaces(): LocalWorkspaceSummary[] {
    const out: LocalWorkspaceSummary[] = []
    const seen = new Set<string>()
    for (const ws of readRegistryWorkspaces(this.ctx)) {
      if (seen.has(ws.path)) continue
      seen.add(ws.path)
      out.push(ws)
    }
    for (const m of this.agentBridge.repoMounts.list()) {
      const p = m.localPath.trim()
      if (!p || seen.has(p)) continue
      seen.add(p)
      out.push({ path: p, title: basename(p) || p })
    }
    for (const b of this.bindingsStore.list()) {
      const p = b.workspacePath?.trim()
      if (!p || seen.has(p)) continue
      seen.add(p)
      out.push({ path: p, title: basename(p) || p })
    }
    return out
  }

  markRoomRead(roomId: RoomId, upToSeq: number): void {
    const active = this.activeRooms.get(roomId)
    if (active) {
      active.node.markRead(upToSeq)
    } else if (this.registry.get(roomId)) {
      this.registry.markRead(roomId, upToSeq)
    }
    this.refreshRoomsObservable()
  }

  async command(roomId: RoomId, actorId: ActorId, action: CommandAction): Promise<CommandResultFrame> {
    const active = this.activeRooms.get(roomId)
    if (!active) {
      return {
        kind: 'err',
        reqId: 'room_inactive',
        code: 'FORBIDDEN',
        message: `Room ${roomId} is not active`,
      }
    }
    return await active.node.send(actorId, action)
  }

  subscribe(roomId: RoomId, listener: (frame: SyncFrame | PushFrame) => void): () => void {
    const active = this.activeRooms.get(roomId)
    if (!active) return () => {}
    return active.node.subscribeFrames(listener)
  }

  async close(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    await this.agentBridge.dispose()
    for (const roomId of [...this.activeRooms.keys()]) {
      this.teardownActiveRoom(roomId)
    }
    await this.tunnelProvider.release()
    await this.supervisor.close()
    this.rooms.clearListeners()
    this.bindings.clearListeners()
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  private buildRoomSecurity(
    roomId: RoomId,
    psk: Uint8Array,
    relayDoorToken: string,
    relay?: { readonly url: string; readonly hostToken: string },
  ): HostedRoomSecurity {
    return {
      roomId,
      psk,
      captainPrivateKeyPkcs8: this.identity.privateKeyPkcs8,
      ...(relay === undefined
        ? {}
        : {
            relay: {
              url: relay.url,
              hostToken: relay.hostToken,
              joinTokenHash: sha256Hex(deriveRelayJoinToken(psk, roomId)),
              doorTokenHash: sha256Hex(relayDoorToken),
            },
          }),
    }
  }

  private async openHostedRoomInternal(params: {
    existingRoomId?: RoomId
    name: string
    mode: InviteMode
    relayUrl?: string
    waitRelayBind?: boolean
  }): Promise<HostedRoomBundle> {
    if (params.existingRoomId) {
      const alreadyActive = this.activeRooms.get(params.existingRoomId)
      if (alreadyActive?.kind === 'captain') {
        const reg = this.registry.get(params.existingRoomId)
        const nextAuthority = params.mode === 'relay' && params.relayUrl
          ? new URL(params.relayUrl).host
          : params.mode === 'tunnel'
            ? this.tunnelProvider.currentEndpoint?.authority
            : reg?.authority
        if (
          reg
          && reg.mode === params.mode
          && (params.mode !== 'tunnel' || Boolean(this.tunnelProvider.currentEndpoint))
          && (!nextAuthority || reg.authority === nextAuthority)
        ) {
          return alreadyActive
        }
        this.teardownActiveRoom(params.existingRoomId)
      }
    }

    if (params.mode === 'relay') {
      await this.supervisor.start()
    } else {
      await this.supervisor.ensureListening()
    }

    const targetRoomId = params.existingRoomId ?? createRoomId(this.now())
    const hub = params.existingRoomId
      ? RoomHub.open(roomDir(this.dataDir, targetRoomId), { now: this.now })
      : RoomHub.open(roomDir(this.dataDir, targetRoomId), {
          roomId: targetRoomId,
          name: params.name,
          captain: {
            nodeId: this.identity.nodeId,
            publicKeyB64: this.identity.publicKeyB64,
            displayName: this.defaultName,
          },
          now: this.now,
        })

    const roomId = hub.roomMeta.roomId
    const existingSecrets = readRoomSecrets(this.dataDir, roomId)
    const psk = existingSecrets?.psk ?? generatePsk()
    if (existingSecrets?.relayDoorToken) {
      hub.rotateRelayDoorToken(existingSecrets.relayDoorToken)
    }

    let relayMeta: { readonly url: string; readonly hostToken: string } | undefined
    let authority: string
    let tls: boolean
    if (params.mode === 'relay') {
      if (!params.relayUrl) {
        hub.close()
        throw new Error('Relay mode requires a relayUrl')
      }
      const parsedRelay = new URL(params.relayUrl)
      tls = parsedRelay.protocol === 'wss:' || parsedRelay.protocol === 'https:'
      authority = parsedRelay.host
      const wsProtocol = tls ? 'wss:' : 'ws:'
      const normalizedRelayUrl = `${wsProtocol}//${parsedRelay.host}${parsedRelay.pathname === '/' ? '' : parsedRelay.pathname}`
      const hostToken = existingSecrets?.relayHostToken ?? generateSecretToken()
      relayMeta = { url: normalizedRelayUrl, hostToken }
    } else if (params.mode === 'tunnel') {
      try {
        const ep = await this.tunnelProvider.acquire(`http://${this.supervisor.authority}`)
        authority = ep.authority
        tls = ep.tls
      } catch (err) {
        hub.close()
        throw err
      }
    } else {
      authority = this.supervisor.authority
      tls = false
    }

    writeRoomSecrets(this.dataDir, {
      roomId,
      psk,
      relayDoorToken: hub.relayDoorToken,
      ...(relayMeta
        ? { relayHostToken: relayMeta.hostToken }
        : existingSecrets?.relayHostToken
          ? { relayHostToken: existingSecrets.relayHostToken }
          : {}),
    })

    const prevReg = this.registry.get(roomId)
    this.registry.upsert({
      roomId,
      roomName: hub.roomMeta.name,
      role: 'captain',
      mode: params.mode,
      authority,
      tls,
      captainPubKeyB64: this.identity.publicKeyB64,
      relayDoorToken: hub.relayDoorToken,
      autoConnect: true,
      lastReadSeq: prevReg?.lastReadSeq ?? 0,
      lastHostedAt: this.now(),
    })

    const security = this.buildRoomSecurity(roomId, psk, hub.relayDoorToken, relayMeta)
    const coordinator = new HubSyncCoordinator(hub, this.supervisor, security)
    const node = new CaptainRoomNode({
      hub,
      registry: this.registry,
    })

    const offSummary = node.summary.subscribe(() => this.refreshRoomsObservable())
    const offWake = node.onWake(wake => this.agentBridge.enqueueWake(roomId, wake))

    const bundle: HostedRoomBundle = {
      kind: 'captain',
      roomId,
      hub,
      psk,
      ...(relayMeta ? { relay: relayMeta } : {}),
      coordinator,
      node,
      offSummary,
      offWake,
    }
    this.activeRooms.set(roomId, bundle)
    this.refreshRoomsObservable()

    // Re-attach room tools/guards to any already-loaded sessions (e.g. after plugin hot-reload)
    await this.agentBridge.reattachLiveAgents(roomId)

    // Re-deliver any unacknowledged wakes for captain-owned bound agents on reopen
    for (const wake of hub.openWakesFor(this.identity.nodeId)) {
      this.agentBridge.enqueueWake(roomId, wake)
    }

    if (params.mode === 'relay' && params.waitRelayBind) {
      try {
        await this.supervisor.waitForRelayBound(roomId)
      } catch (err) {
        this.teardownActiveRoom(roomId)
        if (!params.existingRoomId) {
          this.registry.remove(roomId)
          rmSync(roomDir(this.dataDir, roomId), { recursive: true, force: true })
        }
        this.refreshRoomsObservable()
        throw err
      }
    }

    return bundle
  }

  private mountMemberRoomInternal(params: {
    roomId: RoomId
    displayName: string
    initialInvite?: ReturnType<typeof parseInviteUri>
  }): JoinedRoomBundle {
    const mode = params.initialInvite?.mode ?? this.registry.get(params.roomId)?.mode ?? 'direct'
    const transport = this.transportFactory(mode)
    const mirrorPath = join(roomDir(this.dataDir, params.roomId), 'mirror.v1.sqlite')
    const mirror = MirrorStore.open(mirrorPath, params.roomId)

    const node = new MemberRoomNode({
      roomId: params.roomId,
      identity: this.identity,
      displayName: params.displayName,
      mirror,
      registry: this.registry,
      transport,
      initialInvite: params.initialInvite,
    })

    const offSummary = node.summary.subscribe(() => this.refreshRoomsObservable())
    const offWake = node.onWake(wake => this.agentBridge.enqueueWake(params.roomId, wake))

    const bundle: JoinedRoomBundle = {
      kind: 'member',
      roomId: params.roomId,
      mirror,
      node,
      offSummary,
      offWake,
    }
    this.activeRooms.set(params.roomId, bundle)
    this.refreshRoomsObservable()
    // Re-attach room tools/guards to any already-loaded sessions (e.g. after plugin hot-reload)
    void this.agentBridge.reattachLiveAgents(params.roomId)
    return bundle
  }

  private teardownActiveRoom(roomId: RoomId): void {
    const cur = this.activeRooms.get(roomId)
    if (!cur) return
    this.activeRooms.delete(roomId)
    cur.offWake()
    cur.offSummary()
    cur.node.close()
    if (cur.kind === 'captain') {
      cur.coordinator.close()
      cur.hub.close()
      const hasRemainingTunnelRoom = [...this.activeRooms.entries()].some(
        ([id, b]) => b.kind === 'captain' && this.registry.get(id)?.mode === 'tunnel',
      )
      if (!hasRemainingTunnelRoom && !this.disposed) {
        void this.tunnelProvider.release()
      }
    } else {
      cur.mirror.close()
    }
  }

  private requireHostedRoom(roomId: RoomId): HostedRoomBundle {
    const cur = this.activeRooms.get(roomId)
    if (!cur || cur.kind !== 'captain') {
      throw new Error(`Room ${roomId} is not actively hosted on this machine`)
    }
    return cur
  }

  private findLocalHumanActor(node: RoomNode): ActorView | undefined {
    return node.view.current.actors.find(a => a.nodeId === this.identity.nodeId && a.kind === 'human')
  }

  private refreshRoomsObservable(): void {
    if (this.disposed) return
    this.rooms.set(this.computeRoomSummaries())
  }

  private computeRoomSummaries(): readonly LocalRoomSummary[] {
    const summaries = new Map<RoomId, LocalRoomSummary>()
    for (const entry of this.registry.list()) {
      const active = this.activeRooms.get(entry.roomId)
      if (active) {
        summaries.set(entry.roomId, active.node.summary.current)
      } else {
        summaries.set(entry.roomId, {
          roomId: entry.roomId,
          roomName: entry.roomName,
          role: entry.role,
          mode: entry.mode,
          connection: 'idle',
          unreadCount: 0,
          mentionCount: 0,
        })
      }
    }
    for (const [roomId, active] of this.activeRooms) {
      if (!summaries.has(roomId)) {
        summaries.set(roomId, active.node.summary.current)
      }
    }
    return [...summaries.values()]
  }
}

export type { Observable }
