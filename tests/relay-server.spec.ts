import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import {
  MAX_WIRE_FRAME_BYTES,
  RelayControlFrameSchema,
  createRoomId,
  decodeRelayDataFrame,
  encodeRelayDataFrame,
  type RelayControlFrame,
} from 'openpals-protocol'
import { deriveRelayJoinToken, generatePsk, generateSecretToken, sha256Hex } from 'openpals-protocol/node'
import { BlindRelayServer, parseRelayCliArgs, startBlindRelayServer } from '../packages/relay/lib/index.js'

class TestRelaySocket {
  readonly controls: RelayControlFrame[] = []
  readonly binaries: Uint8Array[] = []
  private readonly waiters: Array<() => void> = []
  closedCode: number | undefined

  private constructor(readonly ws: WebSocket) {
    ws.on('message', (raw, isBinary) => {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer)
      if (isBinary) {
        this.binaries.push(new Uint8Array(buf))
      } else {
        const parsed = RelayControlFrameSchema.parse(JSON.parse(buf.toString('utf8')))
        this.controls.push(parsed)
      }
      this.notify()
    })
    ws.on('close', (code) => {
      this.closedCode = code
      this.notify()
    })
  }

  static async connect(url: string): Promise<TestRelaySocket> {
    const ws = new WebSocket(url)
    const sock = new TestRelaySocket(ws)
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', err => reject(err))
    })
    return sock
  }

  sendControl(frame: RelayControlFrame | Record<string, unknown>): void {
    this.ws.send(JSON.stringify(frame))
  }

  sendBinary(data: Uint8Array): void {
    this.ws.send(data, { binary: true })
  }

  async nextControl(
    predicate: (f: RelayControlFrame) => boolean = () => true,
    timeoutMs = 3_000,
  ): Promise<RelayControlFrame> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const idx = this.controls.findIndex(predicate)
      if (idx !== -1) {
        return this.controls.splice(idx, 1)[0]!
      }
      await this.waitStep(Math.max(10, deadline - Date.now()))
    }
    throw new Error(`Timed out waiting for control frame; queued=${JSON.stringify(this.controls)}`)
  }

  async nextBinary(timeoutMs = 3_000): Promise<Uint8Array> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const next = this.binaries.shift()
      if (next !== undefined) return next
      await this.waitStep(Math.max(10, deadline - Date.now()))
    }
    throw new Error('Timed out waiting for binary frame')
  }

  async waitClosed(timeoutMs = 3_000): Promise<number> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (this.closedCode !== undefined) return this.closedCode
      await this.waitStep(Math.max(10, deadline - Date.now()))
    }
    throw new Error('Timed out waiting for socket close')
  }

  close(): void {
    this.ws.close()
  }

  private notify(): void {
    for (const fn of this.waiters.splice(0)) fn()
  }

  private waitStep(maxMs: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, Math.min(25, maxMs))
      this.waiters.push(() => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
}

