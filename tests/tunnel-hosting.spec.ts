import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server as HttpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { DEFAULT_GENERAL_CHANNEL_ID, parseInviteUri } from 'openpals-protocol'
import {
  CloudflaredQuickTunnelManager,
  RoomManager,
  extractCloudflaredErrorDetail,
  formatCloudflaredFailure,
  mountRoomSlashCommand,
  resolveDownloadAsset,
  type TunnelEndpoint,
  type TunnelProvider,
} from 'openpals-host'
import { en, formatUiError, zh } from '../packages/client-ui/src/client/i18n.js'
import { WebSocket, WebSocketServer } from 'ws'
import { afterEach, describe, expect, it } from 'vitest'
import { buildChildLaunchSpec, parseBundleCliArgs } from '../packages/bundle/src/cli-helpers.js'

async function waitFor<T>(
  fn: () => T | undefined | false,
  timeoutMs = 8_000,
  stepMs = 25,
): Promise<Exclude<T, undefined | false>> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = fn()
    if (val) return val as Exclude<T, undefined | false>
    await new Promise(r => setTimeout(r, stepMs))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
}

/** Local TCP/WS reverse proxy standing in for Cloudflare Edge -> local `hub-worker` origin. */
class LocalWsProxyTunnelProvider implements TunnelProvider {
  private server: HttpServer | undefined
  private wss: WebSocketServer | undefined
  private ep: TunnelEndpoint | undefined
  acquireCount = 0
  releaseCount = 0

  get currentEndpoint(): TunnelEndpoint | undefined {
    return this.ep
  }

  async acquire(localOriginUrl: string): Promise<TunnelEndpoint> {
    if (this.ep) return this.ep
    this.acquireCount++

    const wss = new WebSocketServer({ noServer: true })
    const server = createServer()
    this.wss = wss
    this.server = server

    server.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (clientWs) => {
        const wsOrigin = localOriginUrl.replace(/^http:/, 'ws:')
        const upstream = new WebSocket(wsOrigin)
        const pending: Array<{ data: Buffer | ArrayBuffer | Buffer[]; isBinary: boolean }> = []

        clientWs.on('message', (data, isBinary) => {
          if (upstream.readyState === WebSocket.OPEN) {
            upstream.send(data, { binary: isBinary })
          } else {
            pending.push({ data, isBinary })
          }
        })
        upstream.on('open', () => {
          for (const item of pending.splice(0)) {
            upstream.send(item.data, { binary: item.isBinary })
          }
        })
        upstream.on('message', (data, isBinary) => {
          if (clientWs.readyState === WebSocket.OPEN) {
            clientWs.send(data, { binary: isBinary })
          }
        })
        const closeBoth = () => {
          try {
            clientWs.close()
          } catch {}
          try {
            upstream.close()
          } catch {}
        }
        clientWs.on('close', closeBoth)
        clientWs.on('error', closeBoth)
        upstream.on('close', closeBoth)
        upstream.on('error', closeBoth)
      })
    })

    const port = await new Promise<number>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address()
        resolve(typeof addr === 'object' && addr !== null ? addr.port : 0)
      })
    })
    this.ep = { authority: `127.0.0.1:${port}`, tls: false }
    return this.ep
  }

  async release(): Promise<void> {
    if (!this.server) {
      this.ep = undefined
      return
    }
    this.releaseCount++
    const srv = this.server
    const wss = this.wss
    this.server = undefined
    this.wss = undefined
    this.ep = undefined
    for (const c of wss?.clients ?? []) {
      try {
        c.terminate()
      } catch {}
    }
    wss?.close()
    await new Promise<void>(r => srv.close(() => r()))
  }
}

