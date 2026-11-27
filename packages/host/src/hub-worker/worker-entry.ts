import { createServer, type IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { parentPort, workerData } from 'node:worker_threads'
import {
  AuthDecisionSchema,
  HeartbeatFrameSchema,
  MAX_WIRE_FRAME_BYTES,
  PeerToHubFrameSchema,
  type AuthDecision,
  type ClientEphemeralFrame,
  type CommandFrame,
  type HubToPeerFrame,
  type NodeId,
  type RoomId,
  type SyncFrame,
} from '@dsh-multiplayer/protocol'
import {
  computeSasCode,
  deriveNodeId,
  hostHandshake,
  type HostedRoomSecurity,
  type SecureChannel,
  type VerifiedAuthRequest,
} from '@dsh-multiplayer/protocol/node'
import { WebSocketServer } from 'ws'
import { WebSocketFrameDuplex } from '../transport/ws-duplex.js'
import { RelayRoomHostClient } from './relay-host-client.js'

export interface HubWorkerInitData {
  readonly listenHost?: string
  readonly listenPort?: number
  /** When true, defer `server.listen` until `{ t: 'listen' }` so relay-only hosts open zero inbound ports. */
  readonly lazyListen?: boolean
  readonly handshakePerIpPerSec?: number
  readonly handshakePerIpBurst?: number
  readonly maxConcurrentHandshakes?: number
  readonly handshakeTimeoutMs?: number
  readonly heartbeatIntervalMs?: number
}

/** Main thread -> `hub-worker` IPC contract (L2 §2.4, plus P0 V4 `ping`/`shutdown` compatibility). */
export type MainToWorker =
  | { t: 'listen' }
  | { t: 'rooms'; rooms: HostedRoomSecurity[] }
  | { t: 'auth_result'; connKey: string; decision: AuthDecision }
  | { t: 'send'; connKeys: string[]; frame: HubToPeerFrame }
  | { t: 'kick'; connKey: string; reason: string }
  | { t: 'relay_tokens'; roomId: RoomId; joinTokenHash: string; doorTokenHash: string }
  | { t: 'ping'; id: string }
  | { t: 'shutdown' }

/** `hub-worker` -> Main thread IPC contract (only decrypted & Zod-validated frames cross IPC, L2 §2.4). */
export type WorkerToMain =
  | { t: 'ready'; nodeIdSample: string; sasSample: string }
  | { t: 'listening'; host: string; port: number; nodeIdSample: string; sasSample: string }
  | { t: 'relay_bound'; roomId: RoomId }
  | { t: 'auth'; connKey: string; roomId: RoomId; req: VerifiedAuthRequest; sas?: string }
  | { t: 'frame'; connKey: string; roomId: RoomId; nodeId: NodeId; frame: SyncFrame | CommandFrame | ClientEphemeralFrame }
  | { t: 'closed'; connKey: string; roomId: RoomId; reason: string }
  | { t: 'pong'; id: string }

/** Backwards-compatible aliases kept until M7 retires P0 stubs. */
export type WorkerInbound = MainToWorker
export type WorkerOutbound = WorkerToMain

interface ActiveWorkerConn {
  readonly connKey: string
  readonly roomId: RoomId
  readonly nodeId: NodeId
  readonly channel: SecureChannel
  authenticated: boolean
  lastPongMs: number
  pairingTimer: ReturnType<typeof setTimeout> | undefined
}

class IpHandshakeLimiter {
  private readonly buckets = new Map<string, { tokens: number; lastMs: number }>()

  constructor(
    private readonly ratePerSec: number,
    private readonly burst: number,
  ) {}

  allow(ip: string, nowMs = Date.now()): boolean {
    if (this.buckets.size > 4_096) {
      // Bound memory against random source IP churn
      const cutoff = nowMs - 60_000
      for (const [k, v] of this.buckets) {
        if (v.lastMs < cutoff) this.buckets.delete(k)
      }
    }
    const cur = this.buckets.get(ip)
    if (!cur) {
      this.buckets.set(ip, { tokens: Math.max(0, this.burst - 1), lastMs: nowMs })
      return this.burst >= 1
    }
    const elapsedSec = Math.max(0, (nowMs - cur.lastMs) / 1000)
    const refilled = Math.min(this.burst, cur.tokens + elapsedSec * this.ratePerSec)
    if (refilled < 1) return false
    cur.tokens = refilled - 1
    cur.lastMs = nowMs
    return true
  }
}

if (!parentPort) {
  throw new Error('hub-worker must run inside worker_threads')
}
const port = parentPort

const init: HubWorkerInitData = (workerData as HubWorkerInitData | null) ?? {}
const listenHost = init.listenHost ?? '127.0.0.1'
const requestedPort = init.listenPort ?? 0
const maxConcurrentHandshakes = init.maxConcurrentHandshakes ?? 64
const handshakeTimeoutMs = init.handshakeTimeoutMs ?? 10_000
const heartbeatIntervalMs = init.heartbeatIntervalMs ?? 25_000

const ipLimiter = new IpHandshakeLimiter(
  init.handshakePerIpPerSec ?? 15,
  init.handshakePerIpBurst ?? 40,
)

const rooms = new Map<RoomId, HostedRoomSecurity>()
const relayClients = new Map<RoomId, RelayRoomHostClient>()
const conns = new Map<string, ActiveWorkerConn>()
let nextConnSeq = 0
let inFlightHandshakes = 0
let serverStarted = false
let serverListening = false
let shuttingDown = false

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: MAX_WIRE_FRAME_BYTES + 4096,
})

