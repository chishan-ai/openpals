import { WebSocket } from 'ws'
import {
  MAX_WIRE_FRAME_BYTES,
  resolveInviteWebSocketUrl,
  type InviteMode,
  type RoomId,
} from 'openpals-protocol'
import type { FrameDuplex } from 'openpals-protocol/node'
import { resolveWebSocketProxyAgent } from './proxy-agent.js'
import { WebSocketFrameDuplex } from './ws-duplex.js'

export interface ConnectEndpoint {
  readonly mode: InviteMode
  readonly authority: string
  readonly tls: boolean
  readonly roomId?: RoomId
  readonly relayAccessToken?: string
}

/** Member-side transport abstraction (L2 §2.5). */
export interface Transport {
  connect(target: ConnectEndpoint, signal: AbortSignal): Promise<FrameDuplex>
}

export interface DirectTransportOptions {
  readonly connectTimeoutMs?: number
}

/**
 * Outbound WebSocket transport for `direct` and `tunnel` room connections (L1 §4.1, L2 §2.5).
 */
export class DirectTransport implements Transport {
  private readonly connectTimeoutMs: number

  constructor(opts?: DirectTransportOptions) {
    this.connectTimeoutMs = opts?.connectTimeoutMs ?? 10_000
  }

  async connect(target: ConnectEndpoint, signal: AbortSignal): Promise<FrameDuplex> {
    if (target.mode !== 'direct' && target.mode !== 'tunnel') {
      throw new Error(`DirectTransport only supports direct/tunnel modes, got "${target.mode}"`)
    }
    if (signal.aborted) {
      throw new Error('Transport connect aborted')
    }

    const url = resolveInviteWebSocketUrl(target)
    const agent = resolveWebSocketProxyAgent(url)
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
        fail(new Error('Transport connect aborted'))
      }

      const timer = setTimeout(() => {
        fail(new Error(`Timed out connecting to ${url} (${this.connectTimeoutMs}ms)`))
      }, this.connectTimeoutMs)
      timer.unref?.()

      const onOpen = () => {
        if (settled) return
        settled = true
        cleanup()
        // Wrap immediately on `open` so server frames sent right after upgrade are buffered
        resolve(new WebSocketFrameDuplex(ws))
      }

      const onError = (err: Error) => {
        fail(new Error(`WebSocket connect error (${url}): ${err.message}`))
      }

      const onPrematureClose = (code: number) => {
        fail(new Error(`WebSocket closed before open (${url}, code ${code})`))
      }

      signal.addEventListener('abort', onAbort, { once: true })
      ws.once('open', onOpen)
      ws.once('error', onError)
      ws.once('close', onPrematureClose)
    })
  }
}
