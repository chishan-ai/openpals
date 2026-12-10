import { createHash } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import {
  BlindRelayServer,
  RelayTelemetry,
  parseRelayCliArgs,
  startBlindRelayServer,
  type RelayTelemetrySnapshot,
} from '../packages/relay/lib/index.js'

const activeRelays: BlindRelayServer[] = []
const activeSockets: WebSocket[] = []

afterEach(async () => {
  for (const ws of activeSockets.splice(0)) {
    try {
      ws.terminate()
    } catch {
      // Ignore cleanup errors
    }
  }
  for (const relay of activeRelays.splice(0)) {
    await relay.close()
  }
})

function sha256Hex(val: string): string {
  return createHash('sha256').update(Buffer.from(val, 'utf8')).digest('hex')
}

interface HttpResp {
  readonly statusCode: number
  readonly headers: Record<string, string | string[] | undefined>
  readonly body: string
}

function httpGet(
  addr: { host: string; port: number },
  path: string,
  headers: Record<string, string> = {},
): Promise<HttpResp> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: addr.host,
        port: addr.port,
        path,
        method: 'GET',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', reject)
    req.end()
  })
}

function openWs(url: string, headers?: Record<string, string>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { ...(headers ? { headers } : {}) })
    activeSockets.push(ws)
    ws.once('open', () => resolve(ws))
    ws.once('error', reject)
  })
}

function nextJsonFrame(ws: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const onMsg = (raw: WebSocket.RawData, isBinary: boolean) => {
      if (isBinary) return
      cleanup()
      resolve(JSON.parse(raw.toString()) as Record<string, unknown>)
    }
    const onErr = (err: Error) => {
      cleanup()
      reject(err)
    }
    const onClose = () => {
      cleanup()
      reject(new Error('WebSocket closed before expected JSON frame'))
    }
    const cleanup = () => {
      ws.off('message', onMsg)
      ws.off('error', onErr)
      ws.off('close', onClose)
    }
    ws.on('message', onMsg)
    ws.once('error', onErr)
    ws.once('close', onClose)
  })
}

function nextBinaryFrame(ws: WebSocket): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const onMsg = (raw: WebSocket.RawData, isBinary: boolean) => {
      if (!isBinary) return
      cleanup()
      resolve(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer))
    }
    const onErr = (err: Error) => {
      cleanup()
      reject(err)
    }
    const cleanup = () => {
      ws.off('message', onMsg)
      ws.off('error', onErr)
    }
    ws.on('message', onMsg)
    ws.once('error', onErr)
  })
}