describe('Managed 1-Click Tunnel Hosting (`mode: "tunnel"`) & CLI Integration', () => {
  const tempDirs: string[] = []
  const managers: RoomManager[] = []
  const providers: TunnelProvider[] = []

  afterEach(async () => {
    for (const m of managers.splice(0)) {
      await m.close()
    }
    for (const p of providers.splice(0)) {
      await p.release()
    }
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true })
    }
  })

  it('hosts a tunnel room, pairs a remote member over E2EE tunnel, releases tunnel on stop, and re-acquires on resume', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'dsh-mp-tunnel-e2e-'))
    tempDirs.push(rootDir)

    const tunnelProvider = new LocalWsProxyTunnelProvider()
    providers.push(tunnelProvider)

    const aliceCtx = new Context()
    const bobCtx = new Context()

    const alice = new RoomManager({
      ctx: aliceCtx,
      dataDir: join(rootDir, 'alice'),
      displayName: 'Alice',
      listenHost: '127.0.0.1',
      tunnelProvider,
    })
    const bob = new RoomManager({
      ctx: bobCtx,
      dataDir: join(rootDir, 'bob'),
      displayName: 'Bob',
      listenHost: '127.0.0.1',
    })
    managers.push(alice, bob)
    await alice.start()
    await bob.start()

    const hosted = await alice.hostRoom({ name: 'CrossNet Sprint', mode: 'tunnel' })
    expect(tunnelProvider.acquireCount).toBe(1)
    expect(tunnelProvider.currentEndpoint).toBeDefined()

    const parsedInvite = parseInviteUri(hosted.invite)
    expect(parsedInvite.mode).toBe('tunnel')
    expect(parsedInvite.authority).toBe(tunnelProvider.currentEndpoint!.authority)

    await bob.joinRoom({ inviteUri: hosted.invite, displayName: 'Bob' })
    await waitFor(() => bob.rooms.current.find(r => r.roomId === hosted.roomId)?.connection === 'connected')

    // Send a message from Bob over the tunnel and verify Alice receives it
    const bobNode = bob.getRoomNode(hosted.roomId)!
    const bobActor = bobNode.view.current.actors.find(a => a.nodeId === bob.identity.nodeId && a.kind === 'human')!
    const sendRes = await bobNode.send(bobActor.actorId, {
      type: 'message.send',
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      bodyMd: 'Hello across zero-CLI tunnel!',
    })
    expect(sendRes.kind).toBe('ack')

    const aliceNode = alice.getRoomNode(hosted.roomId)!
    await waitFor(() =>
      aliceNode
        .readLocalMessages({ channelId: DEFAULT_GENERAL_CHANNEL_ID, limit: 20 })
        .messages.some(m => m.bodyMd === 'Hello across zero-CLI tunnel!'),
    )

    // Stopping the hosted tunnel room releases the underlying tunnel process automatically
    await alice.leaveOrStop(hosted.roomId)
    await waitFor(() => tunnelProvider.releaseCount === 1)
    expect(tunnelProvider.currentEndpoint).toBeUndefined()

    // Resuming hosting spins up a fresh tunnel endpoint and mints a working invite
    const resumed = await alice.hostRoom({ name: 'CrossNet Sprint', mode: 'tunnel' })
    expect(tunnelProvider.acquireCount).toBe(2)
    expect(parseInviteUri(resumed.invite).authority).toBe(tunnelProvider.currentEndpoint!.authority)
  })

  it('spawns cloudflared binary, parses trycloudflare URL + edge registration, injects NO_PROXY, and cleans up on release', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-mp-cf-bin-'))
    tempDirs.push(dir)
    const fakeBin = join(dir, 'fake-cloudflared.mjs')
    const envDumpFile = join(dir, 'env.json')

    writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
if (process.argv.includes('--version')) {
  console.log('cloudflared version 2026.1.0-mock')
  process.exit(0)
}
writeFileSync(${JSON.stringify(envDumpFile)}, JSON.stringify({
  args: process.argv.slice(2),
  noProxy: process.env.NO_PROXY,
}))
process.stderr.write('INF +------------------------------------------------------------+\\n')
process.stderr.write('INF |  https://swift-panda-42.trycloudflare.com                  |\\n')
setTimeout(() => {
  process.stderr.write('INF Registered tunnel connection connIndex=0 connection=abc\\n')
}, 60)
setInterval(() => {}, 1000)
`,
    )
    chmodSync(fakeBin, 0o755)

    const mgr = new CloudflaredQuickTunnelManager({
      dataDir: join(dir, 'data'),
      cloudflaredBin: fakeBin,
      autoDownload: false,
      startupTimeoutMs: 5_000,
    })
    providers.push(mgr)

    const ep = await mgr.acquire('http://192.168.3.142:54321')
    expect(ep).toEqual({ authority: 'swift-panda-42.trycloudflare.com', tls: true })

    // Reusing same origin returns cached live endpoint without respawning
    const ep2 = await mgr.acquire('http://192.168.3.142:54321')
    expect(ep2).toEqual(ep)

    const envDump = JSON.parse(await waitFor(() => {
      try {
        return readFileSync(envDumpFile, 'utf8')
      } catch {
        return false
      }
    })) as { args: string[]; noProxy: string }
    expect(envDump.args).toEqual([
      '--protocol',
      'http2',
      'tunnel',
      '--no-autoupdate',
      '--url',
      'http://192.168.3.142:54321',
    ])
    expect(envDump.noProxy).toContain('192.168.3.142')
    expect(envDump.noProxy).toContain('127.0.0.1')

    await mgr.release()
    expect(mgr.currentEndpoint).toBeUndefined()

    expect(resolveDownloadAsset('darwin', 'arm64').archive).toBe('tgz')
    expect(resolveDownloadAsset('linux', 'x64').archive).toBe('raw')
    expect(resolveDownloadAsset('win32', 'x64').binName).toBe('cloudflared.exe')
  })

  it('supports --tunnel in CLI args and /room host --tunnel slash command', async () => {
    const cmd = parseBundleCliArgs(['host', '--name', 'FreeRoom', '--tunnel', '--no-open'])
    expect(cmd).toEqual({
      mode: 'host',
      roomName: 'FreeRoom',
      tunnel: 'cloudflared',
      profile: 'mp',
      noOpen: true,
    })
    const spec = buildChildLaunchSpec(cmd, undefined, {})
    expect(spec.env['DSH_ROOM_HOST']).toBe('FreeRoom')
    expect(spec.env['DSH_ROOM_TUNNEL']).toBe('cloudflared')
    expect(spec.safeBanner).toContain('cloudflared')

    // Slash command `/room host --tunnel MyRoom`
    const dir = mkdtempSync(join(tmpdir(), 'dsh-mp-slash-tunnel-'))
    tempDirs.push(dir)
    mkdirSync(dir, { recursive: true })
    const proxy = new LocalWsProxyTunnelProvider()
    providers.push(proxy)

    let registeredHandler: ((input: { rawInput: string }) => Promise<{ kind: string; text: string }>) | undefined
    const fakeCtx = new Context()
    fakeCtx.provide('commands')
    ;(fakeCtx as unknown as { commands: unknown }).commands = {
      register: (def: { handler: typeof registeredHandler }) => {
        registeredHandler = def.handler
        return () => {}
      },
    }

    const rm = new RoomManager({
      ctx: new Context(),
      dataDir: join(dir, 'mp'),
      listenHost: '127.0.0.1',
      tunnelProvider: proxy,
    })
    managers.push(rm)
    await rm.start()

    mountRoomSlashCommand(fakeCtx, rm)
    expect(registeredHandler).toBeDefined()
    const slashRes = await registeredHandler!({ rawInput: 'host --tunnel SlashCrossNet' })
    expect(slashRes.kind).toBe('success')
    expect(slashRes.text).toContain('mode=tunnel')
    expect(slashRes.text).toContain('m=tunnel')
  })

  it('strips cloudflared boilerplate disclaimers, retries invalid UUID failures, and formats actionable errors', async () => {
    const rawDisclaimerLogs = [
      '2026-12-02T11:31:43Z INF Thank you for trying Cloudflare Tunnel. Doing so, without a Cloudflare account, is a quick way to experiment and try it out. However, be aware that these account-less Tunnels have no uptime guarantee, are subject to the Cloudflare Online Services Terms of Use (https://www.cloudflare.com/website-terms/), and Cloudflare reserves the right to investigate your use of Tunnels for violations of such terms. If you intend to use Tunnels in production you should use a pre-created named tunnel by following: https://developers.cloudflare.com/cloudflare-one/connections/connect-apps',
      '2026-12-02T11:31:43Z INF Requesting new quick Tunnel on trycloudflare.com...',
      'failed to parse quick Tunnel ID: invalid UUID length: 0',
    ].join('\n')

    expect(extractCloudflaredErrorDetail(rawDisclaimerLogs)).toBe(
      'failed to parse quick Tunnel ID: invalid UUID length: 0',
    )

    const formatted = formatCloudflaredFailure({
      reason: 'exit',
      code: 1,
      signal: null,
      logs: rawDisclaimerLogs,
    })
    expect(formatted).toContain('trycloudflare.com')
    expect(formatted).toContain('invalid UUID length: 0')
    expect(formatted).not.toContain('no uptime guarantee')
    expect(formatted).not.toContain('website-terms')

    // Localized UI error mapping (zh & en)
    expect(formatUiError(formatted, k => zh[k])).toBe(zh.errTunnelAllocFailed)
    expect(formatUiError(formatted, k => en[k])).toBe(en.errTunnelAllocFailed)
    const timeoutMsg = formatCloudflaredFailure({ reason: 'timeout', timeoutMs: 30_000, logs: '' })
    expect(formatUiError(timeoutMsg, k => zh[k])).toBe(zh.errTunnelTimeout)
    expect(formatUiError('Some custom error', k => zh[k])).toBe('Some custom error')

    // End-to-end CloudflaredQuickTunnelManager retry + clean error surfacing
    const dir = mkdtempSync(join(tmpdir(), 'dsh-mp-cf-fail-'))
    tempDirs.push(dir)
    const fakeBin = join(dir, 'fake-cloudflared-fail.mjs')
    const countFile = join(dir, 'attempts.txt')
    writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
if (process.argv.includes('--version')) {
  console.log('cloudflared version 2026.1.0-mock')
  process.exit(0)
}
appendFileSync(${JSON.stringify(countFile)}, '1\\n')
process.stderr.write(${JSON.stringify(rawDisclaimerLogs + '\n')})
process.exit(1)
`,
    )
    chmodSync(fakeBin, 0o755)

    const mgr = new CloudflaredQuickTunnelManager({
      dataDir: join(dir, 'data'),
      cloudflaredBin: fakeBin,
      autoDownload: false,
      startupTimeoutMs: 5_000,
      retryDelayMs: 10,
    })
    providers.push(mgr)

    await expect(mgr.acquire('http://127.0.0.1:54321')).rejects.toThrow(/trycloudflare\.com.*invalid UUID length: 0/i)
    const attempts = readFileSync(countFile, 'utf8').trim().split('\n')
    expect(attempts.length).toBe(3)
  })
})
