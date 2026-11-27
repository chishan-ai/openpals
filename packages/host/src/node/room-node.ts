import {
  HubToPeerFrameSchema,
  base64UrlToBytes,
  mintUuidV7Hex,
  type ActorId,
  type ActorView,
  type AgentActivityState,
  type ChannelId,
  type ChannelView,
  type CommandAction,
  type CommandResultFrame,
  type Handle,
  type InviteTarget,
  type LocalRoomSummary,
  type MemoryDocView,
  type NodeId,
  type NodeView,
  type PushFrame,
  type RoomConnectionState,
  type RoomId,
  type RoomMetaView,
  type SyncFrame,
  type TaskDepView,
  type TaskView,
  type ThreadId,
  type ThreadView,
  type WakeView,
} from '@dsh-multiplayer/protocol'
import {
  ProtocolHandshakeError,
  clientHandshake,
  deriveRelayJoinToken,
  type HandshakeErrorCode,
  type NodeIdentity,
  type SecureChannel,
} from '@dsh-multiplayer/protocol/node'
import type { RoomHub } from '../hub/room-hub.js'
import type { HubSyncCoordinator } from './sync-session.js'
import { MirrorBaselineError, MirrorSeqGapError, MirrorStore, type MessagePage } from './mirror-store.js'
import type { RoomRegistryStore } from '../storage/local-files.js'
import type { ConnectEndpoint, Transport } from '../transport/direct-transport.js'
import { RelayConnectError } from '../transport/relay-transport.js'

export interface Observable<T> {
  readonly current: T
  subscribe(listener: (value: T) => void): () => void
}

export class MutableObservable<T> implements Observable<T> {
  private readonly listeners = new Set<(value: T) => void>()

  constructor(private value: T) {}

  get current(): T {
    return this.value
  }

  set(next: T): void {
    if (Object.is(this.value, next)) return
    this.value = next
    for (const cb of [...this.listeners]) {
      cb(next)
    }
  }

  subscribe(listener: (value: T) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  clearListeners(): void {
    this.listeners.clear()
  }
}

export interface RoomView {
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
  readonly lastAppliedSeq: number
}

/** Unified room handle for both captain (in-process loopback) and member (encrypted network + MirrorStore) (L2 §2.6). */
export interface RoomNode {
  readonly roomId: RoomId
  readonly localNodeId: NodeId
  readonly connection: Observable<RoomConnectionState>
  readonly view: Observable<RoomView>
  readonly summary: Observable<LocalRoomSummary>

  send(actorId: ActorId, action: CommandAction, opts?: { causeSeqs?: number[]; reqId?: string }): Promise<CommandResultFrame>
  sendActivity(state: AgentActivityState): void
  readLocalMessages(opts: { channelId: ChannelId; threadId?: ThreadId; beforeSeq?: number; limit: number }): MessagePage
  searchLocalMessages(opts: { query: string; channelId?: ChannelId; threadId?: ThreadId; beforeSeq?: number; limit: number }): MessagePage
  onWake(listener: (wake: WakeView) => void): () => void
  ackWakes(wakeIds: string[]): void
  markRead(upToSeq: number): void
  subscribeFrames(listener: (frame: SyncFrame | PushFrame) => void): () => void
  close(): void
}

const TERMINAL_AUTH_CODES = new Set<HandshakeErrorCode>([
  'NODE_REVOKED',
  'INVALID_TICKET',
  'PAIRING_DENIED',
  'PAIRING_TIMEOUT',
  'PAIRING_QUEUE_FULL',
  'CAPTAIN_FINGERPRINT_MISMATCH',
  'CAPTAIN_KEY_MISMATCH',
  'INVALID_HOST_SIGNATURE',
])

// ============================================================================
// 1. Captain In-Process Loopback `RoomNode` (L1 §4.1, L2 §2.6)
// ============================================================================

export interface CaptainRoomNodeOptions {
  readonly hub: RoomHub
  readonly registry: RoomRegistryStore
  readonly coordinator?: HubSyncCoordinator
}

export class CaptainRoomNode implements RoomNode {
  readonly roomId: RoomId
  readonly localNodeId: NodeId
  readonly connection: MutableObservable<RoomConnectionState>
  readonly view: MutableObservable<RoomView>
  readonly summary: MutableObservable<LocalRoomSummary>