describe('RelayTelemetry unit behavior', () => {
  it('rolls over across UTC days, preserves yesterday & recentDays (max 30), and carries over live peaks', () => {
    let nowMs = Date.parse('2026-12-01T10:00:00.000Z')
    const tracker = new RelayTelemetry({ now: () => nowMs })

    tracker.recordHostBind('203.0.113.10', 'room_alpha', {
      activeRooms: 1,
      reservedRooms: 1,
      totalPeers: 0,
      totalConnections: 1,
    })
    tracker.recordClientJoin('203.0.113.20', 'room_alpha', {
      activeRooms: 1,
      reservedRooms: 1,
      totalPeers: 2,
      totalConnections: 3,
    })

    const day1Snap = tracker.snapshot({
      activeRooms: 1,
      reservedRooms: 1,
      totalPeers: 2,
      totalConnections: 3,
    })
    expect(day1Snap.today.date).toBe('2026-12-01')
    expect(day1Snap.today.uniqueIps).toBe(2)
    expect(day1Snap.today.uniqueRooms).toBe(1)
    expect(day1Snap.yesterday).toBeNull()
    expect(day1Snap.recentDays).toHaveLength(0)

    // Advance to next UTC day while room & peers remain connected
    nowMs = Date.parse('2026-12-02T00:05:00.000Z')
    const day2Snap = tracker.snapshot({
      activeRooms: 1,
      reservedRooms: 1,
      totalPeers: 2,
      totalConnections: 3,
    })
    expect(day2Snap.today.date).toBe('2026-12-02')
    expect(day2Snap.today.uniqueIps).toBe(0)
    expect(day2Snap.today.peakActiveRooms).toBe(1)
    expect(day2Snap.today.peakTotalPeers).toBe(2)
    expect(day2Snap.yesterday?.date).toBe('2026-12-01')
    expect(day2Snap.yesterday?.uniqueIps).toBe(2)
    expect(day2Snap.yesterday?.peakTotalPeers).toBe(2)
    expect(day2Snap.recentDays.map(d => d.date)).toEqual(['2026-12-01'])

    // Skip two days with no traffic (2026-12-02 -> 2026-12-04): yesterday must be null
    nowMs = Date.parse('2026-12-04T08:00:00.000Z')
    const day4Snap = tracker.snapshot({
      activeRooms: 0,
      reservedRooms: 0,
      totalPeers: 0,
      totalConnections: 0,
    })
    expect(day4Snap.today.date).toBe('2026-12-04')
    expect(day4Snap.yesterday).toBeNull()
    expect(day4Snap.recentDays.map(d => d.date)).toEqual(['2026-12-02', '2026-12-01'])

    // Advance 35 more consecutive days to verify 30-day cap
    for (let i = 1; i <= 35; i++) {
      nowMs += 86_400_000
      tracker.rolloverIfNeeded({
        activeRooms: 0,
        reservedRooms: 0,
        totalPeers: 0,
        totalConnections: 0,
      })
    }
    const cappedHistorySnap = tracker.snapshot({
      activeRooms: 0,
      reservedRooms: 0,
      totalPeers: 0,
      totalConnections: 0,
    })
    expect(cappedHistorySnap.recentDays).toHaveLength(30)
    expect(cappedHistorySnap.yesterday).not.toBeNull()
  })

  it('enforces maxTrackedHashesPerDay memory cap and marks today.capped = true', () => {
    const tracker = new RelayTelemetry({
      maxTrackedHashesPerDay: 2,
      now: () => Date.parse('2026-12-05T12:00:00.000Z'),
    })
    const cur = { activeRooms: 1, reservedRooms: 1, totalPeers: 1, totalConnections: 2 }

    tracker.recordClientJoin('198.51.100.1', 'room_one', cur)
    tracker.recordClientJoin('198.51.100.2', 'room_two', cur)
    expect(tracker.snapshot(cur).today.capped).toBe(false)
    expect(tracker.snapshot(cur).today.uniqueIps).toBe(2)

    // 3rd distinct IP hits cap
    tracker.recordClientJoin('198.51.100.3', 'room_three', cur)
    const snap = tracker.snapshot(cur)
    expect(snap.today.capped).toBe(true)
    expect(snap.today.uniqueIps).toBe(2)
    expect(snap.today.uniqueRooms).toBe(2)
    expect(snap.today.clientJoins).toBe(3)
  })
})