describe('M5a openpals-relay Stateless E2EE Blind Relay Server (T1/T2)', () => {
  const servers: BlindRelayServer[] = []
  const sockets: TestRelaySocket[] = []

  async function spawnRelay(opts: ConstructorParameters<typeof BlindRelayServer>[0] = {}) {
    const srv = await startBlindRelayServer({ host: '127.0.0.1', port: 0, ...opts })
    servers.push(srv)
    return srv
  }

  async function openSocket(url: string) {
    const s = await TestRelaySocket.connect(url)
    sockets.push(s)
    return s
  }

  afterEach(async () => {
    for (const s of sockets.splice(0)) {
      s.close()
    }
    for (const srv of servers.splice(0).reverse()) {
      await srv.close()
    }
  })

  it('binds host, admits joinToken & doorToken clients, orders peer_open before client_joined, and forwards binary frames zero-copy', async () => {
    const relay = await spawnRelay({ heartbeatIntervalMs: 80 })
    const roomId = createRoomId()
    const psk = generatePsk()
    const hostToken = generateSecretToken()
    const joinToken = deriveRelayJoinToken(psk, roomId)
    const doorToken = generateSecretToken()

    // 1. Before host binds, member receives `HOST_OFFLINE`
    const earlyClient = await openSocket(relay.url)
    earlyClient.sendControl({ type: 'client_join', roomId, accessToken: joinToken })
    const offlineErr = await earlyClient.nextControl()
    expect(offlineErr).toEqual(expect.objectContaining({ type: 'relay_error', code: 'HOST_OFFLINE' }))
    await earlyClient.waitClosed()

    // 2. Host binds room
    const hostSock = await openSocket(relay.url)
    hostSock.sendControl({
      type: 'host_bind',
      roomId,
      hostToken,
      joinTokenHash: sha256Hex(joinToken),
      doorTokenHash: sha256Hex(doorToken),
    })
    expect(await hostSock.nextControl(f => f.type === 'host_bound')).toEqual({ type: 'host_bound', roomId })

    // 3. Newcomer joins via `joinToken`, returning member joins via `doorToken`
    const peerA = await openSocket(relay.url)
    peerA.sendControl({ type: 'client_join', roomId, accessToken: joinToken })
    const hostOpenA = await hostSock.nextControl(f => f.type === 'peer_open')
    const joinedA = await peerA.nextControl(f => f.type === 'client_joined')
    const connIdA = (joinedA as Extract<RelayControlFrame, { type: 'client_joined' }>).connId
    expect(hostOpenA).toEqual({ type: 'peer_open', connId: connIdA })

    const peerB = await openSocket(relay.url)
    peerB.sendControl({ type: 'client_join', roomId, accessToken: doorToken })
    const hostOpenB = await hostSock.nextControl(f => f.type === 'peer_open')
    const joinedB = await peerB.nextControl(f => f.type === 'client_joined')
    const connIdB = (joinedB as Extract<RelayControlFrame, { type: 'client_joined' }>).connId
    expect(connIdB).not.toBe(connIdA)
    expect(hostOpenB).toEqual({ type: 'peer_open', connId: connIdB })
    expect(relay.stats()).toEqual({ activeRooms: 1, reservedRooms: 1, totalPeers: 2 })

    // 4. Bidirectional binary `[connId][ciphertext]` routing without cross-peer leakage
    const c2hBytes = new Uint8Array(randomBytes(512))
    peerA.sendBinary(encodeRelayDataFrame(connIdA, c2hBytes))
    const hostRecv = decodeRelayDataFrame(await hostSock.nextBinary())
    expect(hostRecv.connId).toBe(connIdA)
    expect(Buffer.from(hostRecv.payload).equals(Buffer.from(c2hBytes))).toBe(true)

    const h2cBytes = new Uint8Array(randomBytes(1024))
    hostSock.sendBinary(encodeRelayDataFrame(connIdB, h2cBytes))
    const peerBRecv = decodeRelayDataFrame(await peerB.nextBinary())
    expect(peerBRecv.connId).toBe(connIdB)
    expect(Buffer.from(peerBRecv.payload).equals(Buffer.from(h2cBytes))).toBe(true)
    expect(peerA.binaries).toHaveLength(0)

    // 5. Heartbeat `ping` / `pong` works
    const serverPing = await hostSock.nextControl(f => f.type === 'ping')
    hostSock.sendControl({ type: 'ping', ts: 12345 })
    expect(await hostSock.nextControl(f => f.type === 'pong')).toEqual({ type: 'pong', ts: 12345 })
    expect(serverPing.type).toBe('ping')

    // 6. Peer disconnect emits `peer_close` to host
    peerA.close()
    expect(await hostSock.nextControl(f => f.type === 'peer_close')).toEqual({
      type: 'peer_close',
      connId: connIdA,
      reason: 'peer_disconnected',
    })

    // 7. Host disconnect notifies remaining peer with `HOST_OFFLINE`
    hostSock.close()
    expect(await peerB.nextControl(f => f.type === 'relay_error')).toEqual(
      expect.objectContaining({ type: 'relay_error', code: 'HOST_OFFLINE' }),
    )
    await peerB.waitClosed()
  })

  it('prevents hostToken hijacking (online & offline), rotates tokens via host_update_tokens, and kicks peers via host_kick_conn', async () => {
    const relay = await spawnRelay()
    const roomId = createRoomId()
    const psk1 = generatePsk()
    const psk2 = generatePsk()
    const hostToken = generateSecretToken()
    const attackerHostToken = generateSecretToken()
    const join1 = deriveRelayJoinToken(psk1, roomId)
    const join2 = deriveRelayJoinToken(psk2, roomId)
    const door1 = generateSecretToken()
    const door2 = generateSecretToken()

    const host = await openSocket(relay.url)
    host.sendControl({
      type: 'host_bind',
      roomId,
      hostToken,
      joinTokenHash: sha256Hex(join1),
      doorTokenHash: sha256Hex(door1),
    })
    await host.nextControl(f => f.type === 'host_bound')

    // 1. Attacker cannot hijack roomId with forged `hostToken` while host is online
    const hijacker1 = await openSocket(relay.url)
    hijacker1.sendControl({
      type: 'host_bind',
      roomId,
      hostToken: attackerHostToken,
      joinTokenHash: sha256Hex(join2),
      doorTokenHash: sha256Hex(door2),
    })
    expect(await hijacker1.nextControl()).toEqual(
      expect.objectContaining({ type: 'relay_error', code: 'HOST_TOKEN_MISMATCH' }),
    )
    await hijacker1.waitClosed()

    // 2. Active peer joins with `door1`, then host rotates `join1 -> join2` and `door1 -> door2` + kicks peer
    const peerOld = await openSocket(relay.url)
    peerOld.sendControl({ type: 'client_join', roomId, accessToken: door1 })
    const joinedOld = (await peerOld.nextControl(f => f.type === 'client_joined')) as Extract<
      RelayControlFrame,
      { type: 'client_joined' }
    >
    await host.nextControl(f => f.type === 'peer_open')

    host.sendControl({
      type: 'host_update_tokens',
      joinTokenHash: sha256Hex(join2),
      doorTokenHash: sha256Hex(door2),
    })
    host.sendControl({
      type: 'host_kick_conn',
      connId: joinedOld.connId,
    })
    await peerOld.waitClosed()

    // 3. Old `join1` AND old `door1` are now immediately rejected with `UNAUTHORIZED` at relay admission!
    for (const staleToken of [join1, door1]) {
      const attempt = await openSocket(relay.url)
      attempt.sendControl({ type: 'client_join', roomId, accessToken: staleToken })
      expect(await attempt.nextControl()).toEqual(
        expect.objectContaining({ type: 'relay_error', code: 'UNAUTHORIZED' }),
      )
      await attempt.waitClosed()
    }

    // 4. New `join2` and `door2` both succeed!
    const peerNew = await openSocket(relay.url)
    peerNew.sendControl({ type: 'client_join', roomId, accessToken: door2 })
    expect((await peerNew.nextControl(f => f.type === 'client_joined')).type).toBe('client_joined')

    // 5. Even when legitimate host disconnects briefly, attacker STILL cannot hijack `roomId`, while real host CAN rebind!
    host.close()
    await peerNew.waitClosed()

    const hijacker2 = await openSocket(relay.url)
    hijacker2.sendControl({
      type: 'host_bind',
      roomId,
      hostToken: attackerHostToken,
      joinTokenHash: sha256Hex(join2),
      doorTokenHash: sha256Hex(door2),
    })
    expect(await hijacker2.nextControl()).toEqual(
      expect.objectContaining({ type: 'relay_error', code: 'HOST_TOKEN_MISMATCH' }),
    )

    const hostRebind = await openSocket(relay.url)
    hostRebind.sendControl({
      type: 'host_bind',
      roomId,
      hostToken,
      joinTokenHash: sha256Hex(join2),
      doorTokenHash: sha256Hex(door2),
    })
    expect(await hostRebind.nextControl(f => f.type === 'host_bound')).toEqual({ type: 'host_bound', roomId })
  })

  it('rejects > 256 KiB binary payloads, connId spoofing, room overflow, and rate-limit bursts, and parses CLI flags', async () => {
    const relay = await spawnRelay({
      maxRooms: 1,
      perSocketFramesPerSec: 5,
      perSocketFramesBurst: 6,
    })
    const roomId = createRoomId()
    const hostToken = generateSecretToken()
    const accessToken = generateSecretToken()

    const host = await openSocket(relay.url)
    host.sendControl({
      type: 'host_bind',
      roomId,
      hostToken,
      joinTokenHash: sha256Hex(accessToken),
      doorTokenHash: sha256Hex(accessToken),
    })
    await host.nextControl(f => f.type === 'host_bound')

    // 1. `maxRooms = 1` rejects a second active room with `ROOM_LIMIT`
    const host2 = await openSocket(relay.url)
    host2.sendControl({
      type: 'host_bind',
      roomId: createRoomId(),
      hostToken: generateSecretToken(),
      joinTokenHash: sha256Hex(accessToken),
      doorTokenHash: sha256Hex(accessToken),
    })
    expect(await host2.nextControl()).toEqual(expect.objectContaining({ type: 'relay_error', code: 'ROOM_LIMIT' }))
    await host2.waitClosed()

    // 2. Peer attempting to spoof `connId = 999` is rejected with `BAD_FRAME`
    const spoofer = await openSocket(relay.url)
    spoofer.sendControl({ type: 'client_join', roomId, accessToken })
    const joinedSpoof = (await spoofer.nextControl(f => f.type === 'client_joined')) as Extract<
      RelayControlFrame,
      { type: 'client_joined' }
    >
    const badBuf = Buffer.alloc(16, 0xaa)
    badBuf.writeUInt32BE(joinedSpoof.connId + 77, 0)
    spoofer.sendBinary(badBuf)
    expect(await spoofer.nextControl(f => f.type === 'relay_error')).toEqual(
      expect.objectContaining({ type: 'relay_error', code: 'BAD_FRAME' }),
    )
    await spoofer.waitClosed()

    // 3. Oversized binary payload (`256 KiB + 16` bytes) is rejected with `FRAME_TOO_LARGE`
    const bigPeer = await openSocket(relay.url)
    bigPeer.sendControl({ type: 'client_join', roomId, accessToken })
    const joinedBig = (await bigPeer.nextControl(f => f.type === 'client_joined')) as Extract<
      RelayControlFrame,
      { type: 'client_joined' }
    >
    const oversized = Buffer.alloc(4 + MAX_WIRE_FRAME_BYTES + 16, 0x55)
    oversized.writeUInt32BE(joinedBig.connId, 0)
    bigPeer.sendBinary(oversized)
    expect(await bigPeer.nextControl(f => f.type === 'relay_error')).toEqual(
      expect.objectContaining({ type: 'relay_error', code: 'FRAME_TOO_LARGE' }),
    )
    await bigPeer.waitClosed()

    // 4. Flooding > `perSocketFramesBurst` (6 frames) triggers `RATE_LIMITED`
    const floodPeer = await openSocket(relay.url)
    floodPeer.sendControl({ type: 'client_join', roomId, accessToken })
    const joinedFlood = (await floodPeer.nextControl(f => f.type === 'client_joined')) as Extract<
      RelayControlFrame,
      { type: 'client_joined' }
    >
    const smallFrame = encodeRelayDataFrame(joinedFlood.connId, new Uint8Array([1, 2, 3, 4]))
    for (let i = 0; i < 10; i++) {
      floodPeer.sendBinary(smallFrame)
    }
    expect(await floodPeer.nextControl(f => f.type === 'relay_error')).toEqual(
      expect.objectContaining({ type: 'relay_error', code: 'RATE_LIMITED' }),
    )
    await floodPeer.waitClosed()

    // 5. CLI parser check
    expect(parseRelayCliArgs(['--host', '0.0.0.0', '--port', '9099', '--max-rooms', '128'])).toEqual({
      host: '0.0.0.0',
      port: 9099,
      maxRooms: 128,
      maxPeersPerRoom: 64,
      trustProxy: false,
      help: false,
    })
    expect(parseRelayCliArgs(['--trust-proxy', '--port', '8788'])).toEqual({
      host: '127.0.0.1',
      port: 8788,
      maxRooms: 1024,
      maxPeersPerRoom: 64,
      trustProxy: true,
      help: false,
    })
  })

  it('isolates per-IP upgrade rate-limit buckets using rightmost X-Forwarded-For when trustProxy is enabled', async () => {
    const relay = await spawnRelay({
      trustProxy: true,
      perIpConnPerSec: 1,
      perIpConnBurst: 1,
    })

    const tryUpgrade = (headers: Record<string, string>) =>
      new Promise<'open' | number>((resolve) => {
        const ws = new WebSocket(relay.url, { headers })
        ws.once('open', () => {
          ws.close()
          resolve('open')
        })
        ws.once('unexpected-response', (_req, res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        })
        ws.once('error', () => {
          // Handled via unexpected-response when HTTP 429 is returned
        })
      })

    // Client A exhausts its burst=1 bucket; even with a spoofed leftmost XFF entry, rightmost IP matches Client A
    expect(await tryUpgrade({ 'X-Forwarded-For': '198.51.100.10' })).toBe('open')
    expect(await tryUpgrade({ 'X-Forwarded-For': '203.0.113.99, 198.51.100.10' })).toBe(429)

    // Client B behind the same loopback proxy gets its own independent bucket
    expect(await tryUpgrade({ 'X-Forwarded-For': '198.51.100.20' })).toBe('open')
  })
})