const server = createServer((_req, res) => {
  res.writeHead(426, { 'Content-Type': 'text/plain; charset=utf-8' })
  res.end('Upgrade Required')
})
server.headersTimeout = 10_000
server.requestTimeout = 10_000

function rejectUpgrade(socket: Duplex, statusLine: string, body: string): void {
  try {
    socket.write(
      `HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    )
  } catch {
    // Ignore write failure
  }
  socket.destroy()
}

function registerVerifiedConnection(params: {
  roomId: RoomId
  req: VerifiedAuthRequest
  channel: SecureChannel
  sas?: string
}): void {
  const { roomId, req, channel, sas } = params
  if (shuttingDown || !rooms.has(roomId)) {
    channel.close('room_closed')
    return
  }

  const connKey = `c_${++nextConnSeq}`
  const conn: ActiveWorkerConn = {
    connKey,
    roomId,
    nodeId: req.nodeId,
    channel,
    authenticated: false,
    lastPongMs: Date.now(),
    pairingTimer: setTimeout(() => {
      if (!conn.authenticated) {
        channel.close('pairing_worker_timeout')
      }
    }, 195_000),
  }
  conn.pairingTimer?.unref?.()
  conns.set(connKey, conn)

  channel.onFrame((rawFrame) => {
    if (!conns.has(connKey)) return

    if (!conn.authenticated) {
      // During Auth/PairingPending only encrypted ping/pong keepalives are allowed (L1 §4.2)
      const hb = HeartbeatFrameSchema.safeParse(rawFrame)
      if (!hb.success) {
        channel.close('pre_auth_frame_rejected')
        return
      }
      conn.lastPongMs = Date.now()
      if (hb.data.kind === 'ping') {
        channel.send({ kind: 'pong', ts: hb.data.ts })
      }
      return
    }

    const parsed = PeerToHubFrameSchema.safeParse(rawFrame)
    if (!parsed.success) {
      channel.close('invalid_peer_frame')
      return
    }
    const frame = parsed.data
    conn.lastPongMs = Date.now()
    if (frame.kind === 'ping') {
      channel.send({ kind: 'pong', ts: frame.ts })
      return
    }
    if (frame.kind === 'pong') {
      return
    }

    port.postMessage({
      t: 'frame',
      connKey,
      roomId,
      nodeId: conn.nodeId,
      frame,
    } satisfies WorkerToMain)
  })

  channel.onClose((reason) => {
    const existing = conns.get(connKey)
    if (!existing) return
    conns.delete(connKey)
    if (existing.pairingTimer !== undefined) {
      clearTimeout(existing.pairingTimer)
    }
    port.postMessage({
      t: 'closed',
      connKey,
      roomId,
      reason,
    } satisfies WorkerToMain)
  })

  port.postMessage({
    t: 'auth',
    connKey,
    roomId,
    req,
    ...(sas === undefined ? {} : { sas }),
  } satisfies WorkerToMain)
}

server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
  if (shuttingDown) {
    rejectUpgrade(socket, '503 Service Unavailable', 'shutting down')
    return
  }
  const remoteIp = req.socket.remoteAddress ?? 'unknown'
  if (inFlightHandshakes >= maxConcurrentHandshakes || !ipLimiter.allow(remoteIp)) {
    rejectUpgrade(socket, '429 Too Many Requests', 'rate limited')
    return
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    const duplex = new WebSocketFrameDuplex(ws)
    inFlightHandshakes++
    void hostHandshake(duplex, id => rooms.get(id), { handshakeTimeoutMs })
      .then((res) => {
        registerVerifiedConnection(res)
      })
      .catch(() => {
        // Invalid handshakes are dropped inside worker without disturbing main thread (L1 §4.2 line 334)
        duplex.close('handshake_failed')
      })
      .finally(() => {
        inFlightHandshakes = Math.max(0, inFlightHandshakes - 1)
      })
  })
})

const heartbeatTimer = setInterval(() => {
  const now = Date.now()
  for (const conn of conns.values()) {
    if (now - conn.lastPongMs > heartbeatIntervalMs * 3) {
      conn.channel.close('heartbeat_timeout')
      continue
    }
    conn.channel.send({ kind: 'ping', ts: now })
  }
}, heartbeatIntervalMs)
heartbeatTimer.unref?.()

const sampleBytes = new Uint8Array(32).fill(0x42)

function startInboundServer(): void {
  if (serverStarted || shuttingDown) return
  serverStarted = true
  server.listen(requestedPort, listenHost, () => {
    serverListening = true
    const addr = server.address()
    const actualPort = typeof addr === 'object' && addr !== null ? addr.port : 0
    const actualHost = typeof addr === 'object' && addr !== null ? addr.address : listenHost
    port.postMessage({
      t: 'listening',
      host: actualHost,
      port: actualPort,
      nodeIdSample: deriveNodeId(sampleBytes),
      sasSample: computeSasCode(sampleBytes),
    } satisfies WorkerToMain)
  })
}

function syncRelayClients(): void {
  // Tear down relay host clients for removed or non-relay rooms
  for (const [roomId, client] of [...relayClients.entries()]) {
    const sec = rooms.get(roomId)
    if (!sec?.relay || !client.matchesEndpoint(sec.relay.url, sec.relay.hostToken)) {
      relayClients.delete(roomId)
      client.close()
    }
  }

  for (const [roomId, sec] of rooms) {
    if (!sec.relay) continue
    const existing = relayClients.get(roomId)
    if (existing) {
      existing.updateTokens(sec.relay.joinTokenHash, sec.relay.doorTokenHash)
      continue
    }
    const client = new RelayRoomHostClient({
      roomId,
      url: sec.relay.url,
      hostToken: sec.relay.hostToken,
      joinTokenHash: sec.relay.joinTokenHash,
      doorTokenHash: sec.relay.doorTokenHash,
      onBound: (boundRoomId) => {
        port.postMessage({ t: 'relay_bound', roomId: boundRoomId } satisfies WorkerToMain)
      },
      onPeerDuplex: (duplex) => {
        if (shuttingDown || inFlightHandshakes >= maxConcurrentHandshakes) {
          duplex.close('handshake_busy')
          return
        }
        inFlightHandshakes++
        // Restrict room lookup strictly to `roomId` so a peer on Room A's relay tunnel cannot cross into Room B!
        void hostHandshake(duplex, id => (id === roomId ? rooms.get(id) : undefined), { handshakeTimeoutMs })
          .then((res) => {
            registerVerifiedConnection(res)
          })
          .catch(() => {
            duplex.close('handshake_failed')
          })
          .finally(() => {
            inFlightHandshakes = Math.max(0, inFlightHandshakes - 1)
          })
      },
    })
    relayClients.set(roomId, client)
  }
}

if (init.lazyListen) {
  port.postMessage({
    t: 'ready',
    nodeIdSample: deriveNodeId(sampleBytes),
    sasSample: computeSasCode(sampleBytes),
  } satisfies WorkerToMain)
} else {
  startInboundServer()
}

port.on('message', (msg: MainToWorker) => {
  switch (msg.t) {
    case 'listen': {
      startInboundServer()
      break
    }

    case 'ping': {
      port.postMessage({ t: 'pong', id: msg.id } satisfies WorkerToMain)
      break
    }

    case 'rooms': {
      const nextIds = new Set<RoomId>()
      rooms.clear()
      for (const sec of msg.rooms) {
        nextIds.add(sec.roomId)
        rooms.set(sec.roomId, {
          roomId: sec.roomId,
          psk: new Uint8Array(sec.psk),
          captainPrivateKeyPkcs8: new Uint8Array(sec.captainPrivateKeyPkcs8),
          ...(sec.relay === undefined ? {} : { relay: sec.relay }),
        })
      }
      syncRelayClients()
      // Disconnect active connections belonging to any room no longer hosted
      for (const conn of [...conns.values()]) {
        if (!nextIds.has(conn.roomId)) {
          conn.channel.close('room_stopped')
        }
      }
      break
    }

    case 'relay_tokens': {
      const existing = rooms.get(msg.roomId)
      if (existing?.relay) {
        rooms.set(msg.roomId, {
          ...existing,
          relay: {
            ...existing.relay,
            joinTokenHash: msg.joinTokenHash,
            doorTokenHash: msg.doorTokenHash,
          },
        })
      }
      relayClients.get(msg.roomId)?.updateTokens(msg.joinTokenHash, msg.doorTokenHash)
      break
    }

    case 'auth_result': {
      const conn = conns.get(msg.connKey)
      if (!conn) break
      const parsed = AuthDecisionSchema.safeParse(msg.decision)
      if (!parsed.success) {
        conn.channel.close('invalid_auth_decision')
        break
      }
      const decision = parsed.data
      if (decision.kind === 'pairing') {
        conn.channel.send({ kind: 'auth.pairing', expiresInSec: decision.expiresInSec })
        break
      }
      if (decision.kind === 'rejected') {
        if (conn.pairingTimer !== undefined) {
          clearTimeout(conn.pairingTimer)
          conn.pairingTimer = undefined
        }
        conn.channel.send({
          kind: 'auth.rejected',
          code: decision.code,
          ...(decision.message === undefined ? {} : { message: decision.message }),
        })
        conn.channel.close(`auth_rejected:${decision.code}`)
        break
      }
      // `accepted`: flip `authenticated = true` BEFORE sending `auth.accepted` so immediate `sync.hello` succeeds!
      if (conn.pairingTimer !== undefined) {
        clearTimeout(conn.pairingTimer)
        conn.pairingTimer = undefined
      }
      conn.authenticated = true
      conn.lastPongMs = Date.now()
      conn.channel.send({
        kind: 'auth.accepted',
        roomId: conn.roomId,
        role: decision.role,
        actor: decision.actor,
        relayDoorToken: decision.relayDoorToken,
      })
      break
    }

    case 'send': {
      for (const key of msg.connKeys) {
        const conn = conns.get(key)
        if (conn?.authenticated) {
          conn.channel.send(msg.frame)
        }
      }
      break
    }

    case 'kick': {
      const conn = conns.get(msg.connKey)
      if (conn) {
        conn.channel.close(msg.reason)
      }
      break
    }

    case 'shutdown': {
      if (shuttingDown) break
      shuttingDown = true
      clearInterval(heartbeatTimer)
      for (const client of [...relayClients.values()]) {
        client.close()
      }
      relayClients.clear()
      for (const conn of [...conns.values()]) {
        conn.channel.close('worker_shutdown')
      }
      wss.close()
      if (serverListening) {
        server.close(() => {
          port.close()
        })
      } else {
        port.close()
      }
      break
    }
  }
})
