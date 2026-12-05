import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import {
  BrowserUpstreamFrameSchema,
  redactInviteSecret,
  type ActorView,
  type BaselinePart,
  type BrowserDownstreamFrame,
  type BrowserUpstreamFrame,
  type LocalRoomSummary,
  type RoomId,
} from 'openpals-protocol'
import { isOwnerPeer } from '../compat.js'
import type { RoomManager } from '../node/room-manager.js'
import type { RoomNode } from '../node/room-node.js'

interface ClientConnState {
  readonly ws: WebSocket
  activeRoomId: RoomId | null
  unsubActiveRoom: (() => void) | undefined
  readonly streamUnsubs: Map<string, () => void>
}

function isLoopbackRemoteAddress(addr: string | undefined): boolean {
  if (!addr) return false
  return addr === '::1' || addr.startsWith('127.') || addr.startsWith('::ffff:127.')
}

function isTrustedLoopbackUpgrade(req: IncomingMessage | undefined): boolean {
  if (!req || !isLoopbackRemoteAddress(req.socket?.remoteAddress)) {
    return false
  }
  const origin = req.headers?.origin
  if (typeof origin === 'string' && origin.length > 0) {
    if (origin === 'dsh-app://app') return true
    try {
      const parsed = new URL(origin)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return false
      }
      const host = parsed.hostname.toLowerCase()
      return host === 'localhost' || host === '::1' || host === '[::1]' || host.startsWith('127.')
    } catch {
      return false
    }
  }
  return true
}

/**
 * Local owner-only multiplexed browser channel on `/openpals/ws` (L1 §5.4, L2 §2.10):
 * - Enforces `isOwnerPeer(peer)` on HTTP upgrade (`403 Forbidden` otherwise).
 * - On legacy DSH `0.2.2-rc.x` hosts where `registerUpgrade` omits `peer`, allows only loopback
 *   upgrades from trusted local origins (`dsh-app://app` or loopback HTTP/HTTPS).
 * - Sends `registry.snapshot` on open, `registry.updated` / `bindings.updated` on changes,
 *   and streams `room.sync` + `room.push` ONLY for the client's `activeRoomId`.
 * - Enforces strict `room.cmd` security: local human `actorId` only, strips `causeSeqs`, rejects `wake.ack`.
 */
export class BrowserChannel {
  private readonly wss: WebSocketServer
  private readonly clients = new Set<ClientConnState>()
  private prevRoomSummaries = new Map<RoomId, LocalRoomSummary>()
  private readonly offRooms: () => void
  private readonly offBindings: () => void
  private readonly offMounts: () => void
  private readonly offExecutions: () => void
  private offApprovals: (() => void) | undefined
  private closed = false