  private readonly wakeListeners = new Set<(wake: WakeView) => void>()
  private readonly frameListeners = new Set<(frame: SyncFrame | PushFrame) => void>()
  private readonly offCommitted: () => void
  private readonly offPairings?: () => void
  private closed = false

  constructor(private readonly opts: CaptainRoomNodeOptions) {
    const meta = opts.hub.roomMeta
    this.roomId = meta.roomId
    this.localNodeId = meta.captainNodeId
    this.connection = new MutableObservable<RoomConnectionState>('hosting')
    this.view = new MutableObservable<RoomView>(this.buildViewFromHub())
    this.summary = new MutableObservable<LocalRoomSummary>(this.buildSummary())

    this.offCommitted = opts.hub.onCommitted((batch) => {
      if (this.closed) return
      for (const item of batch.events) {
        this.emitFrame({ kind: 'evt', seq: item.seq, event: item.event })
      }
      for (const eph of batch.ephemerals ?? []) {
        this.emitFrame(eph)
      }
      this.view.set(this.buildViewFromHub())
      this.summary.set(this.buildSummary())

      for (const wake of batch.wakes) {
        if (opts.hub.actorNodeId(wake.targetActorId) === this.localNodeId) {
          this.emitFrame({ kind: 'wake', wake })
          for (const cb of [...this.wakeListeners]) {
            cb(wake)
          }
        }
      }
    })

    if (opts.coordinator) {
      this.offPairings = opts.coordinator.onPendingPairingsChanged(() => {
        if (!this.closed) this.summary.set(this.buildSummary())
      })
    }
  }

  async send(
    actorId: ActorId,
    action: CommandAction,
    opts?: { causeSeqs?: number[]; reqId?: string },
  ): Promise<CommandResultFrame> {
    if (this.closed) {
      return { kind: 'err', reqId: opts?.reqId ?? 'closed', code: 'FORBIDDEN', message: 'RoomNode is closed' }
    }
    const reqId = opts?.reqId ?? `cap_${mintUuidV7Hex()}`
    return this.opts.hub.execute(this.localNodeId, {
      kind: 'cmd',
      reqId,
      actorId,
      ...(opts?.causeSeqs === undefined ? {} : { causeSeqs: opts.causeSeqs }),
      action,
    })
  }

  sendActivity(state: AgentActivityState): void {
    if (this.closed) return
    this.opts.hub.acceptEphemeral(this.localNodeId, { kind: 'ephemeral', state })
  }

  readLocalMessages(opts: { channelId: ChannelId; threadId?: ThreadId; beforeSeq?: number; limit: number }): MessagePage {
    return this.opts.hub.readMessagesLocal(opts)
  }

  searchLocalMessages(opts: { query: string; channelId?: ChannelId; threadId?: ThreadId; beforeSeq?: number; limit: number }): MessagePage {
    return this.opts.hub.searchMessagesLocal(opts)
  }

  onWake(listener: (wake: WakeView) => void): () => void {
    this.wakeListeners.add(listener)
    return () => {
      this.wakeListeners.delete(listener)
    }
  }

  ackWakes(wakeIds: string[]): void {
    if (this.closed || wakeIds.length === 0) return
    const humanActor = this.view.current.actors.find(a => a.nodeId === this.localNodeId && a.kind === 'human')
    if (!humanActor) return
    void this.send(humanActor.actorId, { type: 'wake.ack', wakeIds })
  }

  markRead(upToSeq: number): void {
    if (this.closed) return
    this.opts.registry.markRead(this.roomId, upToSeq)
    this.summary.set(this.buildSummary())
  }

