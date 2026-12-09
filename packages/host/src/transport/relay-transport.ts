import { WebSocket } from 'ws'
import {
  MAX_WIRE_FRAME_BYTES,
  RelayControlFrameSchema,
  decodeRelayDataFrame,
  encodeRelayDataFrame,
  resolveInviteWebSocketUrl,
  type RelayErrorCode,
} from 'openpals-protocol'
import type { FrameDuplex } from 'openpals-protocol/node'
import type { ConnectEndpoint, Transport } from './direct-transport.js'
import { resolveWebSocketProxyAgent } from './proxy-agent.js'

const MAX_EARLY_DUPLEX_QUEUE = 512

export class RelayConnectError extends Error {
  override readonly name = 'RelayConnectError'

  constructor(
    public readonly code: RelayErrorCode,
    message: string,
  ) {
    super(message)
  }
}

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
 * `FrameDuplex` over an authenticated member blind-relay WebSocket (`[connId: uint32BE][ciphertext]`, L1 §4.3).
 */
export class RelayClientFrameDuplex implements FrameDuplex {
  private readonly msgListeners = new Set<(data: Uint8Array) => void>()
  private readonly closeListeners = new Set<(reason: string) => void>()
  private readonly earlyQueue: Uint8Array[] = []
  private closed = false

  constructor(
    private readonly ws: WebSocket,
    private readonly connId: number,
  ) {
    ws.on('message', (raw, isBinary) => {
      if (this.closed) return
      const bytes = rawToUint8(raw)

      if (isBinary) {
        let decoded: { connId: number; payload: Uint8Array }
        try {
          decoded = decodeRelayDataFrame(bytes)
        } catch {
          this.close('malformed_relay_binary_frame')
          return
        }
        if (decoded.connId !== this.connId) {
          this.close('mismatched_relay_conn_id')
          return
        }
        const copy = new Uint8Array(decoded.payload)
        if (this.msgListeners.size === 0) {
          if (this.earlyQueue.length >= MAX_EARLY_DUPLEX_QUEUE) {
            this.close('early_queue_overflow')
            return
          }
          this.earlyQueue.push(copy)
          return
        }
        for (const cb of [...this.msgListeners]) {
          cb(copy)
        }
        return
      }

      // Control frame (`ping` / `pong` / `relay_error`)
      try {
        const text = Buffer.from(bytes).toString('utf8')
        const parsed = RelayControlFrameSchema.safeParse(JSON.parse(text))
        if (!parsed.success) return
        const ctrl = parsed.data
        if (ctrl.type === 'ping') {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'pong', ts: ctrl.ts }))
          }
        } else if (ctrl.type === 'relay_error') {
          this.close(`relay_error:${ctrl.code}`)
        }
      } catch {
        // Ignore malformed post-join text
      }
    })

    ws.on('close', (_code, reasonBuf) => {
      const reason = reasonBuf && reasonBuf.length > 0 ? reasonBuf.toString('utf8') : 'ws_closed'
      this.emitClose(reason)
    })

    ws.on('error', (err) => {
      this.emitClose(`ws_error:${err.message}`)
    })
  }

  send(data: Uint8Array): void {
    if (this.closed) return
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      const wire = encodeRelayDataFrame(this.connId, data)
      this.ws.send(wire, { binary: true })
    }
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
    this.emitClose(reason)
    try {
      if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
        this.ws.close(1000, reason.slice(0, 120))
      }
    } catch {
      try {
        this.ws.terminate()
      } catch {
        // Ignore terminate race
      }
    }
  }

  private emitClose(reason: string): void {
    if (this.closed) return
    this.closed = true
    this.earlyQueue.length = 0
    for (const cb of [...this.closeListeners]) {
      cb(reason)
    }
    this.msgListeners.clear()
    this.closeListeners.clear()
  }
}

export interface RelayTransportOptions {
  readonly connectTimeoutMs?: number
}

/**
 * Outbound member-side transport over `openpals-relay` (L1 §4.3, L2 §2.5):
 * Performs `client_join { roomId, accessToken }` admission before yielding an E2EE `FrameDuplex`.
 */
export class RelayTransport implements Transport {
  private readonly connectTimeoutMs: number

