import { WebSocket } from 'ws'
import {
  MAX_WIRE_FRAME_BYTES,
  RelayControlFrameSchema,
  decodeRelayDataFrame,
  encodeRelayDataFrame,
  type RoomId,
} from 'openpals-protocol'
import type { FrameDuplex } from 'openpals-protocol/node'
import { resolveWebSocketProxyAgent } from '../transport/proxy-agent.js'

const MAX_EARLY_VIRTUAL_QUEUE = 512

function rawToUint8(raw: WebSocket.RawData): Uint8Array {
  if (Buffer.isBuffer(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  }
  if (raw instanceof ArrayBuffer) {
    return new Uint8Array(raw)
  }
  if (Array.isArray(raw)) {
    const merged = Buffer.concat(raw)
    return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength)
  }
  return new Uint8Array(raw as Uint8Array)
}

/**
 * Virtual `FrameDuplex` demultiplexed per `connId` over a single Captain->Relay WebSocket (L1 §4.3, L2 §2.4).
 * Feeds directly into `hostHandshake(...)` with zero code divergence from direct WebSocket sockets!
 */
class VirtualRelayPeerDuplex implements FrameDuplex {
  private readonly msgListeners = new Set<(data: Uint8Array) => void>()
  private readonly closeListeners = new Set<(reason: string) => void>()
  private readonly earlyQueue: Uint8Array[] = []
  private closed = false

  constructor(
    readonly connId: number,
    private readonly sendToRelay: (connId: number, payload: Uint8Array) => void,
    private readonly kickOnRelay: (connId: number) => void,
  ) {}

  pushFromRelay(payload: Uint8Array): void {
    if (this.closed) return
    const copy = new Uint8Array(payload)
    if (this.msgListeners.size === 0) {
      if (this.earlyQueue.length >= MAX_EARLY_VIRTUAL_QUEUE) {
        this.close('virtual_early_queue_overflow')
        return
      }
      this.earlyQueue.push(copy)
      return
    }
    for (const cb of [...this.msgListeners]) {
      cb(copy)
    }
  }

  handleRemoteClose(reason: string): void {
    if (this.closed) return
    this.closed = true
    this.earlyQueue.length = 0
    for (const cb of [...this.closeListeners]) {
      cb(reason)
    }
    this.msgListeners.clear()
    this.closeListeners.clear()
  }

  send(data: Uint8Array): void {
    if (this.closed) return
    this.sendToRelay(this.connId, data)
  }

  onMessage(cb: (data: Uint8Array) => void): () => void {
    this.msgListeners.add(cb)
    if (this.earlyQueue.length > 0) {
      const pending = this.earlyQueue.splice(0)
      for (const frame of pending) {
        if (this.closed) break
        cb(frame)
      }
    }
    return () => {
      this.msgListeners.delete(cb)
    }
  }

  onClose(cb: (reason: string) => void): () => void {
    this.closeListeners.add(cb)
    return () => {
      this.closeListeners.delete(cb)
    }
  }

  close(reason: string): void {
    if (this.closed) return
    this.handleRemoteClose(reason)
    this.kickOnRelay(this.connId)
  }
}

export interface RelayRoomHostConfig {
  readonly roomId: RoomId
  readonly url: string
  readonly hostToken: string
  joinTokenHash: string
  doorTokenHash: string
  readonly onPeerDuplex: (duplex: FrameDuplex) => void
  readonly onBound?: (roomId: RoomId) => void
}

/**
 * Persistent outbound `hub-worker` -> `openpals-relay` host connection for one room (L1 §4.1 & §4.3):
 * - Automatically reconnects & rebinds with `hostToken`, `joinTokenHash`, and `doorTokenHash`.
 * - Multiplexes N virtual `FrameDuplex` streams by `connId`.
 * - Pushes live `host_update_tokens` and `host_kick_conn` frames immediately.
 */
export class RelayRoomHostClient {
  readonly roomId: RoomId
  private url: string
  private hostToken: string
  private joinTokenHash: string
  private doorTokenHash: string
  private readonly onPeerDuplex: (duplex: FrameDuplex) => void
  private readonly onBound?: (roomId: RoomId) => void

  private ws: WebSocket | undefined
  private bound = false
  private stopped = false
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined
  private readonly virtualPeers = new Map<number, VirtualRelayPeerDuplex>()

  constructor(cfg: RelayRoomHostConfig) {
    this.roomId = cfg.roomId
    this.url = cfg.url
    this.hostToken = cfg.hostToken
    this.joinTokenHash = cfg.joinTokenHash
    this.doorTokenHash = cfg.doorTokenHash
    this.onPeerDuplex = cfg.onPeerDuplex
    this.onBound = cfg.onBound

    void this.runLoop()
  }

  matchesEndpoint(url: string, hostToken: string): boolean {
    return this.url === url && this.hostToken === hostToken
  }