  subscribeFrames(listener: (frame: SyncFrame | PushFrame) => void): () => void {
    this.frameListeners.add(listener)
    return () => {
      this.frameListeners.delete(listener)
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.offCommitted()
    this.offPairings?.()
    this.connection.set('idle')
    this.wakeListeners.clear()
    this.frameListeners.clear()
    this.connection.clearListeners()
    this.view.clearListeners()
    this.summary.clearListeners()
  }

  private emitFrame(frame: SyncFrame | PushFrame): void {
    for (const cb of [...this.frameListeners]) {
      cb(frame)
    }
  }

  private buildViewFromHub(): RoomView {
    const snap = this.opts.hub.baseline()
    const roomParts = snap.parts.filter((p): p is Extract<typeof p, { type: 'room' }> => p.type === 'room')
    const chParts = snap.parts.filter((p): p is Extract<typeof p, { type: 'channels' }> => p.type === 'channels')
    const taskParts = snap.parts.filter((p): p is Extract<typeof p, { type: 'tasks' }> => p.type === 'tasks')
    const memParts = snap.parts.filter((p): p is Extract<typeof p, { type: 'memory' }> => p.type === 'memory')

    return {
      room: roomParts[0]?.room,
      nodes: roomParts.flatMap(p => p.nodes),
      actors: roomParts.flatMap(p => p.actors),
      channels: chParts.flatMap(p => p.channels),
      threads: chParts.flatMap(p => p.threads),
      tasks: taskParts.flatMap(p => p.tasks).filter(t => t.status !== 'deleted'),
      taskDeps: taskParts.flatMap(p => p.deps),
      memoryDocs: memParts.flatMap(p => p.docs),
      onlineNodeIds: this.opts.hub.getOnlineNodeIds(),
      agentActivities: this.opts.hub.getAgentActivities(),
      lastAppliedSeq: snap.atSeq,
    }
  }

  private buildSummary(): LocalRoomSummary {
    const regEntry = this.opts.registry.get(this.roomId)
    const lastReadSeq = regEntry?.lastReadSeq ?? 0
    const { unreadCount, mentionCount } = this.opts.hub.countUnreadForNode(lastReadSeq, this.localNodeId)

    return {
      roomId: this.roomId,
      roomName: this.opts.hub.roomMeta.name,
      role: 'captain',
      mode: regEntry?.mode ?? 'direct',
      connection: this.connection.current,
      unreadCount,
      mentionCount,
      pendingPairings: this.opts.coordinator?.listPendingPairings() ?? [],
    }
  }
}

// ============================================================================
// 2. Member Network `RoomNode` (Encrypted Transport + `MirrorStore` + Auto-Reconnect)
// ============================================================================

export interface MemberRoomNodeOptions {
  readonly roomId: RoomId
  readonly identity: NodeIdentity
  readonly displayName: string
  readonly mirror: MirrorStore
  readonly registry: RoomRegistryStore
  readonly transport: Transport
  /** Provided on initial `join`; omitted on `resume` (uses `registry.get(roomId)`). */
  readonly initialInvite?: InviteTarget
  readonly reconnectBaseDelayMs?: number
  readonly reconnectMaxDelayMs?: number
  readonly commandTimeoutMs?: number
  readonly handshakeTimeoutMs?: number
}

interface PendingCommand {
  readonly reqId: string
  readonly resolve: (res: CommandResultFrame) => void
  readonly timer: ReturnType<typeof setTimeout>
}

export class MemberRoomNode implements RoomNode {
  readonly roomId: RoomId
  readonly localNodeId: NodeId
  readonly connection: MutableObservable<RoomConnectionState>
  readonly view: MutableObservable<RoomView>
  readonly summary: MutableObservable<LocalRoomSummary>

  private readonly wakeListeners = new Set<(wake: WakeView) => void>()
  private readonly frameListeners = new Set<(frame: SyncFrame | PushFrame) => void>()
  private readonly pendingCommands = new Map<string, PendingCommand>()
  private readonly onlineNodeIds = new Set<NodeId>()
  private readonly agentActivities = new Map<ActorId, AgentActivityState>()

  private activeChannel: SecureChannel | undefined
  private connectAbort: AbortController | undefined
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private pendingInvite: InviteTarget | undefined
  private localSas: string | undefined
  private lastError: string | undefined
  private humanActor: ActorView | undefined
  private closed = false
  private terminalStopped = false

  private readonly baseDelayMs: number
  private readonly maxDelayMs: number
  private readonly commandTimeoutMs: number

  constructor(private readonly opts: MemberRoomNodeOptions) {
    this.roomId = opts.roomId
    this.localNodeId = opts.identity.nodeId
    this.pendingInvite = opts.initialInvite
    this.baseDelayMs = opts.reconnectBaseDelayMs ?? 150
    this.maxDelayMs = opts.reconnectMaxDelayMs ?? 5_000
    this.commandTimeoutMs = opts.commandTimeoutMs ?? 15_000

    this.connection = new MutableObservable<RoomConnectionState>('connecting')
    this.view = new MutableObservable<RoomView>(this.buildViewFromMirror())
    this.summary = new MutableObservable<LocalRoomSummary>(this.buildSummary())

    void this.runConnectLoop()
  }

