import { createServer, type Server as HttpServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import type { ConnectionWebSocket } from '@deepseek-ai/dsh-client-connection/client'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import type { WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import {
  BrowserDownstreamFrameSchema,
  DEFAULT_GENERAL_CHANNEL_ID,
  type ActorId,
  type BrowserDownstreamFrame,
  type Handle,
} from 'openpals-protocol'
import OpenPalsHostService from '../packages/host/lib/index.js'
import { ClientRoomModel } from '../packages/client-ui/src/client/model.js'

function wrapNodeWebSocketAsClient(url: string): ConnectionWebSocket {
  const ws = new WebSocket(url)
  const listeners = {
    open: new Set<(ev: Event) => void>(),
    message: new Set<(ev: MessageEvent) => void>(),
    close: new Set<(ev: CloseEvent) => void>(),
    error: new Set<(ev: Event) => void>(),
  }
  ws.on('open', () => {
    for (const cb of [...listeners.open]) cb({} as Event)
  })
  ws.on('message', (raw, isBinary) => {
    if (isBinary) return
    const text = typeof raw === 'string' ? raw : Buffer.from(raw as ArrayBuffer).toString('utf8')
    for (const cb of [...listeners.message]) cb({ data: text } as MessageEvent)
  })
  ws.on('close', () => {
    for (const cb of [...listeners.close]) cb({} as CloseEvent)
  })
  ws.on('error', () => {
    for (const cb of [...listeners.error]) cb({} as Event)
  })

  return {
    get readyState() {
      return ws.readyState
    },
    send(data: string) {
      ws.send(data)
    },
    close() {
      ws.close()
    },
    addEventListener(type: string, cb: unknown) {
      ;(listeners as Record<string, Set<unknown>>)[type]?.add(cb)
    },
    removeEventListener(type: string, cb: unknown) {
      ;(listeners as Record<string, Set<unknown>>)[type]?.delete(cb)
    },
  } as unknown as ConnectionWebSocket
}

async function waitFor<T>(read: () => T | undefined | false, timeoutMs = 6_000, stepMs = 20): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = read()
    if (val !== undefined && val !== false) return val
    await new Promise(r => setTimeout(r, stepMs))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
}

describe('M6a Multiplexed BrowserChannel Security & ClientRoomModel Integration (T1/T2)', () => {
  const contexts: Context[] = []
  const servers: HttpServer[] = []
  const models: ClientRoomModel[] = []
  const tempDirs: string[] = []

  afterEach(async () => {
    for (const m of models.splice(0)) m.dispose()
    for (const ctx of contexts.splice(0).reverse()) {
      await ctx.fiber.dispose()
    }
    for (const s of servers.splice(0)) {
      await new Promise<void>(r => s.close(() => r()))
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  async function spawnHostWithHttpUpgrade(
    displayName: string,
    extra?: { rootDir?: string; joinInvite?: string },
  ) {
    const rootDir = extra?.rootDir ?? mkdtempSync(join(tmpdir(), `dsh-mp-m6a-${displayName.toLowerCase()}-`))
    if (!extra?.rootDir) tempDirs.push(rootDir)
    const repoDir = join(rootDir, 'repo')
    mkdirSync(repoDir, { recursive: true })

    const upgradeRoutes = new Map<string, WebUpgradeRoute>()
    const ctx = new Context()
    contexts.push(ctx)

    ctx.provide('webServer')
    ;(ctx as unknown as { webServer: unknown }).webServer = {
      register: () => () => {},
      registerUpgrade: (route: WebUpgradeRoute) => {
        upgradeRoutes.set(route.path, route)
        return () => upgradeRoutes.delete(route.path)
      },
    }
    ctx.provide('workspaceRegistry')
    ;(ctx as unknown as { workspaceRegistry: unknown }).workspaceRegistry = {
      async create(wsPath: string) {
        return {
          path: wsPath,
          async attachSession(_id: SessionId) {},
          async detachSession(_id: SessionId) {},
        }
      },
      list: () => [],
    }

    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(JsonlPersistence, { root: join(rootDir, 'sessions'), compression: 'none' })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(ApprovalService, { policy: 'ask' })
    await ctx.plugin(SandboxPolicyService)
    await ctx.plugin(CommandRuntime)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop, { agents: [] })

    await ctx.plugin(OpenPalsHostService, {
      dataDir: join(rootDir, 'multiplayer'),
      displayName,
      listenHost: '127.0.0.1',
      listenPort: 0,
      tunnel: 'none',
      ...(extra?.joinInvite ? { joinInvite: extra.joinInvite } : {}),
    })

    const httpServer = createServer()
    servers.push(httpServer)
    httpServer.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const route = upgradeRoutes.get(url.pathname)
      if (!route) {
        socket.destroy()
        return
      }
      const roleHeader = req.headers['x-test-principal'] ?? 'owner'
      if (roleHeader === 'omit') {
        void (route.handler as (req: unknown, socket: unknown, head: unknown) => void)(req, socket, head)
      } else {
        void route.handler(req, socket, head, { principal: { kind: roleHeader } } as never)
      }
    })

    const port = await new Promise<number>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => {
        const addr = httpServer.address()
        resolve(typeof addr === 'object' && addr !== null ? addr.port : 0)
      })
    })

    return {
      ctx,
      rootDir,
      httpServer,
      mp: ctx.openpals,
      repoDir,
      upgradeRoutes,
      wsBaseUrl: `ws://127.0.0.1:${port}`,
    }
  }

  it('enforces BrowserChannel security: rejects non-owner peers, blocks actorId spoofing & wake.ack, strips causeSeqs, and cleans up subscriptions on room switch', async () => {
    const host = await spawnHostWithHttpUpgrade('Alice')
    const route = host.upgradeRoutes.get('/openpals/ws')!

    // 1. Non-owner peer (`share-viewer`) is rejected with `403 Forbidden`
    const written: Buffer[] = []
    let socketDestroyed = false
    const fakeSock = new Duplex({
      read() {},
      write(chunk, _enc, cb) {
        written.push(Buffer.from(chunk))
        cb()
      },
      destroy(_err, cb) {
        socketDestroyed = true
        cb(null)
      },
    })
    await route.handler({} as never, fakeSock, Buffer.alloc(0), { principal: { kind: 'share-viewer' } } as never)
    expect(socketDestroyed).toBe(true)
    expect(Buffer.concat(written).toString('utf8')).toContain('403 Forbidden')

    // 1b. Legacy DSH 0.2.2-rc.x (no peer arg): rejects non-loopback or untrusted Origin, allows loopback + dsh-app://app
    const writtenRemote: Buffer[] = []
    let remoteDestroyed = false
    const fakeRemoteSock = new Duplex({
      read() {},
      write(chunk, _enc, cb) {
        writtenRemote.push(Buffer.from(chunk))
        cb()
      },
      destroy(_err, cb) {
        remoteDestroyed = true
        cb(null)
      },
    })
    await (route.handler as (req: unknown, socket: unknown, head: unknown) => void)(
      { socket: { remoteAddress: '10.0.0.5' }, headers: { origin: 'dsh-app://app' } },
      fakeRemoteSock,
      Buffer.alloc(0),
    )
    expect(remoteDestroyed).toBe(true)
    expect(Buffer.concat(writtenRemote).toString('utf8')).toContain('403 Forbidden')

    const writtenEvil: Buffer[] = []
    let evilDestroyed = false
    const fakeEvilSock = new Duplex({
      read() {},
      write(chunk, _enc, cb) {
        writtenEvil.push(Buffer.from(chunk))
        cb()
      },
      destroy(_err, cb) {
        evilDestroyed = true
        cb(null)
      },
    })
    await (route.handler as (req: unknown, socket: unknown, head: unknown) => void)(
      { socket: { remoteAddress: '127.0.0.1' }, headers: { origin: 'https://evil.example' } },
      fakeEvilSock,
      Buffer.alloc(0),
    )
    expect(evilDestroyed).toBe(true)
    expect(Buffer.concat(writtenEvil).toString('utf8')).toContain('403 Forbidden')

    const legacyWs = new WebSocket(`${host.wsBaseUrl}/openpals/ws`, {
      headers: { 'x-test-principal': 'omit', origin: 'dsh-app://app' },
    })
    const legacyFirstFrame = await new Promise<BrowserDownstreamFrame>((resolve, reject) => {
      legacyWs.once('error', reject)
      legacyWs.once('message', raw => {
        resolve(BrowserDownstreamFrameSchema.parse(JSON.parse(String(raw))))
      })
    })
    expect(legacyFirstFrame.kind).toBe('registry.snapshot')
    legacyWs.close()

    // 2. Host two rooms (R1 & R2) and bind a local private agent `@a1-fe` in R1
    const r1 = await host.mp.hostRoom({ name: 'Sec-R1', mode: 'direct' })
    const r2 = await host.mp.hostRoom({ name: 'Sec-R2', mode: 'direct' })
    const a1Bind = await host.mp.bindAgent({
      roomId: r1.roomId,
      handle: 'a1-fe' as Handle,
      displayName: 'Agent FE',
      roleSummary: 'Frontend',
      workspacePath: host.repoDir,
    })

    // Connect raw owner WebSocket to inspect downstream frames directly (attach `message` BEFORE `open`!)
    const frames: BrowserDownstreamFrame[] = []
    const ws = new WebSocket(`${host.wsBaseUrl}/openpals/ws`)
    ws.on('message', (raw) => {
      const parsed = BrowserDownstreamFrameSchema.parse(JSON.parse(String(raw)))
      frames.push(parsed)
    })
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })

    const snap = await waitFor(() => frames.find(f => f.kind === 'registry.snapshot'))
    expect(snap.kind === 'registry.snapshot' && snap.localNodeId).toBe(host.mp.manager.identity.nodeId)

    // Activate R1
    ws.send(JSON.stringify({ kind: 'room.set_active', roomId: r1.roomId }))
    await waitFor(() =>
      frames.some(f => f.kind === 'room.sync' && f.roomId === r1.roomId && f.payload.kind === 'sync.catchup_done'),
    )

    const aliceActor = host.mp.manager
      .getRoomNode(r1.roomId)!
      .view.current.actors.find(a => a.kind === 'human')!

    // 3. Spoofing local agent's `actorId` (`a1Bind.actorId`) or bogus `actorId` in `room.cmd` is REJECTED!
    ws.send(JSON.stringify({
      kind: 'room.cmd',
      roomId: r1.roomId,
      frame: {
        kind: 'cmd',
        reqId: 'spoof_agent',
        actorId: a1Bind.actorId,
        action: { type: 'message.send', channelId: DEFAULT_GENERAL_CHANNEL_ID, bodyMd: 'forged from browser' },
      },
    }))
    const spoofRes = await waitFor(() =>
      frames.find(f => f.kind === 'room.cmd_result' && f.result.reqId === 'spoof_agent'),
    )
    expect(spoofRes.kind === 'room.cmd_result' && spoofRes.result).toEqual(
      expect.objectContaining({ kind: 'err', code: 'FORBIDDEN' }),
    )

    ws.send(JSON.stringify({
      kind: 'room.cmd',
      roomId: r1.roomId,
      frame: {
        kind: 'cmd',
        reqId: 'spoof_foreign',
        actorId: 'act_foreign_999999' as ActorId,
        action: { type: 'message.send', channelId: DEFAULT_GENERAL_CHANNEL_ID, bodyMd: 'forged foreign' },
      },
    }))
    const foreignRes = await waitFor(() =>
      frames.find(f => f.kind === 'room.cmd_result' && f.result.reqId === 'spoof_foreign'),
    )
    expect(foreignRes.kind === 'room.cmd_result' && foreignRes.result).toEqual(
      expect.objectContaining({ kind: 'err', code: 'FORBIDDEN' }),
    )

    // 4. Spoofing `wake.ack` from browser is REJECTED even with valid human `actorId`!
    ws.send(JSON.stringify({
      kind: 'room.cmd',
      roomId: r1.roomId,
      frame: {
        kind: 'cmd',
        reqId: 'spoof_wake_ack',
        actorId: aliceActor.actorId,
        action: { type: 'wake.ack', wakeIds: ['wake_fake_1'] },
      },
    }))
    const wakeAckRes = await waitFor(() =>
      frames.find(f => f.kind === 'room.cmd_result' && f.result.reqId === 'spoof_wake_ack'),
    )
    expect(wakeAckRes.kind === 'room.cmd_result' && wakeAckRes.result).toEqual(
      expect.objectContaining({ kind: 'err', code: 'FORBIDDEN' }),
    )

    // 5. Smuggled `causeSeqs: [1, 2]` in `room.cmd` is stripped (`hop` remains 0)!
    ws.send(JSON.stringify({
      kind: 'room.cmd',
      roomId: r1.roomId,
      frame: {
        kind: 'cmd',
        reqId: 'human_msg_1',
        actorId: aliceActor.actorId,
        causeSeqs: [1, 2],
        action: { type: 'message.send', channelId: DEFAULT_GENERAL_CHANNEL_ID, bodyMd: 'Legit human message' },
      },
    }))
    const okMsgRes = await waitFor(() =>
      frames.find(f => f.kind === 'room.cmd_result' && f.result.reqId === 'human_msg_1'),
    )
    expect(okMsgRes.kind === 'room.cmd_result' && okMsgRes.result.kind).toBe('ack')
    const postedMsg = host.mp.manager
      .getRoomNode(r1.roomId)!
      .readLocalMessages({ channelId: DEFAULT_GENERAL_CHANNEL_ID, limit: 10 })
      .messages.find(m => m.bodyMd === 'Legit human message')!
    expect(postedMsg.hop).toBe(0)

    // 6. Switch active room `R1 -> R2`: subsequent writes to R1 MUST NOT leak `room.push` frames!
    ws.send(JSON.stringify({ kind: 'room.set_active', roomId: r2.roomId }))
    await waitFor(() =>
      frames.some(f => f.kind === 'room.sync' && f.roomId === r2.roomId && f.payload.kind === 'sync.catchup_done'),
    )
    const countBeforeR1Write = frames.filter(f => f.kind === 'room.push' && f.roomId === r1.roomId).length

    await host.mp.command(r1.roomId, aliceActor.actorId, {
      type: 'message.send',
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      bodyMd: 'Background R1 event while viewing R2',
    })
    await new Promise(r => setTimeout(r, 60))
    const countAfterR1Write = frames.filter(f => f.kind === 'room.push' && f.roomId === r1.roomId).length
    expect(countAfterR1Write).toBe(countBeforeR1Write)

    ws.close()
  })

  it('drives full ClientRoomModel workflow across two nodes: host, direct join, create channel, message, thread reply & resolve, and leave', async () => {
    const aliceHost = await spawnHostWithHttpUpgrade('Alice')
    const bobHost = await spawnHostWithHttpUpgrade('Bob')

    const aliceModel = new ClientRoomModel(
      path => wrapNodeWebSocketAsClient(`${aliceHost.wsBaseUrl}${path}`),
      { autoConnect: true },
    )
    const bobModel = new ClientRoomModel(
      path => wrapNodeWebSocketAsClient(`${bobHost.wsBaseUrl}${path}`),
      { autoConnect: true },
    )
    models.push(aliceModel, bobModel)

    await waitFor(() => aliceModel.current.wsConnected && bobModel.current.wsConnected)

    // 1. Alice hosts room via `ClientRoomModel.hostRoom` -> opens InviteDialog with invite URI
    const hosted = await aliceModel.hostRoom({ name: 'UI-Collab-Room', mode: 'direct' })
    expect(aliceModel.current.dialog).toEqual({
      kind: 'invite',
      roomId: hosted.roomId,
      latestInvite: hosted.invite,
    })
    await waitFor(() => aliceModel.current.activeRoom?.room?.roomId === hosted.roomId)

    // 2. Bob joins via `ClientRoomModel.joinRoom` -> closes join dialog and connects directly!
    await bobModel.joinRoom({ inviteUri: hosted.invite, displayName: 'Bob UI' })
    expect(bobModel.current.dialog).toBeNull()
    await waitFor(() => bobModel.current.rooms[0]?.connection === 'connected')
    await waitFor(() => (bobModel.current.activeRoom?.actors.length ?? 0) >= 2)

    // 3. Alice creates channel `#design` and posts a root message; Bob sees it in real time and replies in a Thread!
    await aliceModel.createChannel('design', 'UI specs')
    const designCh = await waitFor(() =>
      bobModel.current.activeRoom?.channels.find(c => c.name === 'design'),
    )
    bobModel.selectChannel(designCh.channelId)

    await aliceModel.sendMessage({
      channelId: designCh.channelId,
      bodyMd: 'Please review the new RoomHeader layout!',
    })
    const rootMsgOnBob = await waitFor(() =>
      bobModel.current.activeRoom?.messagesByChannel[designCh.channelId]?.[0],
    )
    expect(rootMsgOnBob.bodyMd).toBe('Please review the new RoomHeader layout!')

    await bobModel.sendMessage({
      channelId: designCh.channelId,
      replyToMessageId: rootMsgOnBob.messageId,
      bodyMd: 'Looks super clean, ship it!',
    })

    const threadOnAlice = await waitFor(() => aliceModel.current.activeRoom?.threads[0])
    expect(threadOnAlice.status).toBe('open')

    await aliceModel.setThreadStatus(threadOnAlice.threadId, 'resolved')
    await waitFor(() => bobModel.current.activeRoom?.threads[0]?.status === 'resolved')

    // 4. Bob leaves room -> room disappears from Bob's `ClientRoomModel.rooms`!
    await bobModel.leaveOrStopRoom(hosted.roomId)
    await waitFor(() => bobModel.current.rooms.length === 0)
    expect(bobModel.current.activeRoomId).toBeNull()
  })

  it('skips duplicate joinInvite on restart, clears stale agentActivities on disconnect, and browses/resumes stopped Captain rooms', async () => {
    const aliceHost = await spawnHostWithHttpUpgrade('Alice')
    const hosted = await aliceHost.mp.hostRoom({ name: 'Stoppable-Room', mode: 'direct' })
    const singleUseInvite = await aliceHost.mp.createInvite(hosted.roomId, { maxUses: 1 })
    const a1 = await aliceHost.mp.bindAgent({
      roomId: hosted.roomId,
      handle: 'a1-fe' as Handle,
      displayName: 'Agent FE',
      roleSummary: 'UI',
      workspacePath: aliceHost.repoDir,
    })

    const aliceModel = new ClientRoomModel(
      path => wrapNodeWebSocketAsClient(`${aliceHost.wsBaseUrl}${path}`),
      { autoConnect: true },
    )
    models.push(aliceModel)
    await waitFor(() => aliceModel.current.wsConnected)
    aliceModel.selectRoom(hosted.roomId)
    await waitFor(() => aliceModel.current.activeRoom?.room?.roomId === hosted.roomId)
    await aliceModel.sendMessage({
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      bodyMd: 'Preserved message across stop/resume',
    })

    // Emit a non-idle activity on `@a1-fe`
    aliceHost.mp.manager.getRoomNode(hosted.roomId)!.sendActivity({
      type: 'agent.activity',
      actorId: a1.actorId,
      phase: 'thinking',
    })

    // 1. Bob boots with `joinInvite: singleUseInvite` (`maxUses: 1`), connects directly, and sees `@a1-fe` thinking
    const bobRoot = mkdtempSync(join(tmpdir(), 'dsh-mp-m7-rev-bob-'))
    tempDirs.push(bobRoot)
    const bobHost1 = await spawnHostWithHttpUpgrade('Bob', { rootDir: bobRoot, joinInvite: singleUseInvite })
    await waitFor(() => bobHost1.mp.rooms.current[0]?.connection === 'connected')

    const bobModel1 = new ClientRoomModel(
      path => wrapNodeWebSocketAsClient(`${bobHost1.wsBaseUrl}${path}`),
      { autoConnect: true },
    )
    models.push(bobModel1)
    await waitFor(() => (bobModel1.current.activeRoom?.agentActivities.length ?? 0) === 1)

    // 2. Restart Bob WITH `joinInvite: singleUseInvite` STILL SET -> must resume cleanly without hitting `INVALID_TICKET`!
    bobModel1.dispose()
    models.pop()
    await bobHost1.ctx.fiber.dispose()
    contexts.splice(contexts.indexOf(bobHost1.ctx), 1)
    await new Promise<void>(r => bobHost1.httpServer.close(() => r()))
    servers.splice(servers.indexOf(bobHost1.httpServer), 1)

    const bobHost2 = await spawnHostWithHttpUpgrade('Bob', { rootDir: bobRoot, joinInvite: singleUseInvite })
    await waitFor(() => bobHost2.mp.rooms.current[0]?.connection === 'connected')
    const bobModel2 = new ClientRoomModel(
      path => wrapNodeWebSocketAsClient(`${bobHost2.wsBaseUrl}${path}`),
      { autoConnect: true },
    )
    models.push(bobModel2)
    await waitFor(() => (bobModel2.current.activeRoom?.agentActivities.length ?? 0) === 1)

    // 3. Alice stops hosting (`leaveOrStopRoom`):
    //    - Bob transitions out of `connected` AND clears stale `agentActivities` to `[]`!
    //    - Alice can switch away & back to the `'idle'` room and STILL read `'Preserved message across stop/resume'`!
    await aliceModel.leaveOrStopRoom(hosted.roomId)
    await waitFor(() => aliceModel.current.rooms[0]?.connection === 'idle')
    await waitFor(() =>
      bobModel2.current.rooms[0]?.connection === 'host_offline'
      && (bobModel2.current.activeRoom?.agentActivities.length ?? -1) === 0,
    )

    aliceModel.selectRoom(null)
    aliceModel.selectRoom(hosted.roomId)
    await waitFor(() =>
      aliceModel.current.activeRoom?.messagesByChannel[DEFAULT_GENERAL_CHANNEL_ID]?.some(
        m => m.bodyMd === 'Preserved message across stop/resume',
      ) ?? false,
    )

    // 4. Alice clicks "恢复托管" (`resumeHostingRoom`) -> room returns to `'hosting'`!
    await aliceModel.resumeHostingRoom(aliceModel.current.rooms[0]!)
    await waitFor(() => aliceModel.current.rooms[0]?.connection === 'hosting')
  })

  it('exposes node publicKeyB64, invite status & ticket quotas, agentPresets, per-channel unread counts, and message search', async () => {
    const aliceHost = await spawnHostWithHttpUpgrade('Alice')
    const bobHost = await spawnHostWithHttpUpgrade('Bob')

    const aliceModel = new ClientRoomModel(
      path => wrapNodeWebSocketAsClient(`${aliceHost.wsBaseUrl}${path}`),
      { autoConnect: true },
    )
    const bobModel = new ClientRoomModel(
      path => wrapNodeWebSocketAsClient(`${bobHost.wsBaseUrl}${path}`),
      { autoConnect: true },
    )
    models.push(aliceModel, bobModel)

    await waitFor(() => aliceModel.current.wsConnected && bobModel.current.wsConnected)
    expect(aliceModel.current.agentPresets.length).toBeGreaterThanOrEqual(1)
    expect(aliceModel.current.inspectorTab).toBe('tasks')

    const hosted = await aliceModel.hostRoom({ name: 'Meta-Spec-Room', mode: 'direct' })
    await waitFor(() => aliceModel.current.activeRoom?.room?.roomId === hosted.roomId)

    // Verify invite status RPC & re-mint metadata
    const initialStatus = await waitFor(() => aliceModel.current.inviteStatusByRoom[hosted.roomId])
    expect(initialStatus.openTicketCount).toBeGreaterThanOrEqual(1)
    expect(initialStatus.totalMaxUses).toBeGreaterThanOrEqual(1)

    const reminted = await aliceModel.createInvite(hosted.roomId, { maxUses: 5, ttlHours: 12 })
    expect(reminted.startsWith('dshm://')).toBe(true)
    expect(aliceModel.current.latestTicketByRoom[hosted.roomId]?.maxUses).toBe(5)

    // Bob joins directly via reminted invite and appears in activeRoom nodes with publicKeyB64
    await bobModel.joinRoom({ inviteUri: reminted, displayName: 'Bob Peer' })
    await waitFor(() => bobModel.current.rooms[0]?.connection === 'connected')
    const joinedBobNode = await waitFor(() =>
      aliceModel.current.activeRoom?.nodes.find(n => n.displayName === 'Bob Peer'),
    )
    expect(joinedBobNode.publicKeyB64.length).toBeGreaterThan(20)

    // Bind local agent with dailyTokenLimit and verify `tokensUsedToday` defaults to 0
    const bound = await aliceModel.bindAgent({
      roomId: hosted.roomId,
      handle: 'a1-fe' as Handle,
      displayName: '@a1-fe',
      roleSummary: 'Frontend UI',
      workspacePath: aliceHost.repoDir,
      dailyTokenLimit: 500_000,
    })
    expect(bound.tokensUsedToday).toBe(0)

    // Create `#qa` channel; while Alice views `#qa`, Bob posts to `#general` -> increments channelUnreadByRoom
    await aliceModel.createChannel('qa')
    await waitFor(() => aliceModel.current.activeRoom?.channels.some(c => c.name === 'qa'))

    await bobModel.sendMessage({
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      bodyMd: 'RefundModal regression suite ready for task-1',
    })
    await waitFor(
      () => (aliceModel.current.channelUnreadByRoom[hosted.roomId]?.[DEFAULT_GENERAL_CHANNEL_ID] ?? 0) === 1,
    )

    // Search messages from Alice's model
    const hits = await aliceModel.searchMessages('RefundModal')
    expect(hits.some(m => m.bodyMd.includes('RefundModal'))).toBe(true)
    expect(aliceModel.current.searchResults?.length).toBe(1)

    // Selecting `#general` clears per-channel unread badge
    aliceModel.selectChannel(DEFAULT_GENERAL_CHANNEL_ID)
    expect(aliceModel.current.channelUnreadByRoom[hosted.roomId]?.[DEFAULT_GENERAL_CHANNEL_ID]).toBe(0)

    // Joining a second room while Room 1 is active (and retrying a revoked ticket first) surfaces error then syncs cleanly!
    const hosted2 = await aliceModel.hostRoom({ name: 'Second-Room', mode: 'direct' })
    await aliceModel.revokeInvites(hosted2.roomId, false)
    await bobModel.joinRoom({ inviteUri: hosted2.invite, displayName: 'Bob Peer' })
    await waitFor(() => bobModel.current.lastError?.includes('INVALID_TICKET'))

    // Re-mint a fresh invite for the SAME `hosted2.roomId` while Bob already has `hosted2.roomId` active -> connects & loads full state!
    const freshInvite2 = await aliceModel.createInvite(hosted2.roomId)
    await bobModel.joinRoom({ inviteUri: freshInvite2, displayName: 'Bob Peer' })
    await waitFor(
      () =>
        bobModel.current.rooms.find(r => r.roomId === hosted2.roomId)?.connection === 'connected'
        && bobModel.current.activeRoom?.room?.name === 'Second-Room'
        && bobModel.current.activeRoom.actors.length >= 2,
    )
    expect(bobModel.current.lastError).toBeNull()
  })
})