  updateTokens(joinTokenHash: string, doorTokenHash: string): void {
    this.joinTokenHash = joinTokenHash
    this.doorTokenHash = doorTokenHash
    if (this.bound && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({
        type: 'host_update_tokens',
        joinTokenHash,
        doorTokenHash,
      }))
    }
  }

  close(): void {
    if (this.stopped) return
    this.stopped = true
    this.bound = false
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = undefined
    }
    this.dropAllVirtualPeers('relay_host_closed')
    const curWs = this.ws
    this.ws = undefined
    if (curWs) {
      curWs.on('error', () => {})
      try {
        if (curWs.readyState === WebSocket.CONNECTING) {
          curWs.terminate()
        } else {
          curWs.close(1000, 'room_stopped')
        }
      } catch {
        try {
          curWs.terminate()
        } catch {
          // Ignore terminate race
        }
      }
    }
  }

  private async runLoop(): Promise<void> {
    let attempt = 0
    while (!this.stopped) {
      let connectedOnce = false
      try {
        await this.connectAndRunSession(() => {
          connectedOnce = true
          attempt = 0
        })
      } catch {
        // Reconnect with backoff below unless stopped
      }
      this.bound = false
      this.dropAllVirtualPeers('relay_disconnected')
      if (this.stopped) return

      if (!connectedOnce) attempt++
      const delay = Math.min(3_000, 100 * (2 ** Math.min(attempt, 5)))
      await new Promise<void>((resolve) => {
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = undefined
          resolve()
        }, delay)
        this.reconnectTimer.unref?.()
      })
    }
  }

  private async connectAndRunSession(onLive: () => void): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      if (this.stopped) {
        resolve()
        return
      }
      let settled = false
      let lastPongMs = Date.now()
      const agent = resolveWebSocketProxyAgent(this.url)
      const ws = new WebSocket(this.url, {
        ...(agent ? { agent } : {}),
        maxPayload: MAX_WIRE_FRAME_BYTES + 4096,
        handshakeTimeout: 8_000,
      })
      this.ws = ws

      const finish = (err?: Error) => {
        if (settled) return
        settled = true
        if (this.heartbeatTimer !== undefined) {
          clearInterval(this.heartbeatTimer)
          this.heartbeatTimer = undefined
        }
        if (this.ws === ws) {
          this.ws = undefined
        }
        this.bound = false
        if (err) reject(err)
        else resolve()
      }

      ws.once('open', () => {
        if (this.stopped) {
          ws.close(1000, 'stopped')
          finish()
          return
        }
        ws.send(JSON.stringify({
          type: 'host_bind',
          roomId: this.roomId,
          hostToken: this.hostToken,
          joinTokenHash: this.joinTokenHash,
          doorTokenHash: this.doorTokenHash,
        }))
      })

      ws.on('message', (raw, isBinary) => {
        if (this.stopped || settled) return
        lastPongMs = Date.now()
        const bytes = rawToUint8(raw)

        if (isBinary) {
          if (!this.bound) return
          let decoded: { connId: number; payload: Uint8Array }
          try {
            decoded = decodeRelayDataFrame(bytes)
          } catch {
            return
          }
          const vpeer = this.virtualPeers.get(decoded.connId)
          if (vpeer) {
            vpeer.pushFromRelay(decoded.payload)
          }
          return
        }

        let parsed: ReturnType<typeof RelayControlFrameSchema.safeParse>
        try {
          const text = Buffer.from(bytes).toString('utf8')
          parsed = RelayControlFrameSchema.safeParse(JSON.parse(text))
        } catch {
          return
        }
        if (!parsed.success) return
        const ctrl = parsed.data

        switch (ctrl.type) {
          case 'ping':
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'pong', ts: ctrl.ts }))
            }
            return

          case 'pong':
            return

          case 'host_bound': {
            if (ctrl.roomId !== this.roomId) return
            this.bound = true
            onLive()
            this.onBound?.(this.roomId)
            // Re-push latest token hashes in case they rotated while binding was in flight!
            ws.send(JSON.stringify({
              type: 'host_update_tokens',
              joinTokenHash: this.joinTokenHash,
              doorTokenHash: this.doorTokenHash,
            }))
            this.heartbeatTimer = setInterval(() => {
              if (ws.readyState !== WebSocket.OPEN) return
              if (Date.now() - lastPongMs > 75_000) {
                ws.terminate()
                return
              }
              ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }))
            }, 25_000)
            this.heartbeatTimer.unref?.()
            return
          }

          case 'peer_open': {
            if (!this.bound) return
            const prev = this.virtualPeers.get(ctrl.connId)
            if (prev) {
              this.virtualPeers.delete(ctrl.connId)
              prev.handleRemoteClose('superseded_conn_id')
            }
            const duplex = new VirtualRelayPeerDuplex(
              ctrl.connId,
              (cid, payload) => {
                if (this.bound && ws.readyState === WebSocket.OPEN) {
                  ws.send(encodeRelayDataFrame(cid, payload), { binary: true })
                }
              },
              (cid) => {
                this.virtualPeers.delete(cid)
                if (this.bound && ws.readyState === WebSocket.OPEN) {
                  ws.send(JSON.stringify({ type: 'host_kick_conn', connId: cid }))
                }
              },
            )
            this.virtualPeers.set(ctrl.connId, duplex)
            this.onPeerDuplex(duplex)
            return
          }

          case 'peer_close': {
            const vpeer = this.virtualPeers.get(ctrl.connId)
            if (vpeer) {
              this.virtualPeers.delete(ctrl.connId)
              vpeer.handleRemoteClose(ctrl.reason ?? 'relay_peer_close')
            }
            return
          }

          case 'relay_error': {
            if (ctrl.code === 'HOST_TOKEN_MISMATCH') {
              // Fatal mismatch: stop infinite loop
              this.stopped = true
            }
            ws.close(1008, ctrl.code)
            finish(new Error(`Relay error: ${ctrl.code}`))
            return
          }
        }
      })

      ws.on('error', (err) => {
        finish(err)
      })

      ws.once('close', () => {
        finish(new Error('Relay host socket closed'))
      })
    })
  }

  private dropAllVirtualPeers(reason: string): void {
    for (const [, vp] of this.virtualPeers) {
      vp.handleRemoteClose(reason)
    }
    this.virtualPeers.clear()
  }
}