  get currentHumanActor(): ActorView | undefined {
    return this.humanActor ?? this.view.current.actors.find(a => a.nodeId === this.localNodeId && a.kind === 'human')
  }

  async send(
    actorId: ActorId,
    action: CommandAction,
    opts?: { causeSeqs?: number[]; reqId?: string },
  ): Promise<CommandResultFrame> {
    const reqId = opts?.reqId ?? `cmd_${mintUuidV7Hex()}`
    if (this.closed || this.connection.current !== 'connected' || !this.activeChannel) {
      return {
        kind: 'err',
        reqId,
        code: 'FORBIDDEN',
        message: 'room is offline; your command was not sent',
      }
    }

    const channel = this.activeChannel
    return await new Promise<CommandResultFrame>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingCommands.delete(reqId)
        resolve({
          kind: 'err',
          reqId,
          code: 'FORBIDDEN',
          message: `Command ${reqId} timed out after ${this.commandTimeoutMs}ms`,
        })
      }, this.commandTimeoutMs)
      timer.unref?.()

      this.pendingCommands.set(reqId, { reqId, resolve, timer })
      channel.send({
        kind: 'cmd',
        reqId,
        actorId,
        ...(opts?.causeSeqs === undefined ? {} : { causeSeqs: opts.causeSeqs }),
        action,
      })
    })
  }

  sendActivity(state: AgentActivityState): void {
    if (this.closed || this.connection.current !== 'connected' || !this.activeChannel) return
    this.activeChannel.send({ kind: 'ephemeral', state })
  }

  readLocalMessages(opts: { channelId: ChannelId; threadId?: ThreadId; beforeSeq?: number; limit: number }): MessagePage {
    return this.opts.mirror.listMessages(opts)
  }

  searchLocalMessages(opts: { query: string; channelId?: ChannelId; threadId?: ThreadId; beforeSeq?: number; limit: number }): MessagePage {
    return this.opts.mirror.searchMessages(opts)
  }

  onWake(listener: (wake: WakeView) => void): () => void {
    this.wakeListeners.add(listener)
    return () => {
      this.wakeListeners.delete(listener)
    }
  }

  ackWakes(wakeIds: string[]): void {
    if (this.closed || wakeIds.length === 0) return
    const human = this.currentHumanActor
    if (!human || this.connection.current !== 'connected') return
    void this.send(human.actorId, { type: 'wake.ack', wakeIds })
  }

  markRead(upToSeq: number): void {
    if (this.closed) return
    if (this.opts.registry.get(this.roomId)) {
      this.opts.registry.markRead(this.roomId, upToSeq)
      this.summary.set(this.buildSummary())
    }
  }

  subscribeFrames(listener: (frame: SyncFrame | PushFrame) => void): () => void {
    this.frameListeners.add(listener)
    return () => {
      this.frameListeners.delete(listener)
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.terminalStopped = true
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    this.connectAbort?.abort()
    this.activeChannel?.close('room_node_closed')
    this.activeChannel = undefined
    this.opts.mirror.abortBaseline()
    this.failAllPendingCommands('room node closed')
    this.connection.set('idle')
    this.wakeListeners.clear()
    this.frameListeners.clear()
    this.connection.clearListeners()
    this.view.clearListeners()
    this.summary.clearListeners()
  }

  // ---------------------------------------------------------------------------
  // Connection, Handshake, Sync, and Exponential Backoff Reconnect Loop
  // ---------------------------------------------------------------------------

  private async runConnectLoop(): Promise<void> {
    let attempt = 0
    while (!this.closed && !this.terminalStopped) {
      const abort = new AbortController()
      this.connectAbort = abort
      this.setConnection(attempt === 0 ? 'connecting' : 'host_offline')

      let becameLive = false
      try {
        const endpoint = this.resolveEndpoint()
        const duplex = await this.opts.transport.connect(endpoint, abort.signal)
        if (this.closed) {
          duplex.close('closed')
          return
        }

        const hsResult = await this.performHandshake(duplex)
        if (this.closed) {
          hsResult.channel.close('closed')
          return
        }

        this.localSas = undefined
        this.lastError = undefined
        this.humanActor = hsResult.accepted.actor
        this.persistAcceptedRegistry(endpoint, hsResult.captainPublicKeyB64, hsResult.accepted.relayDoorToken)
        // Once `join` has succeeded and persisted `captainPubKeyB64`, all future reconnects use `resume`!
        this.pendingInvite = undefined

        await this.runSyncedSession(hsResult.channel, () => {
          becameLive = true
          attempt = 0
        })
      } catch (err) {
        this.opts.mirror.abortBaseline()
        this.localSas = undefined

        if (this.closed) return
        if (err instanceof RelayConnectError) {
          if (err.code === 'UNAUTHORIZED' || err.code === 'HOST_TOKEN_MISMATCH' || err.code === 'BAD_FRAME') {
            this.terminalStopped = true
            this.lastError = `${err.code}: ${err.message}`
            if (err.code === 'UNAUTHORIZED' && !this.pendingInvite && this.opts.registry.get(this.roomId)) {
              this.opts.registry.update(this.roomId, { autoConnect: false })
            }
            this.setConnection('idle')
            return
          }
          this.lastError = `${err.code}: ${err.message}`
          this.setConnection('host_offline')
        } else if (err instanceof ProtocolHandshakeError && TERMINAL_AUTH_CODES.has(err.code)) {
          this.terminalStopped = true
          this.lastError = `${err.code}: ${err.message}`
          if (err.code === 'NODE_REVOKED' && this.opts.registry.get(this.roomId)) {
            this.opts.registry.update(this.roomId, { autoConnect: false })
          }
          this.setConnection('idle')
          return
        } else {
          this.lastError = err instanceof Error ? err.message : String(err)
          // After failing to reach host, reflect `host_offline` while waiting for backoff retry (L1 §3.5)
          this.setConnection('host_offline')
        }
      }

      if (this.closed || this.terminalStopped) return
      if (!becameLive) attempt++
      const jitter = Math.floor(Math.random() * 40)
      const delay = Math.min(this.maxDelayMs, this.baseDelayMs * (2 ** Math.min(attempt, 6))) + jitter
      await new Promise<void>((resolve) => {
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = undefined
          resolve()
        }, delay)
        this.reconnectTimer.unref?.()
      })
    }
  }

  private resolveEndpoint(): ConnectEndpoint {
    if (this.pendingInvite) {
      return {
        mode: this.pendingInvite.mode,
        authority: this.pendingInvite.authority,
        tls: this.pendingInvite.tls,
        roomId: this.roomId,
        ...(this.pendingInvite.mode === 'relay'
          ? { relayAccessToken: deriveRelayJoinToken(this.pendingInvite.psk, this.roomId) }
          : {}),
      }
    }
    const reg = this.opts.registry.get(this.roomId)
    if (!reg) {
      throw new ProtocolHandshakeError('INVALID_TICKET', `Room ${this.roomId} has neither invite nor registry entry`)
    }
    return {
      mode: reg.mode,
      authority: reg.authority,
      tls: reg.tls,
      roomId: this.roomId,
      ...(reg.mode === 'relay' && reg.relayDoorToken ? { relayAccessToken: reg.relayDoorToken } : {}),
    }
  }

  private async performHandshake(duplex: Awaited<ReturnType<Transport['connect']>>) {
    if (this.pendingInvite) {
      const invite = this.pendingInvite
      return await clientHandshake(duplex, {
        mode: 'join',
        roomId: this.roomId,
        psk: invite.psk,
        ticketId: invite.ticketId,
        expectedCaptainFingerprint: invite.captainKeyFp,
        identity: this.opts.identity,
        displayName: this.opts.displayName,
        handshakeTimeoutMs: this.opts.handshakeTimeoutMs,
        onPairingPending: ({ sas }) => {
          this.localSas = sas
          this.setConnection('waiting_pairing')
        },
      })
    }

    const reg = this.opts.registry.get(this.roomId)
    if (!reg) {
      throw new ProtocolHandshakeError('INVALID_TICKET', `Missing registry entry for resume on ${this.roomId}`)
    }
    return await clientHandshake(duplex, {
      mode: 'resume',
      roomId: this.roomId,
      expectedCaptainPublicKey: base64UrlToBytes(reg.captainPubKeyB64),
      identity: this.opts.identity,
      displayName: this.opts.displayName,
      handshakeTimeoutMs: this.opts.handshakeTimeoutMs,
    })
  }

  private persistAcceptedRegistry(
    endpoint: ConnectEndpoint,
    captainPubKeyB64: string,
    relayDoorToken: string,
  ): void {
    const existing = this.opts.registry.get(this.roomId)
    const roomName = this.opts.mirror.getRoom()?.name ?? existing?.roomName ?? this.roomId
    this.opts.registry.upsert({
      roomId: this.roomId,
      roomName,
      role: 'member',
      mode: endpoint.mode,
      authority: endpoint.authority,
      tls: endpoint.tls,
      captainPubKeyB64,
      relayDoorToken,
      autoConnect: true,
      lastReadSeq: existing?.lastReadSeq ?? 0,
    })
  }

  private async runSyncedSession(channel: SecureChannel, onLive: () => void): Promise<void> {
    this.activeChannel = channel
    this.onlineNodeIds.clear()
    this.agentActivities.clear()

    await new Promise<void>((resolve, reject) => {
      let settled = false
      let caughtUp = false

      const finish = (err?: Error) => {
        if (settled) return
        settled = true
        offFrame()
        offClose()
        if (this.activeChannel === channel) {
          this.activeChannel = undefined
        }
        this.onlineNodeIds.clear()
        this.agentActivities.clear()
        this.failAllPendingCommands(err?.message ?? 'connection lost')
        if (err) reject(err)
        else resolve()
      }

      const offFrame = channel.onFrame((rawFrame) => {
        if (settled || this.closed) return
        const parsed = HubToPeerFrameSchema.safeParse(rawFrame)
        if (!parsed.success) {
          channel.close('invalid_hub_frame')
          finish(new Error('Invalid frame received from Hub'))
          return
        }
        const frame = parsed.data
        if (frame.kind === 'ping') {
          channel.send({ kind: 'pong', ts: frame.ts })
          return
        }
        if (frame.kind === 'pong') return

        try {
          switch (frame.kind) {
            case 'sync.hello':
              channel.close('unexpected_sync_hello')
              finish(new Error('Unexpected sync.hello from Hub'))
              return

            case 'sync.baseline_chunk':
              this.opts.mirror.applyBaselineChunk(frame.atSeq, frame.index, frame.part)
              this.emitFrame(frame)
              return

            case 'sync.baseline_end': {
              this.opts.mirror.finishBaseline(frame.atSeq, frame.totalChunks)
              const roomName = this.opts.mirror.getRoom()?.name
              if (roomName && this.opts.registry.get(this.roomId)) {
                this.opts.registry.update(this.roomId, { roomName })
              }
              this.emitFrame(frame)
              return
            }

            case 'sync.catchup_done':
              if (this.opts.mirror.lastAppliedSeq !== frame.headSeq) {
                throw new MirrorSeqGapError(this.opts.mirror.lastAppliedSeq, frame.headSeq)
              }
              caughtUp = true
              this.view.set(this.buildViewFromMirror())
              this.setConnection('connected')
              this.emitFrame(frame)
              onLive()
              return

            case 'evt': {
              this.opts.mirror.applyEvent(frame.seq, frame.event)
              // If Hub marked our own node `revoked`, stop reconnecting immediately!
              if (
                frame.event.type === 'node.upserted'
                && frame.event.node.nodeId === this.localNodeId
                && frame.event.node.status === 'revoked'
              ) {
                this.terminalStopped = true
                this.lastError = 'NODE_REVOKED: Node access has been revoked'
                if (this.opts.registry.get(this.roomId)) {
                  this.opts.registry.update(this.roomId, { autoConnect: false })
                }
                this.setConnection('idle')
                channel.close('self_revoked')
                finish()
                return
              }
              if (frame.event.type === 'room.updated' && this.opts.registry.get(this.roomId)) {
                this.opts.registry.update(this.roomId, { roomName: frame.event.room.name })
              }
              if (caughtUp) {
                this.view.set(this.buildViewFromMirror())
                this.summary.set(this.buildSummary())
              }
              this.emitFrame(frame)
              return
            }

            case 'ephemeral': {
              const st = frame.state
              if (st.type === 'presence') {
                this.onlineNodeIds.clear()
                for (const id of st.onlineNodeIds) this.onlineNodeIds.add(id)
              } else if (st.type === 'door_token.rotated') {
                if (this.opts.registry.get(this.roomId)) {
                  this.opts.registry.update(this.roomId, { relayDoorToken: st.relayDoorToken })
                }
              } else if (st.type === 'agent.activity') {
                if (st.phase === 'idle') this.agentActivities.delete(st.actorId)
                else this.agentActivities.set(st.actorId, st)
              }
              if (caughtUp) {
                this.view.set(this.buildViewFromMirror())
              }
              this.emitFrame(frame)
              return
            }

            case 'wake':
              this.emitFrame(frame)
              for (const cb of [...this.wakeListeners]) {
                cb(frame.wake)
              }
              return

            case 'ack':
            case 'err': {
              const pending = this.pendingCommands.get(frame.reqId)
              if (pending) {
                clearTimeout(pending.timer)
                this.pendingCommands.delete(frame.reqId)
                pending.resolve(frame)
              }
              return
            }
          }
        } catch (err) {
          if (err instanceof MirrorSeqGapError || err instanceof MirrorBaselineError) {
            channel.close('seq_gap_reconnect')
            finish(err)
            return
          }
          channel.close('frame_handler_error')
          finish(err instanceof Error ? err : new Error(String(err)))
        }
      })

      const offClose = channel.onClose((reason) => {
        finish(new Error(`Channel closed: ${reason}`))
      })

      channel.send({
        kind: 'sync.hello',
        lastAppliedSeq: this.opts.mirror.lastAppliedSeq,
      })
    })
  }

  private setConnection(state: RoomConnectionState): void {
    this.connection.set(state)
    this.summary.set(this.buildSummary())
  }

  private failAllPendingCommands(reason: string): void {
    for (const [, p] of this.pendingCommands) {
      clearTimeout(p.timer)
      p.resolve({
        kind: 'err',
        reqId: p.reqId,
        code: 'FORBIDDEN',
        message: `room is offline (${reason}); your command was not completed`,
      })
    }
    this.pendingCommands.clear()
  }

  private emitFrame(frame: SyncFrame | PushFrame): void {
    for (const cb of [...this.frameListeners]) {
      cb(frame)
    }
  }

  private buildViewFromMirror(): RoomView {
    return {
      room: this.opts.mirror.getRoom(),
      nodes: this.opts.mirror.listNodes(),
      actors: this.opts.mirror.listActors(),
      channels: this.opts.mirror.listChannels(),
      threads: this.opts.mirror.listThreads(),
      tasks: this.opts.mirror.listTasks(),
      taskDeps: this.opts.mirror.listTaskDeps(),
      memoryDocs: this.opts.mirror.listMemoryDocs(),
      onlineNodeIds: [...this.onlineNodeIds],
      agentActivities: [...this.agentActivities.values()],
      lastAppliedSeq: this.opts.mirror.lastAppliedSeq,
    }
  }

  private buildSummary(): LocalRoomSummary {
    const reg = this.opts.registry.get(this.roomId)
    const lastReadSeq = reg?.lastReadSeq ?? 0
    const localActors = this.opts.mirror.listActors().filter(a => a.nodeId === this.localNodeId)
    const localActorIds = localActors.map(a => a.actorId)
    const localHandles = localActors.map(a => a.handle)

    const roomName = this.opts.mirror.getRoom()?.name ?? reg?.roomName ?? this.roomId
    return {
      roomId: this.roomId,
      roomName,
      role: 'member',
      mode: reg?.mode ?? this.pendingInvite?.mode ?? 'direct',
      connection: this.connection.current,
      unreadCount: this.opts.mirror.countUnread(lastReadSeq, localActorIds),
      mentionCount: this.opts.mirror.countMentions(lastReadSeq, localHandles, localActorIds),
      pendingPairings: [],
      ...(this.localSas === undefined ? {} : { localSas: this.localSas }),
      ...(this.lastError === undefined ? {} : { lastError: this.lastError }),
    }
  }
}
