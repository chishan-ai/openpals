import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server as HttpServer } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import {
  DASHBOARD_CONTENT_SECURITY_POLICY,
  renderRelayDashboardHtml,
} from './dashboard.js'
import {
  DEFAULT_MAX_TRACKED_HASHES_PER_DAY,
  RelayTelemetry,
  type RelayCurrentStats,
  type RelayTelemetrySnapshot,
} from './telemetry.js'

export const RELAY_PROTOCOL_VERSION = 1
export const MAX_RELAY_PAYLOAD_BYTES = 256 * 1024
const MAX_BINARY_WIRE_BYTES = 4 + MAX_RELAY_PAYLOAD_BYTES
const MAX_CONTROL_TEXT_BYTES = 4 * 1024
const MAX_SOCKET_BUFFERED_BYTES = 8 * 1024 * 1024

const ROOM_ID_RE = /^room_[a-z0-9_-]{2,48}$/
const SHA256_HEX_RE = /^[0-9a-f]{64}$/

export type RelayErrorCode =
  | 'HOST_OFFLINE'
  | 'UNAUTHORIZED'
  | 'HOST_TOKEN_MISMATCH'
  | 'ROOM_LIMIT'
  | 'RATE_LIMITED'
  | 'FRAME_TOO_LARGE'
  | 'BAD_FRAME'

export interface ObservedRelayFrame {
  readonly role: 'unauthenticated' | 'host' | 'peer'
  readonly direction: 'inbound' | 'outbound'
  readonly isBinary: boolean
  readonly byteLength: number
  readonly data: Uint8Array
}

export interface BlindRelayOptions {
  readonly host?: string
  readonly port?: number
  readonly maxRooms?: number
  readonly maxPeersPerRoom?: number
  readonly authTimeoutMs?: number
  readonly heartbeatIntervalMs?: number
  readonly hostReservationTtlMs?: number
  readonly perIpConnPerSec?: number
  readonly perIpConnBurst?: number
  readonly perSocketFramesPerSec?: number
  readonly perSocketFramesBurst?: number
  readonly perSocketBytesPerSec?: number
  readonly perSocketBytesBurst?: number
  /**
   * Trust `X-Forwarded-For` / `X-Real-IP` headers when connections arrive from a loopback or
   * RFC1918/Docker private reverse proxy (e.g. Caddy / Nginx). Uses the rightmost XFF hop so
   * clients cannot spoof rate-limit buckets.
   */
  readonly trustProxy?: boolean
  /**
   * Optional Bearer token authorizing remote access to `GET /stats` and `GET /metrics`.
   * Without a token, those endpoints are restricted to direct loopback / private-network requests
   * with no proxy forwarding headers.
   */
  readonly statsToken?: string
  /** Hard per-day cap on each deduplication hash set (default 50,000) to bound memory usage. */
  readonly maxTrackedHashesPerDay?: number
  /** Optional clock provider (defaults to `Date.now`) for deterministic telemetry testing. */
  readonly now?: () => number
  /** Optional test-only packet observer for verifying E2EE blindness in test suites. */
  readonly onObservedFrame?: (frame: ObservedRelayFrame) => void
}

export interface RelayStats {
  readonly activeRooms: number
  readonly reservedRooms: number
  readonly totalPeers: number
}

interface PeerRecord {
  readonly connId: number
  readonly ws: WebSocket
  closed: boolean
}

interface RoomRecord {
  readonly roomId: string
  readonly hostTokenDigest: Buffer
  joinTokenDigest: Buffer
  doorTokenDigest: Buffer
  hostSocket: WebSocket | undefined
  nextConnId: number
  readonly peers: Map<number, PeerRecord>
  lastActiveAt: number
}

class TokenBucket {
  private tokens: number
  private lastMs: number

  constructor(
    private readonly ratePerSec: number,
    private readonly burst: number,
    nowMs = Date.now(),
  ) {
    this.tokens = burst
    this.lastMs = nowMs
  }

  consume(cost = 1, nowMs = Date.now()): boolean {
    const elapsedSec = Math.max(0, (nowMs - this.lastMs) / 1000)
    this.tokens = Math.min(this.burst, this.tokens + elapsedSec * this.ratePerSec)
    this.lastMs = nowMs
    if (this.tokens < cost) {
      return false
    }
    this.tokens -= cost
    return true
  }

  get lastTouchedMs(): number {
    return this.lastMs
  }
}

function sha256DigestUtf8(input: string): Buffer {
  return createHash('sha256').update(Buffer.from(input, 'utf8')).digest()
}

