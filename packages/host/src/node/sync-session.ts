import {
  base64UrlToBytes,
  type AuthDecision,
  type NodeId,
  type PendingPairingView,
  type RoomId,
} from '@dsh-multiplayer/protocol'
import { computePublicKeyFingerprint, type HostedRoomSecurity } from '@dsh-multiplayer/protocol/node'
import { PAIRING_TTL_MS } from '../hub/auth.js'
import type { RoomHub } from '../hub/room-hub.js'
import type { HubWorkerSupervisor, RoomWorkerHandler } from '../hub-worker/supervisor.js'
import type { WorkerToMain } from '../hub-worker/worker-entry.js'

const CATCHUP_BATCH_LIMIT = 500

interface ConnSyncState {
  readonly connKey: string
  readonly nodeId: NodeId
  phase: 'authenticated' | 'live'
}

interface PendingPairingConn {
  readonly connKey: string
  readonly nodeId: NodeId
  readonly displayName: string
  readonly sas: string
  readonly expiresAt: number
  readonly publicKeyFp?: string
}

/**
 * Captain main-thread connection sync state machine per hosted room (L1 §5.1–§5.2, L2 §2.4):
 * - Coordinates `Authenticated -> SendingBaseline / CatchingUp -> Live` with ZERO `await` gaps
 *   so events are neither missed nor duplicated across the catchup-to-live handoff.
 * - Broadcasts live `evt` & `ephemeral` frames, routes `wake` frames only to the owning `nodeId`,
 *   and detaches kicked nodes BEFORE broadcasting `door_token.rotated`.
 */
export class HubSyncCoordinator implements RoomWorkerHandler {
  readonly roomId: RoomId
  private readonly conns = new Map<string, ConnSyncState>()
  private readonly liveConns = new Map<string, NodeId>()
  private readonly pendingPairings = new Map<NodeId, PendingPairingConn>()
  private readonly pairingListeners = new Set<(list: PendingPairingView[]) => void>()
  private readonly offHubCommitted: () => void
  private closed = false

  constructor(
    private readonly hub: RoomHub,
    private readonly supervisor: HubWorkerSupervisor,
    security: HostedRoomSecurity,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.roomId = hub.roomMeta.roomId
    if (security.roomId !== this.roomId) {
      throw new Error(`Security roomId ${security.roomId} does not match Hub roomId ${this.roomId}`)
    }

    this.offHubCommitted = this.hub.onCommitted((batch) => {
      if (this.closed || this.liveConns.size === 0) return
      const allLiveKeys = [...this.liveConns.keys()]

      for (const item of batch.events) {
        this.supervisor.sendFrame(allLiveKeys, {
          kind: 'evt',
          seq: item.seq,
          event: item.event,
        })
      }

      for (const eph of batch.ephemerals ?? []) {
        this.supervisor.sendFrame(allLiveKeys, eph)
      }

      for (const wake of batch.wakes) {
        const ownerNodeId = this.hub.actorNodeId(wake.targetActorId)
        if (!ownerNodeId) continue
        const ownerKeys: string[] = []
        for (const [key, nid] of this.liveConns) {
          if (nid === ownerNodeId) ownerKeys.push(key)
        }
        if (ownerKeys.length > 0) {
          this.supervisor.sendFrame(ownerKeys, { kind: 'wake', wake })
        }
      }
    })

    this.supervisor.registerRoom(security, this)
  }

  listPendingPairings(): PendingPairingView[] {
    const nowMs = this.now()
    let changed = false
    for (const [nodeId, entry] of this.pendingPairings) {
      if (entry.expiresAt <= nowMs) {
        this.pendingPairings.delete(nodeId)
        changed = true
      }
    }
    if (changed) {
      this.emitPendingPairings()
    }
    return [...this.pendingPairings.values()].map(p => ({
      nodeId: p.nodeId,
      displayName: p.displayName,
      sas: p.sas,
      expiresAt: p.expiresAt,
      ...(p.publicKeyFp === undefined ? {} : { publicKeyFp: p.publicKeyFp }),
    }))
  }

  onPendingPairingsChanged(listener: (list: PendingPairingView[]) => void): () => void {
    this.pairingListeners.add(listener)
    return () => {
      this.pairingListeners.delete(listener)
    }
  }

