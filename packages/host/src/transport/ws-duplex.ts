import { WebSocket, type RawData } from 'ws'
import type { FrameDuplex } from '@dsh-multiplayer/protocol/node'

const MAX_PRE_LISTENER_FRAMES = 128
const utf8Encoder = new TextEncoder()

function rawDataToUint8Array(raw: RawData): Uint8Array {
  if (raw instanceof Uint8Array && !Buffer.isBuffer(raw)) {
    return raw
  }
  if (Buffer.isBuffer(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  }
  if (Array.isArray(raw)) {
    return new Uint8Array(Buffer.concat(raw))
  }
  return new Uint8Array(raw)
}

function truncateCloseReason(reason: string): string {
  // RFC 6455 §5.5: close frame payload <= 125 bytes (2-byte code + <= 123-byte UTF-8 reason)
  let out = reason
  while (utf8Encoder.encode(out).byteLength > 120) {
    out = out.slice(0, Math.max(0, out.length - 4))
  }
  return out
}

/**
 * Adapts a `ws` `WebSocket` (inbound or outbound) into `FrameDuplex` (L2 §2.5).
 * Buffers early packets arriving before `onMessage` attaches and flushes queued outbound frames on `close()`.
 */
export class WebSocketFrameDuplex implements FrameDuplex {
  private readonly msgListeners = new Set<(data: Uint8Array) => void>()
  private readonly closeListeners = new Set<(reason: string) => void>()
  private readonly earlyPackets: Uint8Array[] = []
  private closed = false
  private closeReason = 'socket_closed'
  private forceTerminateTimer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly ws: WebSocket) {
    ws.on('message', (raw: RawData) => {
      if (this.closed) return
      const bytes = rawDataToUint8Array(raw)
      if (this.msgListeners.size === 0) {
        if (this.earlyPackets.length >= MAX_PRE_LISTENER_FRAMES) {
          this.close('pre_listener_overflow')
          return
        }
        this.earlyPackets.push(bytes)
        return
      }
      for (const cb of [...this.msgListeners]) {
        cb(bytes)
      }
    })

    ws.on('close', (code, reasonBuf) => {
      const reasonText = reasonBuf.byteLength > 0 ? reasonBuf.toString('utf8') : `ws_close_${code}`
      this.finalizeClose(reasonText)
    })

    ws.on('error', (err) => {
      this.finalizeClose(`ws_error:${err.message}`)
    })
  }

  send(data: Uint8Array): void {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) return
    this.ws.send(data, { binary: true })
  }

  onMessage(cb: (data: Uint8Array) => void): () => void {
    this.msgListeners.add(cb)
    if (this.earlyPackets.length > 0 && !this.closed) {
      const drained = this.earlyPackets.splice(0)
      for (const pkt of drained) {
        if (this.closed || !this.msgListeners.has(cb)) break
        cb(pkt)
      }
    }
    return () => {
      this.msgListeners.delete(cb)
    }
  }

  onClose(cb: (reason: string) => void): () => void {
    if (this.closed) {
      const reason = this.closeReason
      queueMicrotask(() => cb(reason))
      return () => {}
    }
    this.closeListeners.add(cb)
    return () => {
      this.closeListeners.delete(cb)
    }
  }

  close(reason: string): void {
    if (this.closed) return
    const safeReason = truncateCloseReason(reason)
    if (this.ws.readyState === WebSocket.OPEN) {
      // Queue graceful WS close so any preceding encrypted frame (e.g. `auth.rejected`) flushes first!
      this.ws.close(1000, safeReason)
      this.forceTerminateTimer = setTimeout(() => {
        if (this.ws.readyState !== WebSocket.CLOSED) {
          this.ws.terminate()
        }
      }, 1_500)
      this.forceTerminateTimer.unref?.()
    } else if (this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.terminate()
    }
    this.finalizeClose(reason)
  }

  private finalizeClose(reason: string): void {
    if (this.closed) return
    this.closed = true
    this.closeReason = reason
    this.earlyPackets.length = 0
    if (this.forceTerminateTimer !== undefined) {
      clearTimeout(this.forceTerminateTimer)
      this.forceTerminateTimer = undefined
    }
    const listeners = [...this.closeListeners]
    this.closeListeners.clear()
    this.msgListeners.clear()
    for (const cb of listeners) {
      cb(reason)
    }
  }
}