  constructor(private readonly manager: RoomManager) {
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: 4 * 1024 * 1024,
    })

    for (const r of manager.rooms.current) {
      this.prevRoomSummaries.set(r.roomId, r)
    }

    this.offRooms = manager.rooms.subscribe((nextRooms) => {
      if (this.closed) return
      const nextMap = new Map<RoomId, LocalRoomSummary>(nextRooms.map(r => [r.roomId, r]))
      let removedAny = false
      for (const oldId of this.prevRoomSummaries.keys()) {
        if (!nextMap.has(oldId)) {
          removedAny = true
          break
        }
      }

      if (removedAny) {
        this.prevRoomSummaries = nextMap
        void this.manager.listAgentPresets().then((agentPresets) => {
          if (this.closed) return
          this.broadcast({
            kind: 'registry.snapshot',
            localNodeId: this.manager.identity.nodeId,
            rooms: [...nextRooms],
            bindings: [...this.manager.bindings.current],
            localWorkspaces: this.manager.listLocalWorkspaces(),
            agentPresets,
          })
        })
        return
      }

      for (const room of nextRooms) {
        const prev = this.prevRoomSummaries.get(room.roomId)
        if (!prev || JSON.stringify(prev) !== JSON.stringify(room)) {
          this.broadcast({ kind: 'registry.updated', room })
        }
      }
      this.prevRoomSummaries = nextMap
    })

    this.offBindings = manager.bindings.subscribe((nextBindings) => {
      if (this.closed) return
      this.broadcast({
        kind: 'bindings.updated',
        bindings: [...nextBindings],
      })
    })

    this.offMounts = manager.mounts.subscribe((nextMounts) => {
      if (this.closed) return
      this.broadcast({
        kind: 'mounts.updated',
        mounts: [...nextMounts],
      })
    })

    this.offExecutions = manager.executions.subscribe((nextExecutions) => {
      if (this.closed) return
      this.broadcast({
        kind: 'executions.updated',
        executions: [...nextExecutions],
      })
    })
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, peer: unknown): void {
    if (this.closed) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 12\r\n\r\nshutting down')
      socket.destroy()
      return
    }
    const authorized = peer !== undefined
      ? isOwnerPeer(peer as Parameters<typeof isOwnerPeer>[0])
      : isTrustedLoopbackUpgrade(req)
    if (!authorized) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 9\r\n\r\nforbidden')
      socket.destroy()
      return
    }
    this.wss.handleUpgrade(req, socket, head, ws => this.attach(ws))
  }

  attach(ws: WebSocket): void {
    if (this.closed) {
      ws.close(1001, 'channel_closed')
      return
    }
    const state: ClientConnState = {
      ws,
      activeRoomId: null,
      unsubActiveRoom: undefined,
      streamUnsubs: new Map(),
    }
    this.clients.add(state)
    this.syncApprovalSubscription()

    this.send(ws, {
      kind: 'registry.snapshot',
      localNodeId: this.manager.identity.nodeId,
      rooms: [...this.manager.rooms.current],
      bindings: [...this.manager.bindings.current],
      localWorkspaces: this.manager.listLocalWorkspaces(),
      mounts: [...this.manager.mounts.current],
      executions: [...this.manager.executions.current],
      approvals: this.manager.listPendingApprovals(),
    })
    void this.manager.listAgentPresets().then((agentPresets) => {
      if (this.closed || !this.clients.has(state)) return
      this.send(ws, {
        kind: 'registry.snapshot',
        localNodeId: this.manager.identity.nodeId,
        rooms: [...this.manager.rooms.current],
        bindings: [...this.manager.bindings.current],
        localWorkspaces: this.manager.listLocalWorkspaces(),
        agentPresets,
        mounts: [...this.manager.mounts.current],
        executions: [...this.manager.executions.current],
        approvals: this.manager.listPendingApprovals(),
      })
    })

    ws.on('message', (raw) => {
      if (this.closed) return
      let json: unknown
      try {
        const text = typeof raw === 'string' ? raw : Buffer.from(raw as ArrayBuffer).toString('utf8')
        json = JSON.parse(text)
      } catch {
        return
      }
      const parsed = BrowserUpstreamFrameSchema.safeParse(json)
      if (!parsed.success) {
        // If message carried a string `reqId`, surface structured validation error back to caller
        if (typeof json === 'object' && json !== null && typeof (json as { reqId?: unknown }).reqId === 'string') {
          this.send(ws, {
            kind: 'registry.result',
            reqId: (json as { reqId: string }).reqId,
            ok: false,
            error: redactInviteSecret(parsed.error.issues[0]?.message ?? 'Invalid browser frame'),
          })
        }
        return
      }
      void this.handleUpstream(state, parsed.data)
    })

    ws.on('close', () => {
      this.detach(state)
    })
    ws.on('error', () => {
      this.detach(state)
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.offRooms()
    this.offBindings()
    this.offMounts()
    this.offExecutions()
    this.offApprovals?.()
    this.offApprovals = undefined
    for (const state of [...this.clients]) {
      this.detach(state)
      try {
        state.ws.close(1001, 'shutdown')
      } catch {
        state.ws.terminate()
      }
    }
    this.wss.close()
  }

  private detach(state: ClientConnState): void {
    if (!this.clients.delete(state)) return
    state.unsubActiveRoom?.()
    state.unsubActiveRoom = undefined
    state.activeRoomId = null
    for (const unsub of state.streamUnsubs.values()) {
      unsub()
    }
    state.streamUnsubs.clear()
    this.syncApprovalSubscription()
  }

  private syncApprovalSubscription(): void {
    if (this.clients.size > 0 && !this.offApprovals && !this.closed) {
      this.offApprovals = this.manager.subscribeApprovals((ev) => {
        if (this.closed) return
        if (ev.kind === 'requested') {
          this.broadcast({ kind: 'approval.requested', approval: ev.approval })
        } else {
          this.broadcast({ kind: 'approval.resolved', approvalId: ev.approvalId, decision: ev.decision })
        }
      })
    } else if (this.clients.size === 0 && this.offApprovals) {
      this.offApprovals()
      this.offApprovals = undefined
    }
  }

  private async handleUpstream(state: ClientConnState, frame: BrowserUpstreamFrame): Promise<void> {
    const { ws } = state
    switch (frame.kind) {
      case 'room.set_active': {
        state.unsubActiveRoom?.()
        state.unsubActiveRoom = undefined
        state.activeRoomId = frame.roomId
        if (frame.roomId !== null) {
          const node = this.manager.getRoomNode(frame.roomId)
          if (node) {
            const initialAtSeq = node.view.current.lastAppliedSeq
            this.pushInitialRoomState(ws, frame.roomId, node)
            const targetRoomId = frame.roomId
            let sawBaselineStart = false
            state.unsubActiveRoom = this.manager.subscribe(targetRoomId, (subFrame) => {
              if (state.activeRoomId !== targetRoomId) return
              if (subFrame.kind === 'sync.hello') {
                return
              }
              if (subFrame.kind === 'sync.baseline_chunk') {
                if (subFrame.index === 0) {
                  sawBaselineStart = true
                }
                if (sawBaselineStart) {
                  this.send(ws, { kind: 'room.sync', roomId: targetRoomId, payload: subFrame })
                }
                return
              }
              if (subFrame.kind === 'sync.baseline_end') {
                if (sawBaselineStart) {
                  this.send(ws, { kind: 'room.sync', roomId: targetRoomId, payload: subFrame })
                }
                return
              }
              if (subFrame.kind === 'sync.catchup_done') {
                if (!sawBaselineStart && node.view.current.lastAppliedSeq > initialAtSeq) {
                  // Subscription attached mid-baseline or mid-catchup; push a fresh full snapshot now that node caught up!
                  this.pushInitialRoomState(ws, targetRoomId, node)
                } else {
                  this.send(ws, { kind: 'room.sync', roomId: targetRoomId, payload: subFrame })
                }
                sawBaselineStart = false
                return
              }
              this.send(ws, { kind: 'room.push', roomId: targetRoomId, payload: subFrame })
            })
          } else {
            const offlineSnap = this.manager.readStoppedRoomSnapshot(frame.roomId)
            if (offlineSnap) {
              this.pushBaselineParts(ws, frame.roomId, offlineSnap.atSeq, offlineSnap.parts, [], [])
            }
          }
        }
        return
      }

      case 'room.mark_read': {
        this.manager.markRoomRead(frame.roomId, frame.upToSeq)
        return
      }

      case 'room.cmd': {
        const { roomId, frame: cmd } = frame
        // 1. Reject `wake.ack` from browser (only `AgentBridge` may ack wakes, L2 §2.10)
        if (cmd.action.type === 'wake.ack') {
          this.send(ws, {
            kind: 'room.cmd_result',
            roomId,
            result: {
              kind: 'err',
              reqId: cmd.reqId,
              code: 'FORBIDDEN',
              message: 'Browser clients are not permitted to send wake.ack',
            },
          })
          return
        }

        const node = this.manager.getRoomNode(roomId)
        if (!node) {
          this.send(ws, {
            kind: 'room.cmd_result',
            roomId,
            result: {
              kind: 'err',
              reqId: cmd.reqId,
              code: 'FORBIDDEN',
              message: `Room ${roomId} is not active`,
            },
          })
          return
        }

        // 2. Verify `cmd.actorId` belongs strictly to the local human actor in `roomId` (L2 §2.10)
        const localHuman = this.findLocalHuman(node)
        if (!localHuman || cmd.actorId !== localHuman.actorId) {
          this.send(ws, {
            kind: 'room.cmd_result',
            roomId,
            result: {
              kind: 'err',
              reqId: cmd.reqId,
              code: 'FORBIDDEN',
              message: 'Browser commands must use the local human actorId',
            },
          })
          return
        }

        // 3. Unconditionally drop `cmd.causeSeqs` so human browser actions always reset causal hop to 0!
        const result = await node.send(localHuman.actorId, cmd.action, { reqId: cmd.reqId })
        this.send(ws, { kind: 'room.cmd_result', roomId, result })
        return
      }

      case 'registry.host_open':
        await this.replyRegistry(ws, frame.reqId, async () =>
          await this.manager.hostRoom({
            name: frame.name,
            mode: frame.mode,
            ...(frame.relayUrl ? { relayUrl: frame.relayUrl } : {}),
          }),
        )
        return

      case 'registry.member_join':
        await this.replyRegistry(ws, frame.reqId, async () =>
          await this.manager.joinRoom({
            inviteUri: frame.inviteUri,
            ...(frame.displayName ? { displayName: frame.displayName } : {}),
          }),
        )
        return

      case 'registry.room_leave_or_stop':
        await this.replyRegistry(ws, frame.reqId, async () => {
          if (state.activeRoomId === frame.roomId) {
            state.unsubActiveRoom?.()
            state.unsubActiveRoom = undefined
            state.activeRoomId = null
          }
          await this.manager.leaveOrStop(frame.roomId)
          return {}
        })
        return

      case 'registry.invite_create':
        await this.replyRegistry(ws, frame.reqId, async () => {
          return await this.manager.createInviteWithMeta(frame.roomId, {
            ...(frame.maxUses === undefined ? {} : { maxUses: frame.maxUses }),
            ...(frame.ttlHours === undefined ? {} : { ttlHours: frame.ttlHours }),
          })
        })
        return

      case 'registry.invite_status':
        await this.replyRegistry(ws, frame.reqId, async () => {
          return { status: this.manager.getInviteStatus(frame.roomId) }
        })
        return

      case 'registry.invite_revoke':
        await this.replyRegistry(ws, frame.reqId, async () => {
          await this.manager.revokeInvites(frame.roomId, {
            ...(frame.rotatePsk === undefined ? {} : { rotatePsk: frame.rotatePsk }),
          })
          return {}
        })
        return

      case 'registry.node_kick':
        await this.replyRegistry(ws, frame.reqId, async () => {
          await this.manager.kickNode(frame.roomId, frame.nodeId)
          return {}
        })
        return

      case 'registry.bind_local_agent':
        await this.replyRegistry(ws, frame.reqId, async () => {
          const binding = await this.manager.bindAgent({
            roomId: frame.roomId,
            handle: frame.handle,
            displayName: frame.displayName,
            roleSummary: frame.roleSummary,
            ...(frame.workspacePath === undefined ? {} : { workspacePath: frame.workspacePath }),
            ...(frame.allowedRepoKeys === undefined ? {} : { allowedRepoKeys: frame.allowedRepoKeys }),
            ...(frame.agentPreset === undefined ? {} : { agentPreset: frame.agentPreset }),
            ...(frame.dailyTokenLimit === undefined ? {} : { dailyTokenLimit: frame.dailyTokenLimit }),
          })
          return { binding }
        })
        return

      case 'registry.unbind_local_agent':
        await this.replyRegistry(ws, frame.reqId, async () => {
          await this.manager.unbindAgent(frame.roomId, frame.actorId)
          return {}
        })
        return

      case 'registry.ensure_agent_session':
        await this.replyRegistry(ws, frame.reqId, async () => {
          const { sessionId } = await this.manager.ensureAgentSession(frame.roomId, frame.actorId)
          return { sessionId: String(sessionId) }
        })
        return

      case 'registry.list_workspaces':
        await this.replyRegistry(ws, frame.reqId, async () => ({
          workspaces: this.manager.listLocalWorkspaces(),
        }))
        return

      case 'mount.upsert':
        await this.replyRegistry(ws, frame.reqId, async () => {
          const mount = this.manager.upsertRepoMount({
            roomId: frame.roomId,
            repoKey: frame.repoKey,
            localPath: frame.localPath,
            ...(frame.isolationMode === undefined ? {} : { isolationMode: frame.isolationMode }),
            ...(frame.setupCommand === undefined ? {} : { setupCommand: frame.setupCommand }),
            ...(frame.copyFiles === undefined ? {} : { copyFiles: frame.copyFiles }),
            ...(frame.allowLobbyWrite === undefined ? {} : { allowLobbyWrite: frame.allowLobbyWrite }),
          })
          return { mount }
        })
        return

      case 'mount.remove':
        await this.replyRegistry(ws, frame.reqId, async () => ({
          removed: this.manager.removeRepoMount(frame.roomId, frame.repoKey),
        }))
        return

      case 'agent.get_detail':
        await this.replyRegistry(ws, frame.reqId, async () => ({
          detail: this.manager.getAgentDetail(frame.roomId, frame.actorId),
        }))
        return

      case 'agent.update_config':
        await this.replyRegistry(ws, frame.reqId, async () => ({
          detail: await this.manager.updateAgentConfig(frame.roomId, frame.actorId, frame.patch),
        }))
        return

      case 'agent.memory_write':
        await this.replyRegistry(ws, frame.reqId, async () =>
          this.manager.writeAgentMemory(frame.roomId, frame.actorId, frame.contentMd),
        )
        return

      case 'approval.decide':
        await this.replyRegistry(ws, frame.reqId, async () => {
          const resolved = this.manager.resolveApproval(frame.approvalId, frame.decision, frame.reason)
          if (!resolved) throw new Error(`Pending approval "${frame.approvalId}" not found or already resolved`)
          return { resolved: true }
        })
        return

      case 'execution.stop_turn':
        await this.replyRegistry(ws, frame.reqId, async () => ({
          stopped: this.manager.stopExecutionTurn(frame.runId),
        }))
        return

      case 'execution.reset_session':
        await this.replyRegistry(ws, frame.reqId, async () => {
          const run = this.manager.resetExecutionSession(frame.runId)
          if (!run) throw new Error(`Execution run "${frame.runId}" not found`)
          return { run }
        })
        return

      case 'execution.cleanup_worktree':
        await this.replyRegistry(ws, frame.reqId, async () => {
          return await this.manager.cleanupExecutionWorktree(frame.runId, frame.force)
        })
        return

      case 'execution.get_diff':
        await this.replyRegistry(ws, frame.reqId, async () => {
          return await this.manager.getExecutionDiff(frame.runId)
        })
        return

      case 'execution.subscribe': {
        if (state.streamUnsubs.has(frame.runId)) return
        for (const ev of this.manager.getExecutionStreamHistory(frame.runId)) {
          this.send(ws, { kind: 'execution.stream', runId: frame.runId, event: ev })
        }
        const unsub = this.manager.subscribeExecutionStream(frame.runId, (ev) => {
          if (this.closed || !this.clients.has(state)) return
          this.send(ws, { kind: 'execution.stream', runId: frame.runId, event: ev })
        })
        state.streamUnsubs.set(frame.runId, unsub)
        return
      }

      case 'execution.unsubscribe': {
        const unsub = state.streamUnsubs.get(frame.runId)
        if (unsub) {
          state.streamUnsubs.delete(frame.runId)
          unsub()
        }
        return
      }
    }
  }

  private pushInitialRoomState(ws: WebSocket, roomId: RoomId, node: RoomNode): void {
    const view = node.view.current
    const atSeq = view.lastAppliedSeq
    const parts: BaselinePart[] = []

    if (view.room) {
      parts.push({
        type: 'room',
        room: view.room,
        nodes: [...view.nodes],
        actors: [...view.actors],
      })
    }
    parts.push({
      type: 'channels',
      channels: [...view.channels],
      threads: [...view.threads],
    })
    for (const ch of view.channels) {
      const page = node.readLocalMessages({ channelId: ch.channelId, limit: 50 })
      if (page.messages.length > 0) {
        parts.push({
          type: 'messages',
          channelId: ch.channelId,
          messages: [...page.messages],
        })
      }
    }
    parts.push({
      type: 'tasks',
      tasks: [...view.tasks],
      deps: [...view.taskDeps],
    })
    parts.push({
      type: 'memory',
      docs: [...view.memoryDocs],
    })

    this.pushBaselineParts(ws, roomId, atSeq, parts, view.onlineNodeIds, view.agentActivities)
  }

  private pushBaselineParts(
    ws: WebSocket,
    roomId: RoomId,
    atSeq: number,
    parts: readonly BaselinePart[],
    onlineNodeIds: readonly string[],
    agentActivities: RoomNode['view']['current']['agentActivities'],
  ): void {
    parts.forEach((part, index) => {
      this.send(ws, {
        kind: 'room.sync',
        roomId,
        payload: {
          kind: 'sync.baseline_chunk',
          atSeq,
          index,
          part,
        },
      })
    })
    this.send(ws, {
      kind: 'room.sync',
      roomId,
      payload: {
        kind: 'sync.baseline_end',
        atSeq,
        totalChunks: parts.length,
      },
    })
    this.send(ws, {
      kind: 'room.sync',
      roomId,
      payload: {
        kind: 'sync.catchup_done',
        headSeq: atSeq,
      },
    })

    // Send live presence & active agent ephemeral states
    this.send(ws, {
      kind: 'room.push',
      roomId,
      payload: {
        kind: 'ephemeral',
        state: {
          type: 'presence',
          onlineNodeIds: [...onlineNodeIds] as never,
        },
      },
    })
    for (const act of agentActivities) {
      this.send(ws, {
        kind: 'room.push',
        roomId,
        payload: {
          kind: 'ephemeral',
          state: act,
        },
      })
    }
  }

  private findLocalHuman(node: RoomNode): ActorView | undefined {
    return node.view.current.actors.find(a => a.nodeId === node.localNodeId && a.kind === 'human')
  }

  private async replyRegistry(ws: WebSocket, reqId: string, run: () => Promise<unknown>): Promise<void> {
    try {
      const data = await run()
      this.send(ws, { kind: 'registry.result', reqId, ok: true, data })
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err)
      this.send(ws, {
        kind: 'registry.result',
        reqId,
        ok: false,
        error: redactInviteSecret(rawMsg).slice(0, 1000),
      })
    }
  }

  private broadcast(frame: BrowserDownstreamFrame): void {
    const encoded = JSON.stringify(frame)
    for (const c of this.clients) {
      if (c.ws.readyState === WebSocket.OPEN) {
        c.ws.send(encoded)
      }
    }
  }

  private send(ws: WebSocket, frame: BrowserDownstreamFrame): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(frame))
    }
  }
}