describe('BlindRelayServer telemetry endpoints & access control', () => {
  it('tracks authenticated unique IPs/rooms, relayed bytes, failures, and leaks no plaintext IP or roomId', async () => {
    let nowMs = Date.parse('2026-12-08T15:00:00.000Z')
    const relay = await startBlindRelayServer({
      host: '127.0.0.1',
      port: 0,
      trustProxy: true,
      perIpConnPerSec: 1,
      perIpConnBurst: 10,
      now: () => nowMs,
    })
    activeRelays.push(relay)
    const addr = relay.address!

    const roomId = 'room_telemetry_secret_01'
    const hostToken = 'host_secret_token_0123456789'
    const joinToken = 'join_secret_token_0123456789'
    const doorToken = 'door_secret_token_0123456789'

    // 1. Host connects from IP 203.0.113.10
    const hostWs = await openWs(relay.url, { 'X-Forwarded-For': '203.0.113.10' })
    const boundPromise = nextJsonFrame(hostWs)
    hostWs.send(JSON.stringify({
      type: 'host_bind',
      roomId,
      hostToken,
      joinTokenHash: sha256Hex(joinToken),
      doorTokenHash: sha256Hex(doorToken),
    }))
    expect((await boundPromise)['type']).toBe('host_bound')

    // 2. Peer 1 connects from IP 198.51.100.21
    const peer1Ws = await openWs(relay.url, { 'X-Forwarded-For': '198.51.100.21' })
    const peer1OpenOnHost = nextJsonFrame(hostWs)
    const peer1Joined = nextJsonFrame(peer1Ws)
    peer1Ws.send(JSON.stringify({ type: 'client_join', roomId, accessToken: joinToken }))
    const joinedFrame1 = await peer1Joined
    expect(joinedFrame1['type']).toBe('client_joined')
    const connId1 = joinedFrame1['connId'] as number
    await peer1OpenOnHost

    // 3. Peer 2 connects from SAME IP as host (203.0.113.10) — should dedup in uniqueIps!
    const peer2Ws = await openWs(relay.url, { 'X-Forwarded-For': '203.0.113.10' })
    const peer2OpenOnHost = nextJsonFrame(hostWs)
    const peer2Joined = nextJsonFrame(peer2Ws)
    peer2Ws.send(JSON.stringify({ type: 'client_join', roomId, accessToken: doorToken }))
    expect((await peer2Joined)['type']).toBe('client_joined')
    await peer2OpenOnHost

    // 4. Unauthenticated bad token from scanner IP 192.0.2.99 — must count authFailures, NOT uniqueIps
    const badWs = await openWs(relay.url, { 'X-Forwarded-For': '192.0.2.99' })
    const badErr = nextJsonFrame(badWs)
    badWs.send(JSON.stringify({ type: 'client_join', roomId, accessToken: 'wrong_secret_token_0123456789' }))
    expect((await badErr)['code']).toBe('UNAUTHORIZED')

    // 5. Relay one binary frame peer1 -> host and one host -> peer1
    const payload = Buffer.alloc(4 + 60, 0xab)
    payload.writeUInt32BE(connId1, 0)
    const hostBinPromise = nextBinaryFrame(hostWs)
    peer1Ws.send(payload, { binary: true })
    expect((await hostBinPromise).byteLength).toBe(64)

    const peerBinPromise = nextBinaryFrame(peer1Ws)
    hostWs.send(payload, { binary: true })
    expect((await peerBinPromise).byteLength).toBe(64)

    // 6. Query /stats directly via loopback
    nowMs += 15_000
    const statsResp = await httpGet(addr, '/stats')
    expect(statsResp.statusCode).toBe(200)
    expect(statsResp.headers['cache-control']).toBe('no-store')
    const snap = JSON.parse(statsResp.body) as RelayTelemetrySnapshot

    expect(snap.uptimeSeconds).toBe(15)
    expect(snap.current.activeRooms).toBe(1)
    expect(snap.current.totalPeers).toBe(2)
    expect(snap.totals.wsUpgrades).toBe(4)
    expect(snap.totals.hostBinds).toBe(1)
    expect(snap.totals.clientJoins).toBe(2)
    expect(snap.totals.authFailures).toBe(1)
    expect(snap.totals.binaryFramesRelayed).toBe(2)
    expect(snap.totals.binaryBytesRelayed).toBe(128)

    expect(snap.today.date).toBe('2026-12-08')
    expect(snap.today.uniqueIps).toBe(2) // 203.0.113.10 + 198.51.100.21 (scanner 192.0.2.99 excluded)
    expect(snap.today.uniqueHostIps).toBe(1)
    expect(snap.today.uniquePeerIps).toBe(2)
    expect(snap.today.uniqueRooms).toBe(1)
    expect(snap.today.peakActiveRooms).toBe(1)
    expect(snap.today.peakTotalPeers).toBe(2)
    expect(snap.today.binaryFramesRelayed).toBe(2)
    expect(snap.today.binaryBytesRelayed).toBe(128)
    expect(snap.today.capped).toBe(false)

    // Privacy check: zero plaintext IPs, roomIds, or tokens in /stats or /metrics
    const metricsResp = await httpGet(addr, '/metrics')
    expect(metricsResp.statusCode).toBe(200)
    expect(metricsResp.headers['content-type']).toContain('text/plain')
    expect(metricsResp.body).toContain('openpals_relay_today_unique_ips 2')
    expect(metricsResp.body).toContain('openpals_relay_today_unique_rooms 1')
    expect(metricsResp.body).toContain('openpals_relay_binary_bytes_total 128')

    for (const text of [statsResp.body, metricsResp.body]) {
      expect(text).not.toContain('203.0.113.10')
      expect(text).not.toContain('198.51.100.21')
      expect(text).not.toContain('192.0.2.99')
      expect(text).not.toContain(roomId)
      expect(text).not.toContain(hostToken)
      expect(text).not.toContain(joinToken)
    }
  })

  it('enforces loopback/private-only default access and optional Bearer token authentication', async () => {
    // 1. Without statsToken: direct loopback allowed, proxied requests rejected with 403
    const noTokenRelay = await startBlindRelayServer({ host: '127.0.0.1', port: 0, trustProxy: true })
    activeRelays.push(noTokenRelay)
    const addr1 = noTokenRelay.address!

    expect((await httpGet(addr1, '/stats')).statusCode).toBe(200)
    expect((await httpGet(addr1, '/metrics')).statusCode).toBe(200)
    expect((await httpGet(addr1, '/stats', { 'X-Forwarded-For': '198.51.100.5' })).statusCode).toBe(403)
    expect((await httpGet(addr1, '/metrics', { 'X-Real-IP': '198.51.100.5' })).statusCode).toBe(403)
    expect((await httpGet(addr1, '/stats', { Forwarded: 'for=198.51.100.5' })).statusCode).toBe(403)
    expect((await httpGet(addr1, '/stats', { Authorization: 'Bearer anything' })).statusCode).toBe(401)

    // /healthz remains public even behind reverse proxy
    const healthResp = await httpGet(addr1, '/healthz', { 'X-Forwarded-For': '198.51.100.5' })
    expect(healthResp.statusCode).toBe(200)
    expect(Object.keys(JSON.parse(healthResp.body) as Record<string, unknown>).sort()).toEqual([
      'activeRooms',
      'ok',
      'totalPeers',
    ])

    // 2. With statsToken: proxied requests require exact Bearer token
    const tokenRelay = await startBlindRelayServer({
      host: '127.0.0.1',
      port: 0,
      trustProxy: true,
      statsToken: 'super-secret-ops-token-1234',
    })
    activeRelays.push(tokenRelay)
    const addr2 = tokenRelay.address!

    // Direct loopback without Authorization still works for local ops
    expect((await httpGet(addr2, '/stats')).statusCode).toBe(200)

    // Proxied request without Authorization -> 401 + WWW-Authenticate
    const unauthProxied = await httpGet(addr2, '/stats', { 'X-Forwarded-For': '198.51.100.5' })
    expect(unauthProxied.statusCode).toBe(401)
    expect(unauthProxied.headers['www-authenticate']).toBe('Bearer')

    // Wrong Bearer token -> 401
    expect((await httpGet(addr2, '/metrics', {
      'X-Forwarded-For': '198.51.100.5',
      Authorization: 'Bearer wrong-token',
    })).statusCode).toBe(401)

    // Valid Bearer token -> 200 even when proxied
    expect((await httpGet(addr2, '/stats', {
      'X-Forwarded-For': '198.51.100.5',
      Authorization: 'Bearer super-secret-ops-token-1234',
    })).statusCode).toBe(200)
    expect((await httpGet(addr2, '/metrics?format=prom', {
      'X-Forwarded-For': '198.51.100.5',
      Authorization: 'Bearer super-secret-ops-token-1234',
    })).statusCode).toBe(200)
  })

  it('serves GET /dashboard static HTML shell with strict security headers and zero embedded telemetry or secrets', async () => {
    const secretToken = 'dashboard-secret-token-xyz-999'
    const relay = await startBlindRelayServer({
      host: '127.0.0.1',
      port: 0,
      trustProxy: true,
      statsToken: secretToken,
    })
    activeRelays.push(relay)
    const addr = relay.address!

    // Populate live room & peer activity before requesting /dashboard
    const hostWs = await openWs(relay.url, { 'X-Forwarded-For': '203.0.113.77' })
    const hostBound = nextJsonFrame(hostWs)
    hostWs.send(JSON.stringify({
      type: 'host_bind',
      roomId: 'room_dash_secret_01',
      hostToken: 'host-token-dash-secret-01',
      joinTokenHash: sha256Hex('join-token-dash-secret-01'),
      doorTokenHash: sha256Hex('door-token-dash-secret-01'),
    }))
    expect((await hostBound)['type']).toBe('host_bound')

    try {
      for (const path of ['/dashboard', '/dashboard/']) {
        const resp = await httpGet(addr, path, { 'X-Forwarded-For': '198.51.100.88' })
        expect(resp.statusCode).toBe(200)
        expect(resp.headers['content-type']).toBe('text/html; charset=utf-8')
        expect(resp.headers['cache-control']).toBe('no-store')
        expect(resp.headers['x-content-type-options']).toBe('nosniff')
        expect(resp.headers['x-frame-options']).toBe('DENY')
        expect(resp.headers['referrer-policy']).toBe('no-referrer')
        expect(String(resp.headers['content-security-policy'])).toContain("default-src 'none'")
        expect(String(resp.headers['content-security-policy'])).toContain("connect-src 'self' https://api.npmjs.org")

        // HTML shell must contain the dashboard UI & npm comparison logic, NEVER live secrets/IPs/roomIds
        expect(resp.body).toContain('OpenPals Relay')
        expect(resp.body).toContain('api.npmjs.org/downloads/range/last-month/openpals-relay')
        expect(resp.body).not.toContain(secretToken)
        expect(resp.body).not.toContain('room_dash_secret_01')
        expect(resp.body).not.toContain('203.0.113.77')
        expect(resp.body).not.toContain('location.search')
      }

      // Underlying /stats remains Bearer-gated when proxied
      expect((await httpGet(addr, '/stats', { 'X-Forwarded-For': '198.51.100.88' })).statusCode).toBe(401)
    } finally {
      hostWs.close()
    }
  })

  it('parses --stats-token and RELAY_STATS_TOKEN in parseRelayCliArgs', () => {
    const prev = process.env['RELAY_STATS_TOKEN']
    try {
      delete process.env['RELAY_STATS_TOKEN']
      expect(parseRelayCliArgs([]).statsToken).toBeUndefined()
      expect(parseRelayCliArgs(['--stats-token', 'cli-tok-123']).statsToken).toBe('cli-tok-123')
      expect(() => parseRelayCliArgs(['--stats-token'])).toThrow(/Missing value for --stats-token/)

      process.env['RELAY_STATS_TOKEN'] = 'env-tok-456'
      expect(parseRelayCliArgs([]).statsToken).toBe('env-tok-456')
      expect(parseRelayCliArgs(['--stats-token', 'override-tok']).statsToken).toBe('override-tok')
    } finally {
      if (prev === undefined) {
        delete process.env['RELAY_STATS_TOKEN']
      } else {
        process.env['RELAY_STATS_TOKEN'] = prev
      }
    }
  })
})