function hexToDigest32(hex: string): Buffer {
  return Buffer.from(hex, 'hex')
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val)
}

function isValidSecretString(val: unknown): val is string {
  return typeof val === 'string' && val.length >= 16 && val.length <= 128
}

function isValidSha256Hex(val: unknown): val is string {
  return typeof val === 'string' && SHA256_HEX_RE.test(val)
}

function isValidConnId(val: unknown): val is number {
  return typeof val === 'number' && Number.isInteger(val) && val > 0 && val <= 0xffff_ffff
}

function rawDataToBuffer(raw: WebSocket.RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw
  if (raw instanceof ArrayBuffer) return Buffer.from(raw)
  if (Array.isArray(raw)) return Buffer.concat(raw)
  return Buffer.from(raw as Uint8Array)
}

function normalizeIp(ip: string): string {
  const trimmed = ip.trim()
  return trimmed.toLowerCase().startsWith('::ffff:') ? trimmed.slice('::ffff:'.length) : trimmed
}

function isTrustedProxyAddress(rawIp: string): boolean {
  const ip = normalizeIp(rawIp).toLowerCase()
  if (ip === '::1' || ip.startsWith('127.')) return true
  if (ip.startsWith('10.') || ip.startsWith('192.168.')) return true
  if (ip.startsWith('172.')) {
    const secondOctet = Number(ip.split('.')[1])
    if (Number.isInteger(secondOctet) && secondOctet >= 16 && secondOctet <= 31) return true
  }
  if (ip.includes(':') && (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:'))) return true
  return false
}

function parseRequestPath(rawUrl: string | undefined): string {
  if (!rawUrl) return '/'
  const qIdx = rawUrl.indexOf('?')
  return qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl
}

function hasProxyForwardHeaders(req: IncomingMessage): boolean {
  return (
    req.headers['x-forwarded-for'] !== undefined
    || req.headers['x-real-ip'] !== undefined
    || req.headers['forwarded'] !== undefined
  )
}

/**
 * Stateless E2EE blind ciphertext relay server (`openpals-relay`, L1 §4.3):
 * - Zero disk persistence, zero inspection or logging of tokens or inner payloads.
 * - Constant-time `timingSafeEqual` verification of `hostToken`, `joinTokenHash`, and `doorTokenHash`.
 * - Zero-copy binary routing `[connId: uint32BE][ciphertext]` with hard 256 KiB payload cap & rate limits.
 */
export class BlindRelayServer {
  private readonly host: string
  private readonly requestedPort: number
  private readonly maxRooms: number
  private readonly maxPeersPerRoom: number
  private readonly authTimeoutMs: number
  private readonly heartbeatIntervalMs: number
  private readonly hostReservationTtlMs: number
  private readonly perIpConnPerSec: number
  private readonly perIpConnBurst: number
  private readonly perSocketFramesPerSec: number
  private readonly perSocketFramesBurst: number
  private readonly perSocketBytesPerSec: number
  private readonly perSocketBytesBurst: number
  private readonly trustProxy: boolean
  private readonly statsTokenDigest: Buffer | undefined
  private readonly telemetryTracker: RelayTelemetry
  private readonly onObservedFrame?: (frame: ObservedRelayFrame) => void

  private readonly rooms = new Map<string, RoomRecord>()
  private readonly ipBuckets = new Map<string, TokenBucket>()
  private readonly allSockets = new Set<WebSocket>()

  private httpServer: HttpServer | undefined
  private wss: WebSocketServer | undefined
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined
  private boundAddress: { host: string; port: number } | undefined
  private closed = false

  constructor(opts: BlindRelayOptions = {}) {
    this.host = opts.host ?? '127.0.0.1'
    this.requestedPort = opts.port ?? 0
    this.maxRooms = opts.maxRooms ?? 1_024
    this.maxPeersPerRoom = opts.maxPeersPerRoom ?? 64
    this.authTimeoutMs = opts.authTimeoutMs ?? 10_000
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? 25_000
    this.hostReservationTtlMs = opts.hostReservationTtlMs ?? 24 * 3_600_000
    this.perIpConnPerSec = opts.perIpConnPerSec ?? 25
    this.perIpConnBurst = opts.perIpConnBurst ?? 60
    this.perSocketFramesPerSec = opts.perSocketFramesPerSec ?? 200
    this.perSocketFramesBurst = opts.perSocketFramesBurst ?? 400
    this.perSocketBytesPerSec = opts.perSocketBytesPerSec ?? 16 * 1024 * 1024
    this.perSocketBytesBurst = opts.perSocketBytesBurst ?? 32 * 1024 * 1024
    this.trustProxy = opts.trustProxy ?? false
    const trimmedStatsToken = opts.statsToken?.trim()
    this.statsTokenDigest = trimmedStatsToken ? sha256DigestUtf8(trimmedStatsToken) : undefined
    this.telemetryTracker = new RelayTelemetry({
      maxTrackedHashesPerDay: opts.maxTrackedHashesPerDay ?? DEFAULT_MAX_TRACKED_HASHES_PER_DAY,
      ...(opts.now ? { now: opts.now } : {}),
    })
    this.onObservedFrame = opts.onObservedFrame
  }

  get address(): { host: string; port: number } | undefined {
    return this.boundAddress
  }

  get url(): string {
    if (!this.boundAddress) {
      throw new Error('BlindRelayServer is not started')
    }
    const { host, port } = this.boundAddress
    const authority = host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
    return `ws://${authority}`
  }

  stats(): RelayStats {
    let activeRooms = 0
    let totalPeers = 0
    for (const room of this.rooms.values()) {
      if (room.hostSocket?.readyState === WebSocket.OPEN) {
        activeRooms++
      }
      totalPeers += room.peers.size
    }
    return {
      activeRooms,
      reservedRooms: this.rooms.size,
      totalPeers,
    }
  }

  telemetry(): RelayTelemetrySnapshot {
    return this.telemetryTracker.snapshot(this.currentStatsSnapshot())
  }

  renderPrometheusMetrics(): string {
    return this.telemetryTracker.renderPrometheus(this.currentStatsSnapshot())
  }

  private currentStatsSnapshot(): RelayCurrentStats {
    const s = this.stats()
    return {
      ...s,
      totalConnections: this.allSockets.size,
    }
  }

  private authorizeStatsRequest(req: IncomingMessage): { readonly ok: true } | { readonly ok: false; readonly status: 401 | 403 } {
    const authHeader = req.headers['authorization']
    const rawAuth = Array.isArray(authHeader) ? authHeader[0] : authHeader
    if (typeof rawAuth === 'string' && rawAuth.trim().length > 0) {
      if (!this.statsTokenDigest) {
        return { ok: false, status: 401 }
      }
      const match = /^Bearer\s+(.+)$/i.exec(rawAuth.trim())
      const token = match?.[1]?.trim()
      if (!token) {
        return { ok: false, status: 401 }
      }
      const incomingDigest = sha256DigestUtf8(token)
      return timingSafeEqual(incomingDigest, this.statsTokenDigest)
        ? { ok: true }
        : { ok: false, status: 401 }
    }

    const remote = req.socket.remoteAddress ?? ''
    if (remote && isTrustedProxyAddress(remote) && !hasProxyForwardHeaders(req)) {
      return { ok: true }
    }
    return { ok: false, status: this.statsTokenDigest ? 401 : 403 }
  }

  async start(): Promise<{ host: string; port: number }> {
    if (this.closed) throw new Error('BlindRelayServer has been closed')
    if (this.boundAddress) return this.boundAddress

    const wss = new WebSocketServer({
      noServer: true,
      // Allow up to 2x wire cap at `ws` parser layer so frames slightly above 256 KiB receive explicit
      // `relay_error: FRAME_TOO_LARGE` before close, while multi-MB DoS frames are aborted immediately.
      maxPayload: MAX_RELAY_PAYLOAD_BYTES * 2,
    })
    this.wss = wss

    const server = createServer((req, res) => {
      const path = parseRequestPath(req.url)
      if (req.method === 'GET' && path === '/healthz') {
        const s = this.stats()
        const body = JSON.stringify({ ok: true, activeRooms: s.activeRooms, totalPeers: s.totalPeers })
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
          'Cache-Control': 'no-store',
        })
        res.end(body)
        return
      }
      if (req.method === 'GET' && (path === '/dashboard' || path === '/dashboard/')) {
        const body = renderRelayDashboardHtml()
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': DASHBOARD_CONTENT_SECURITY_POLICY,
        })
        res.end(body)
        return
      }
      if (req.method === 'GET' && (path === '/stats' || path === '/metrics')) {
        const auth = this.authorizeStatsRequest(req)
        if (!auth.ok) {
          const headers: Record<string, string> = {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
          }
          if (auth.status === 401) {
            headers['WWW-Authenticate'] = 'Bearer'
          }
          res.writeHead(auth.status, headers)
          res.end(auth.status === 401 ? 'Unauthorized' : 'Forbidden')
          return
        }
        if (path === '/stats') {
          const body = JSON.stringify(this.telemetry())
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(body),
            'Cache-Control': 'no-store',
          })
          res.end(body)
          return
        }
        const body = this.renderPrometheusMetrics()
        res.writeHead(200, {
          'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
          'Cache-Control': 'no-store',
        })
        res.end(body)
        return
      }
      res.writeHead(426, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Upgrade Required')
    })
    server.headersTimeout = 10_000
    server.requestTimeout = 10_000
    this.httpServer = server

    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (this.closed) {
        this.rejectUpgrade(socket, '503 Service Unavailable', 'shutting down')
        return
      }
      const ip = this.resolveClientIp(req)
      if (!this.allowIpUpgrade(ip)) {
        this.telemetryTracker.recordRateLimited()
        this.rejectUpgrade(socket, '429 Too Many Requests', 'rate limited')
        return
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.telemetryTracker.recordWsUpgrade()
        this.handleConnection(ws, ip)
      })
    })

    const addr = await new Promise<{ host: string; port: number }>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening)
        reject(err)
      }
      const onListening = () => {
        server.off('error', onError)
        const info = server.address()
        if (!info || typeof info === 'string') {
          reject(new Error('Unexpected server address type'))
          return
        }
        resolve({ host: info.address, port: info.port })
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(this.requestedPort, this.host)
    })

    this.boundAddress = addr
    this.heartbeatTimer = setInterval(() => this.tickHeartbeat(), this.heartbeatIntervalMs)
    this.heartbeatTimer.unref?.()
    return addr
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = undefined
    }

    for (const ws of [...this.allSockets]) {
      try {
        ws.close(1001, 'relay_shutdown')
      } catch {
        // Ignore close error
      }
    }
    this.allSockets.clear()
    this.rooms.clear()
    this.ipBuckets.clear()

    await new Promise<void>((resolve) => {
      if (!this.wss) {
        resolve()
        return
      }
      this.wss.close(() => resolve())
    })
    await new Promise<void>((resolve) => {
      if (!this.httpServer) {
        resolve()
        return
      }
      this.httpServer.close(() => resolve())
    })
    this.wss = undefined
    this.httpServer = undefined
    this.boundAddress = undefined
  }

  // ---------------------------------------------------------------------------
  // Internal connection state machine
  // ---------------------------------------------------------------------------

  private handleConnection(ws: WebSocket, clientIp: string): void {
    this.allSockets.add(ws)
    let role: 'unauthenticated' | 'host' | 'peer' = 'unauthenticated'
    let boundRoom: RoomRecord | undefined
    let boundPeer: PeerRecord | undefined
    let lastAliveMs = Date.now()
    let closing = false

    const frameBucket = new TokenBucket(this.perSocketFramesPerSec, this.perSocketFramesBurst)
    const byteBucket = new TokenBucket(this.perSocketBytesPerSec, this.perSocketBytesBurst)

    const authTimer = setTimeout(() => {
      if (role === 'unauthenticated') {
        this.telemetryTracker.recordAuthFailure()
        failAndClose('UNAUTHORIZED', 'Authentication timed out', 1008)
      }
    }, this.authTimeoutMs)
    authTimer.unref?.()

    ;(ws as WebSocket & { __relayTouch?: () => number }).__relayTouch = () => lastAliveMs

    const sendControl = (frame: Record<string, unknown>): void => {
      if (ws.readyState !== WebSocket.OPEN) return
      const json = JSON.stringify(frame)
      const bytes = Buffer.from(json, 'utf8')
      this.onObservedFrame?.({
        role,
        direction: 'outbound',
        isBinary: false,
        byteLength: bytes.byteLength,
        data: bytes,
      })
      ws.send(json)
    }

    const sendBinary = (targetWs: WebSocket, targetRole: 'host' | 'peer', buf: Buffer): void => {
      if (targetWs.readyState !== WebSocket.OPEN) return
      if (targetWs.bufferedAmount > MAX_SOCKET_BUFFERED_BYTES) {
        targetWs.terminate()
        return
      }
      this.onObservedFrame?.({
        role: targetRole,
        direction: 'outbound',
        isBinary: true,
        byteLength: buf.byteLength,
        data: buf,
      })
      this.telemetryTracker.recordBinaryRelayed(buf.byteLength, this.currentStatsSnapshot())
      targetWs.send(buf, { binary: true })
    }

    const failAndClose = (code: RelayErrorCode, message: string, closeCode = 1008): void => {
      if (closing) return
      closing = true
      sendControl({ type: 'relay_error', code, message })
      try {
        ws.close(closeCode, code)
      } catch {
        ws.terminate()
      }
    }

    ws.on('pong', () => {
      lastAliveMs = Date.now()
    })

    ws.on('message', (raw, isBinary) => {
      if (closing || this.closed) return
      const now = Date.now()
      lastAliveMs = now
      const buf = rawDataToBuffer(raw)

      this.onObservedFrame?.({
        role,
        direction: 'inbound',
        isBinary,
        byteLength: buf.byteLength,
        data: buf,
      })

      if (!frameBucket.consume(1, now) || !byteBucket.consume(buf.byteLength, now)) {
        this.telemetryTracker.recordRateLimited()
        failAndClose('RATE_LIMITED', 'Relay connection rate limit exceeded', 1008)
        return
      }

      if (isBinary) {
        if (role === 'unauthenticated') {
          failAndClose('BAD_FRAME', 'Binary data frame rejected before authentication', 1002)
          return
        }
        if (buf.byteLength < 5) {
          failAndClose('BAD_FRAME', 'Binary relay frame must be at least 5 bytes', 1002)
          return
        }
        if (buf.byteLength > MAX_BINARY_WIRE_BYTES) {
          failAndClose('FRAME_TOO_LARGE', `Binary payload exceeds ${MAX_RELAY_PAYLOAD_BYTES} bytes`, 1009)
          return
        }

        const connId = buf.readUInt32BE(0)
        if (connId === 0) {
          failAndClose('BAD_FRAME', 'Relay connId cannot be 0', 1002)
          return
        }

        if (role === 'host') {
          if (!boundRoom || boundRoom.hostSocket !== ws) return
          boundRoom.lastActiveAt = now
          const peer = boundRoom.peers.get(connId)
          if (peer && !peer.closed && peer.ws.readyState === WebSocket.OPEN) {
            sendBinary(peer.ws, 'peer', buf)
          }
          return
        }

        // `role === 'peer'`: verify peer cannot spoof another member's `connId`!
        if (!boundRoom || !boundPeer || connId !== boundPeer.connId) {
          failAndClose('BAD_FRAME', 'Mismatched peer connId in binary relay frame', 1002)
          return
        }
        const hostWs = boundRoom.hostSocket
        if (!hostWs || hostWs.readyState !== WebSocket.OPEN) {
          failAndClose('HOST_OFFLINE', 'Room host is offline', 1001)
          return
        }
        boundRoom.lastActiveAt = now
        sendBinary(hostWs, 'host', buf)
        return
      }

      // JSON text control frame
      if (buf.byteLength > MAX_CONTROL_TEXT_BYTES) {
        failAndClose('FRAME_TOO_LARGE', 'Control frame exceeds 4 KiB limit', 1009)
        return
      }

      let msg: unknown
      try {
        msg = JSON.parse(buf.toString('utf8'))
      } catch {
        failAndClose('BAD_FRAME', 'Malformed JSON control frame', 1002)
        return
      }
      if (!isPlainRecord(msg) || typeof msg['type'] !== 'string') {
        failAndClose('BAD_FRAME', 'Missing control frame type', 1002)
        return
      }

      const frameType = msg['type']
      if (frameType === 'ping') {
        const ts = msg['ts']
        if (typeof ts !== 'number' || !Number.isInteger(ts) || ts < 0) {
          failAndClose('BAD_FRAME', 'Invalid ping timestamp', 1002)
          return
        }
        sendControl({ type: 'pong', ts })
        return
      }
      if (frameType === 'pong') {
        const ts = msg['ts']
        if (typeof ts !== 'number' || !Number.isInteger(ts) || ts < 0) {
          failAndClose('BAD_FRAME', 'Invalid pong timestamp', 1002)
        }
        return
      }

      if (role === 'unauthenticated') {
        if (frameType === 'host_bind') {
          const roomId = msg['roomId']
          const hostToken = msg['hostToken']
          const joinTokenHash = msg['joinTokenHash']
          const doorTokenHash = msg['doorTokenHash']
          if (
            typeof roomId !== 'string'
            || !ROOM_ID_RE.test(roomId)
            || !isValidSecretString(hostToken)
            || !isValidSha256Hex(joinTokenHash)
            || !isValidSha256Hex(doorTokenHash)
          ) {
            failAndClose('BAD_FRAME', 'Invalid host_bind payload', 1002)
            return
          }

          const incomingHostDigest = sha256DigestUtf8(hostToken)
          let room = this.rooms.get(roomId)

          if (room) {
            if (!timingSafeEqual(incomingHostDigest, room.hostTokenDigest)) {
              this.telemetryTracker.recordAuthFailure()
              failAndClose('HOST_TOKEN_MISMATCH', 'hostToken does not match registered room host', 1008)
              return
            }
            // Replace stale previous host socket & disconnect stale peers cleanly
            if (room.hostSocket && room.hostSocket !== ws) {
              const prevHost = room.hostSocket
              room.hostSocket = undefined
              this.closeAllPeersForHostDrop(room)
              try {
                prevHost.close(1001, 'superseded_by_new_host_bind')
              } catch {
                prevHost.terminate()
              }
            }
            room.joinTokenDigest = hexToDigest32(joinTokenHash)
            room.doorTokenDigest = hexToDigest32(doorTokenHash)
            room.hostSocket = ws
            room.lastActiveAt = now
          } else {
            if (!this.ensureRoomCapacity(now)) {
              failAndClose('ROOM_LIMIT', 'Relay maximum room capacity reached', 1008)
              return
            }
            room = {
              roomId,
              hostTokenDigest: incomingHostDigest,
              joinTokenDigest: hexToDigest32(joinTokenHash),
              doorTokenDigest: hexToDigest32(doorTokenHash),
              hostSocket: ws,
              nextConnId: 1,
              peers: new Map(),
              lastActiveAt: now,
            }
            this.rooms.set(roomId, room)
          }

          clearTimeout(authTimer)
          role = 'host'
          boundRoom = room
          this.telemetryTracker.recordHostBind(clientIp, roomId, this.currentStatsSnapshot())
          sendControl({ type: 'host_bound', roomId })
          return
        }

        if (frameType === 'client_join') {
          const roomId = msg['roomId']
          const accessToken = msg['accessToken']
          if (typeof roomId !== 'string' || !ROOM_ID_RE.test(roomId) || !isValidSecretString(accessToken)) {
            failAndClose('BAD_FRAME', 'Invalid client_join payload', 1002)
            return
          }

          const room = this.rooms.get(roomId)
          if (!room || !room.hostSocket || room.hostSocket.readyState !== WebSocket.OPEN) {
            failAndClose('HOST_OFFLINE', 'Room host is not online', 1001)
            return
          }

          const accessDigest = sha256DigestUtf8(accessToken)
          // Evaluate both constant-time comparisons unconditionally
          const matchesJoin = timingSafeEqual(accessDigest, room.joinTokenDigest)
          const matchesDoor = timingSafeEqual(accessDigest, room.doorTokenDigest)
          if (!matchesJoin && !matchesDoor) {
            this.telemetryTracker.recordAuthFailure()
            failAndClose('UNAUTHORIZED', 'Invalid relay access token', 1008)
            return
          }

          if (room.peers.size >= this.maxPeersPerRoom) {
            failAndClose('ROOM_LIMIT', 'Room peer limit reached', 1008)
            return
          }

          const connId = this.allocateConnId(room)
          const peer: PeerRecord = { connId, ws, closed: false }
          room.peers.set(connId, peer)
          room.lastActiveAt = now

          clearTimeout(authTimer)
          role = 'peer'
          boundRoom = room
          boundPeer = peer
          this.telemetryTracker.recordClientJoin(clientIp, roomId, this.currentStatsSnapshot())

          // CRITICAL: Notify `hostSocket` (`peer_open`) BEFORE sending `client_joined` to client
          // so `hub-worker` creates the virtual duplex before the client's `ClientHello` arrives!
          const hostOpenJson = JSON.stringify({ type: 'peer_open', connId })
          this.onObservedFrame?.({
            role: 'host',
            direction: 'outbound',
            isBinary: false,
            byteLength: Buffer.byteLength(hostOpenJson),
            data: Buffer.from(hostOpenJson, 'utf8'),
          })
          room.hostSocket.send(hostOpenJson)

          sendControl({ type: 'client_joined', roomId, connId })
          return
        }

        failAndClose('BAD_FRAME', 'First control frame must be host_bind or client_join', 1002)
        return
      }

      if (role === 'host') {
        if (!boundRoom || boundRoom.hostSocket !== ws) return
        if (frameType === 'host_update_tokens') {
          const joinTokenHash = msg['joinTokenHash']
          const doorTokenHash = msg['doorTokenHash']
          if (!isValidSha256Hex(joinTokenHash) || !isValidSha256Hex(doorTokenHash)) {
            failAndClose('BAD_FRAME', 'Invalid host_update_tokens payload', 1002)
            return
          }
          boundRoom.joinTokenDigest = hexToDigest32(joinTokenHash)
          boundRoom.doorTokenDigest = hexToDigest32(doorTokenHash)
          boundRoom.lastActiveAt = now
          return
        }

        if (frameType === 'host_kick_conn') {
          const connId = msg['connId']
          if (!isValidConnId(connId)) {
            failAndClose('BAD_FRAME', 'Invalid host_kick_conn connId', 1002)
            return
          }
          const targetPeer = boundRoom.peers.get(connId)
          if (targetPeer) {
            targetPeer.closed = true
            boundRoom.peers.delete(connId)
            try {
              targetPeer.ws.close(1008, 'kicked_by_host')
            } catch {
              targetPeer.ws.terminate()
            }
          }
          return
        }

        failAndClose('BAD_FRAME', `Unsupported host control frame "${frameType}"`, 1002)
        return
      }

      // `role === 'peer'`: peers cannot send any control frames after `client_join` except `ping`/`pong`
      failAndClose('BAD_FRAME', `Unsupported peer control frame "${frameType}"`, 1002)
    })

    ws.on('error', (err: Error & { code?: string }) => {
      if (err.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') {
        closing = true
      }
    })

    ws.on('close', () => {
      clearTimeout(authTimer)
      this.allSockets.delete(ws)

      if (role === 'host' && boundRoom && boundRoom.hostSocket === ws) {
        boundRoom.hostSocket = undefined
        boundRoom.lastActiveAt = Date.now()
        this.closeAllPeersForHostDrop(boundRoom)
        return
      }

      if (role === 'peer' && boundRoom && boundPeer && !boundPeer.closed) {
        boundPeer.closed = true
        boundRoom.peers.delete(boundPeer.connId)
        const hostWs = boundRoom.hostSocket
        if (hostWs && hostWs.readyState === WebSocket.OPEN) {
          const closeJson = JSON.stringify({
            type: 'peer_close',
            connId: boundPeer.connId,
            reason: 'peer_disconnected',
          })
          this.onObservedFrame?.({
            role: 'host',
            direction: 'outbound',
            isBinary: false,
            byteLength: Buffer.byteLength(closeJson),
            data: Buffer.from(closeJson, 'utf8'),
          })
          hostWs.send(closeJson)
        }
      }
    })
  }

  private closeAllPeersForHostDrop(room: RoomRecord): void {
    const offlineJson = JSON.stringify({
      type: 'relay_error',
      code: 'HOST_OFFLINE',
      message: 'Room host disconnected',
    })
    for (const peer of [...room.peers.values()]) {
      peer.closed = true
      room.peers.delete(peer.connId)
      if (peer.ws.readyState === WebSocket.OPEN) {
        this.onObservedFrame?.({
          role: 'peer',
          direction: 'outbound',
          isBinary: false,
          byteLength: Buffer.byteLength(offlineJson),
          data: Buffer.from(offlineJson, 'utf8'),
        })
        peer.ws.send(offlineJson)
      }
      try {
        peer.ws.close(1001, 'HOST_OFFLINE')
      } catch {
        peer.ws.terminate()
      }
    }
  }

  private allocateConnId(room: RoomRecord): number {
    for (let i = 0; i < 0x1_0000; i++) {
      const candidate = room.nextConnId
      room.nextConnId = candidate >= 0xffff_ffff ? 1 : candidate + 1
      if (!room.peers.has(candidate)) {
        return candidate
      }
    }
    throw new Error('Exhausted connId space on room')
  }

  private ensureRoomCapacity(nowMs: number): boolean {
    if (this.rooms.size < this.maxRooms) return true

    // 1. Evict expired offline reservations first
    for (const [id, r] of this.rooms) {
      if (!r.hostSocket && nowMs - r.lastActiveAt >= this.hostReservationTtlMs) {
        this.rooms.delete(id)
      }
    }
    if (this.rooms.size < this.maxRooms) return true

    // 2. Evict oldest offline room reservation if any
    let oldestOfflineId: string | undefined
    let oldestOfflineAt = Infinity
    for (const [id, r] of this.rooms) {
      if (!r.hostSocket && r.lastActiveAt < oldestOfflineAt) {
        oldestOfflineAt = r.lastActiveAt
        oldestOfflineId = id
      }
    }
    if (oldestOfflineId !== undefined) {
      this.rooms.delete(oldestOfflineId)
      return true
    }

    return false
  }

  private resolveClientIp(req: IncomingMessage): string {
    const remote = req.socket.remoteAddress ?? 'unknown'
    if (!this.trustProxy || !isTrustedProxyAddress(remote)) {
      return normalizeIp(remote)
    }
    const xffHeader = req.headers['x-forwarded-for']
    const rawXff = Array.isArray(xffHeader) ? xffHeader.join(',') : xffHeader
    if (rawXff) {
      const hops = rawXff.split(',').map(part => part.trim()).filter(Boolean)
      const rightmost = hops[hops.length - 1]
      if (rightmost) {
        return normalizeIp(rightmost)
      }
    }
    const xRealIp = req.headers['x-real-ip']
    if (typeof xRealIp === 'string' && xRealIp.trim()) {
      return normalizeIp(xRealIp)
    }
    return normalizeIp(remote)
  }

  private allowIpUpgrade(ip: string): boolean {
    const now = Date.now()
    if (this.ipBuckets.size > 4_096) {
      const cutoff = now - 60_000
      for (const [k, b] of this.ipBuckets) {
        if (b.lastTouchedMs < cutoff) this.ipBuckets.delete(k)
      }
    }
    let bucket = this.ipBuckets.get(ip)
    if (!bucket) {
      bucket = new TokenBucket(this.perIpConnPerSec, this.perIpConnBurst, now)
      this.ipBuckets.set(ip, bucket)
    }
    return bucket.consume(1, now)
  }

  private tickHeartbeat(): void {
    const now = Date.now()
    this.telemetryTracker.rolloverIfNeeded(this.currentStatsSnapshot())
    const pingJson = JSON.stringify({ type: 'ping', ts: now })
    for (const ws of [...this.allSockets]) {
      const lastTouch = (ws as WebSocket & { __relayTouch?: () => number }).__relayTouch?.() ?? now
      if (now - lastTouch > this.heartbeatIntervalMs * 3) {
        ws.terminate()
        continue
      }
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(pingJson)
      }
    }
  }

  private rejectUpgrade(socket: Duplex, statusLine: string, body: string): void {
    try {
      socket.write(
        `HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
      )
    } catch {
      // Ignore write race
    }
    socket.destroy()
  }
}

export async function startBlindRelayServer(opts: BlindRelayOptions = {}): Promise<BlindRelayServer> {
  const srv = new BlindRelayServer(opts)
  await srv.start()
  return srv
}

export interface RelayCliConfig {
  readonly host: string
  readonly port: number
  readonly maxRooms: number
  readonly maxPeersPerRoom: number
  readonly trustProxy: boolean
  readonly statsToken: string | undefined
  readonly help: boolean
}

function parseBoolEnv(raw: string | undefined): boolean {
  if (!raw) return false
  const normalized = raw.trim().toLowerCase()
  return normalized === '1' || normalized === 'true' || normalized === 'yes'
}

export function parseRelayCliArgs(argv: readonly string[]): RelayCliConfig {
  let host = process.env['RELAY_HOST'] ?? '127.0.0.1'
  let port = Number(process.env['RELAY_PORT'] ?? '8787')
  let maxRooms = Number(process.env['RELAY_MAX_ROOMS'] ?? '1024')
  let maxPeersPerRoom = Number(process.env['RELAY_MAX_PEERS'] ?? '64')
  let trustProxy = parseBoolEnv(process.env['RELAY_TRUST_PROXY'])
  let statsToken = process.env['RELAY_STATS_TOKEN']?.trim() || undefined
  let help = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      help = true
    } else if (arg === '--host') {
      const next = argv[++i]
      if (!next) throw new Error('Missing value for --host')
      host = next
    } else if (arg === '--port' || arg === '-p') {
      const next = argv[++i]
      if (!next) throw new Error('Missing value for --port')
      port = Number(next)
    } else if (arg === '--max-rooms') {
      const next = argv[++i]
      if (!next) throw new Error('Missing value for --max-rooms')
      maxRooms = Number(next)
    } else if (arg === '--max-peers-per-room') {
      const next = argv[++i]
      if (!next) throw new Error('Missing value for --max-peers-per-room')
      maxPeersPerRoom = Number(next)
    } else if (arg === '--trust-proxy') {
      trustProxy = true
    } else if (arg === '--no-trust-proxy') {
      trustProxy = false
    } else if (arg === '--stats-token') {
      const next = argv[++i]
      if (!next || !next.trim()) throw new Error('Missing value for --stats-token')
      statsToken = next.trim()
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`)
    }
  }

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid --port value: ${port}`)
  }
  if (!Number.isInteger(maxRooms) || maxRooms < 1) {
    throw new Error(`Invalid --max-rooms value: ${maxRooms}`)
  }
  if (!Number.isInteger(maxPeersPerRoom) || maxPeersPerRoom < 1) {
    throw new Error(`Invalid --max-peers-per-room value: ${maxPeersPerRoom}`)
  }

  return { host, port, maxRooms, maxPeersPerRoom, trustProxy, statsToken, help }
}