  decidePairing(nodeId: NodeId, approve: boolean): AuthDecision {
    const pending = this.pendingPairings.get(nodeId)
    if (pending) {
      this.pendingPairings.delete(nodeId)
      this.emitPendingPairings()
    }
    const decision = this.hub.decidePairing(nodeId, approve)
    if (pending) {
      if (decision.kind === 'accepted') {
        this.conns.set(pending.connKey, {
          connKey: pending.connKey,
          nodeId,
          phase: 'authenticated',
        })
      }
      this.supervisor.sendAuthResult(pending.connKey, decision)
    }
    return decision
  }

  /**
   * Kick `nodeId`: detach and close all of `nodeId`'s sockets FIRST so the kicked peer NEVER
   * receives the rotated `relayDoorToken` broadcast emitted by `hub.kickNode`!
   */
  kickNode(nodeId: NodeId): { ok: boolean; newRelayDoorToken: string } {
    if (nodeId === this.hub.roomMeta.captainNodeId) {
      return { ok: false, newRelayDoorToken: this.hub.relayDoorToken }
    }

    const pending = this.pendingPairings.get(nodeId)
    if (pending) {
      this.pendingPairings.delete(nodeId)
      this.emitPendingPairings()
      this.supervisor.kickConnection(pending.connKey, 'node_kicked')
    }

    const targetKeys: string[] = []
    for (const [connKey, state] of this.conns) {
      if (state.nodeId === nodeId) {
        targetKeys.push(connKey)
        this.conns.delete(connKey)
        this.liveConns.delete(connKey)
      }
    }
    for (const connKey of targetKeys) {
      this.supervisor.kickConnection(connKey, 'node_revoked')
    }

    return this.hub.kickNode(nodeId)
  }

  updateSecurity(security: HostedRoomSecurity): void {
    this.supervisor.updateRoomSecurity(security)
  }

  // ---------------------------------------------------------------------------
  // RoomWorkerHandler callbacks from `HubWorkerSupervisor`
  // ---------------------------------------------------------------------------

  onAuth(msg: Extract<WorkerToMain, { t: 'auth' }>): void {
    if (this.closed) return
    const decision = this.hub.authenticate(msg.req)
    if (decision.kind === 'accepted') {
      this.conns.set(msg.connKey, {
        connKey: msg.connKey,
        nodeId: msg.req.nodeId,
        phase: 'authenticated',
      })
      this.supervisor.sendAuthResult(msg.connKey, decision)
      return
    }

    if (decision.kind === 'pairing') {
      const prev = this.pendingPairings.get(msg.req.nodeId)
      if (prev) {
        this.pendingPairings.delete(msg.req.nodeId)
        this.supervisor.kickConnection(prev.connKey, 'superseded_pairing_request')
      }
      let publicKeyFp: string | undefined
      try {
        publicKeyFp = computePublicKeyFingerprint(base64UrlToBytes(msg.req.publicKeyB64))
      } catch {
        publicKeyFp = undefined
      }
      this.pendingPairings.set(msg.req.nodeId, {
        connKey: msg.connKey,
        nodeId: msg.req.nodeId,
        displayName: msg.req.displayName,
        sas: msg.sas ?? '000000',
        expiresAt: this.now() + PAIRING_TTL_MS,
        ...(publicKeyFp === undefined ? {} : { publicKeyFp }),
      })
      this.supervisor.sendAuthResult(msg.connKey, decision)
      this.emitPendingPairings()
      return
    }

    this.supervisor.sendAuthResult(msg.connKey, decision)
  }

  onFrame(msg: Extract<WorkerToMain, { t: 'frame' }>): void {
    if (this.closed) return
    const state = this.conns.get(msg.connKey)
    if (!state) {
      this.supervisor.kickConnection(msg.connKey, 'unknown_connection')
      return
    }

    const { frame } = msg
    if (frame.kind === 'sync.hello') {
      if (state.phase !== 'authenticated') {
        this.supervisor.kickConnection(msg.connKey, 'duplicate_sync_hello')
        return
      }
      this.handleSyncHelloSynchronous(state, frame.lastAppliedSeq)
      return
    }

    if (frame.kind === 'sync.baseline_chunk' || frame.kind === 'sync.baseline_end' || frame.kind === 'sync.catchup_done') {
      this.supervisor.kickConnection(msg.connKey, 'unexpected_client_sync_frame')
      return
    }

    if (state.phase !== 'live') {
      this.supervisor.kickConnection(msg.connKey, 'command_before_live')
      return
    }

    if (frame.kind === 'ephemeral') {
      this.hub.acceptEphemeral(state.nodeId, frame)
      return
    }

    // `frame.kind === 'cmd'`
    const result = this.hub.execute(state.nodeId, frame)
    this.supervisor.sendFrame([msg.connKey], result)
  }