  constructor(opts?: RelayTransportOptions) {
    this.connectTimeoutMs = opts?.connectTimeoutMs ?? 10_000
  }

  async connect(target: ConnectEndpoint, signal: AbortSignal): Promise<FrameDuplex> {
    if (target.mode !== 'relay') {
      throw new Error(`RelayTransport only supports relay mode, got "${target.mode}"`)
    }
    if (!target.roomId || !target.relayAccessToken) {
      throw new RelayConnectError('UNAUTHORIZED', 'Missing roomId or relay access token for relay connection')
    }
    if (signal.aborted) {
      throw new Error('Relay transport connect aborted')
    }

    const url = resolveInviteWebSocketUrl(target)
    const agent = resolveWebSocketProxyAgent(url)
    const roomId = target.roomId
    const accessToken = target.relayAccessToken

    return await new Promise<FrameDuplex>((resolve, reject) => {
      let settled = false
      const ws = new WebSocket(url, {
        ...(agent ? { agent } : {}),
        maxPayload: MAX_WIRE_FRAME_BYTES + 4096,
        handshakeTimeout: this.connectTimeoutMs,
      })

      const cleanup = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        ws.off('open', onOpen)
        ws.off('message', onPreJoinMessage)
        ws.off('error', onError)
        ws.off('close', onPrematureClose)
      }

      const fail = (err: Error) => {
        if (settled) return
        settled = true
        cleanup()
        // Keep a no-op error listener before terminate() because `ws` emits an
        // async 'error' ("WebSocket was closed before the connection was
        // established") when aborting a CONNECTING socket.
        ws.on('error', () => {})
        try {
          ws.terminate()
        } catch {
          // Ignore terminate race
        }
        reject(err)
      }

      const onAbort = () => {
        fail(new Error('Relay transport connect aborted'))
      }

      const timer = setTimeout(() => {
        fail(new Error(`Timed out joining relay ${url} (${this.connectTimeoutMs}ms)`))
      }, this.connectTimeoutMs)
      timer.unref?.()

      const onOpen = () => {
        if (settled) return
        ws.send(JSON.stringify({
          type: 'client_join',
          roomId,
          accessToken,
        }))
      }

      const onPreJoinMessage = (raw: WebSocket.RawData, isBinary: boolean) => {
        if (settled) return
        if (isBinary) {
          fail(new RelayConnectError('BAD_FRAME', 'Unexpected binary frame before client_joined'))
          return
        }
        let parsed: ReturnType<typeof RelayControlFrameSchema.safeParse>
        try {
          const text = Buffer.from(rawToUint8(raw)).toString('utf8')
          parsed = RelayControlFrameSchema.safeParse(JSON.parse(text))
        } catch {
          fail(new RelayConnectError('BAD_FRAME', 'Malformed JSON from relay during client_join'))
          return
        }
        if (!parsed.success) {
          fail(new RelayConnectError('BAD_FRAME', 'Invalid control frame from relay during client_join'))
          return
        }
        const ctrl = parsed.data
        if (ctrl.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong', ts: ctrl.ts }))
          return
        }
        if (ctrl.type === 'pong') {
          return
        }
        if (ctrl.type === 'relay_error') {
          fail(new RelayConnectError(ctrl.code, ctrl.message ?? `Relay error: ${ctrl.code}`))
          return
        }
        if (ctrl.type === 'client_joined' && ctrl.roomId === roomId) {
          settled = true
          cleanup()
          resolve(new RelayClientFrameDuplex(ws, ctrl.connId))
          return
        }
        fail(new RelayConnectError('BAD_FRAME', `Unexpected relay control frame "${ctrl.type}"`))
      }

      const onError = (err: Error) => {
        fail(new Error(`Relay WebSocket error (${url}): ${err.message}`))
      }

      const onPrematureClose = (code: number) => {
        fail(new Error(`Relay WebSocket closed before client_joined (${url}, code ${code})`))
      }

      signal.addEventListener('abort', onAbort, { once: true })
      ws.once('open', onOpen)
      ws.on('message', onPreJoinMessage)
      ws.once('error', onError)
      ws.once('close', onPrematureClose)
    })
  }
}