  onClosed(msg: Extract<WorkerToMain, { t: 'closed' }>): void {
    if (this.closed) return
    for (const [nodeId, p] of this.pendingPairings) {
      if (p.connKey === msg.connKey) {
        this.pendingPairings.delete(nodeId)
        this.emitPendingPairings()
      }
    }

    const state = this.conns.get(msg.connKey)
    if (!state) return
    this.conns.delete(msg.connKey)
    const wasLive = this.liveConns.delete(msg.connKey)

    if (wasLive && state.nodeId !== this.hub.roomMeta.captainNodeId) {
      let stillConnected = false
      for (const nid of this.liveConns.values()) {
        if (nid === state.nodeId) {
          stillConnected = true
          break
        }
      }
      if (!stillConnected) {
        this.hub.setNodeOnline(state.nodeId, false)
      }
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.offHubCommitted()
    this.supervisor.unregisterRoom(this.roomId)
    this.conns.clear()
    this.liveConns.clear()
    this.pendingPairings.clear()
    this.pairingListeners.clear()
  }

  /**
   * L1 §5.1 atomic synchronous transition:
   * `Authenticated -> [SendingBaseline] -> CatchingUp -> Live` in ONE synchronous turn (ZERO `await`)!
   */
  private handleSyncHelloSynchronous(state: ConnSyncState, lastAppliedSeq: number): void {
    const connTarget = [state.connKey]
    const headSeq = this.hub.headSeq()
    const minSeq = this.hub.minRetainedSeq()

    const needsBaseline = lastAppliedSeq === 0
      || lastAppliedSeq > headSeq
      || (minSeq > 0 && lastAppliedSeq < minSeq - 1)

    let cursor = lastAppliedSeq
    if (needsBaseline) {
      const snap = this.hub.baseline()
      snap.parts.forEach((part, index) => {
        this.supervisor.sendFrame(connTarget, {
          kind: 'sync.baseline_chunk',
          atSeq: snap.atSeq,
          index,
          part,
        })
      })
      this.supervisor.sendFrame(connTarget, {
        kind: 'sync.baseline_end',
        atSeq: snap.atSeq,
        totalChunks: snap.parts.length,
      })
      cursor = snap.atSeq
    }

    // Drain `(cursor, head]` synchronously
    while (true) {
      const batch = this.hub.eventsAfter(cursor, CATCHUP_BATCH_LIMIT)
      if (batch.length === 0) break
      for (const item of batch) {
        this.supervisor.sendFrame(connTarget, {
          kind: 'evt',
          seq: item.seq,
          event: item.event,
        })
        cursor = item.seq
      }
    }

    // Atomically mark `Live` in the exact same synchronous call stack!
    this.supervisor.sendFrame(connTarget, {
      kind: 'sync.catchup_done',
      headSeq: cursor,
    })
    // Update presence BEFORE adding `state.connKey` to `liveConns` so existing peers get the
    // broadcast once and this peer gets the full initial ephemeral snapshot once (no duplicate frame).
    this.hub.setNodeOnline(state.nodeId, true)
    state.phase = 'live'
    this.liveConns.set(state.connKey, state.nodeId)

    this.supervisor.sendFrame(connTarget, {
      kind: 'ephemeral',
      state: { type: 'presence', onlineNodeIds: this.hub.getOnlineNodeIds() },
    })
    for (const act of this.hub.getAgentActivities()) {
      this.supervisor.sendFrame(connTarget, { kind: 'ephemeral', state: act })
    }

    // Re-deliver all unacknowledged wakes belonging to this member node (L1 §5.1 & §7.6)
    for (const wake of this.hub.openWakesFor(state.nodeId)) {
      this.supervisor.sendFrame(connTarget, { kind: 'wake', wake })
    }
  }

  private emitPendingPairings(): void {
    const snapshot = [...this.pendingPairings.values()].map(p => ({
      nodeId: p.nodeId,
      displayName: p.displayName,
      sas: p.sas,
      expiresAt: p.expiresAt,
    }))
    for (const listener of [...this.pairingListeners]) {
      listener(snapshot)
    }
  }
}
