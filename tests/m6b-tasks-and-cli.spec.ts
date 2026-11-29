import { createServer, type Server as HttpServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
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
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import type { Handle } from '@dsh-multiplayer/protocol'
import {
  buildChildLaunchSpec,
  isPluginMountedInConfigDump,
  parseBundleCliArgs,
  readSecretInviteLine,
  stripInviteFragmentForLog,
} from '../packages/bundle/lib/index.js'
import MultiplayerHostService from '../packages/host/lib/index.js'
import { ClientRoomModel, suggestAgentHandle } from '../packages/client-ui/src/client/model.js'

function wrapWs(url: string): ConnectionWebSocket {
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

describe('M6b TaskBoard/MemberPanel/BindAgent Model Actions & Bundle CLI (T1/T2)', () => {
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

  async function spawnNode(displayName: string) {
    const rootDir = mkdtempSync(join(tmpdir(), `dsh-mp-m6b-${displayName.toLowerCase()}-`))
    tempDirs.push(rootDir)
    const repoDir = join(rootDir, 'repo')
    mkdirSync(repoDir, { recursive: true })

    const routes = new Map<string, WebUpgradeRoute>()
    const ctx = new Context()
    contexts.push(ctx)

    ctx.provide('webServer')
    ;(ctx as unknown as { webServer: unknown }).webServer = {
      register: () => () => {},
      registerUpgrade: (r: WebUpgradeRoute) => {
        routes.set(r.path, r)
        return () => routes.delete(r.path)
      },
    }
    ctx.provide('agentDefaultModel')
    ;(ctx as unknown as { agentDefaultModel: unknown }).agentDefaultModel = {
      currentSelection: () => ({ provider: 'mock', model: 'mock-1' }),
    }

    const attachedSessions: SessionId[] = []
    ctx.provide('workspaceRegistry')
    ;(ctx as unknown as { workspaceRegistry: unknown }).workspaceRegistry = {
      async create(wsPath: string) {
        return {
          path: wsPath,
          async attachSession(id: SessionId) {
            attachedSessions.push(id)
          },
          async detachSession(_id: SessionId) {},
        }
      },
      list: () => [{ path: repoDir, sessions: attachedSessions }],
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
    await ctx.plugin(SessionTitleService, { fallbackMaxWords: 8, fallbackMaxBytes: 80, maxTitleBytes: 200 })

    await ctx.plugin(MultiplayerHostService, {
      dataDir: join(rootDir, 'multiplayer'),
      displayName,
      listenHost: '127.0.0.1',
      listenPort: 0,
      tunnel: 'none',
    })

    const httpServer = createServer()
    servers.push(httpServer)
    httpServer.on('upgrade', (req, socket, head) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1')
      const route = routes.get(u.pathname)
      if (!route) return socket.destroy()
      void route.handler(req, socket, head, { principal: { kind: 'owner' } } as never)
    })
    const port = await new Promise<number>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => {
        const addr = httpServer.address()
        resolve(typeof addr === 'object' && addr !== null ? addr.port : 0)
      })
    })

    const model = new ClientRoomModel(path => wrapWs(`ws://127.0.0.1:${port}${path}`), { autoConnect: true })
    models.push(model)
    await waitFor(() => model.current.wsConnected)

    return { ctx, repoDir, attachedSessions, model }
  }

  it('supports task create/claim/submit_review/approve, bindAgent + ensureAgentSession (blank anti-hijack), and kickNode via ClientRoomModel', async () => {
    const alice = await spawnNode('Alice')
    const bob = await spawnNode('Bob')

    const { roomId, invite } = await alice.model.hostRoom({ name: 'M6b-Board', mode: 'direct' })
    await waitFor(() => alice.model.current.activeRoom?.room?.roomId === roomId)

    await bob.model.joinRoom({ inviteUri: invite })
    const pairing = await waitFor(() => alice.model.current.rooms[0]?.pendingPairings[0])
    await alice.model.decidePairing(roomId, pairing.nodeId, true)
    await waitFor(() => bob.model.current.rooms[0]?.connection === 'connected')
    await waitFor(() => (bob.model.current.activeRoom?.actors.length ?? 0) >= 2)

    // 1. Verify `localWorkspaces` auto-discovery & persona-based collision-free `suggestAgentHandle`, then bind `@小林`
    expect(alice.model.current.localWorkspaces).toEqual([{ path: alice.repoDir, title: 'repo' }])
    alice.model.openDialog({ kind: 'bind_agent', roomId })
    const refreshedWs = await alice.model.refreshLocalWorkspaces()
    expect(refreshedWs).toEqual([{ path: alice.repoDir, title: 'repo' }])
    expect(
      suggestAgentHandle({
        ownerHandle: 'alice',
        existingHandles: new Set(['alice']),
      }),
    ).toBe('小林')
    expect(
      suggestAgentHandle({
        ownerHandle: 'alice',
        existingHandles: new Set(['alice', '小林']),
      }),
    ).toBe('阿杰')
    expect(
      suggestAgentHandle({
        locale: 'en',
        ownerHandle: 'alice',
        existingHandles: new Set(['alice', 'alex']),
      }),
    ).toBe('maya')

    const bound = await alice.model.bindAgent({
      roomId,
      handle: '小林' as Handle,
      displayName: '@小林',
      roleSummary: 'Frontend UI',
      workspacePath: alice.repoDir,
    })
    const sessionId = await alice.model.ensureAgentSession(roomId, bound.actorId)
    expect(sessionId).toBe(bound.sessionId)
    // Blank session exists in `agents`, NOT attached to workspaceRegistry before Turn 1!
    expect(alice.ctx.agents.get(sessionId as SessionId)).toBeDefined()
    expect(alice.attachedSessions).toHaveLength(0)

    // 2. Task lifecycle across Alice & Bob (`createTask -> claim -> submit_review -> approve`)
    const created = await alice.model.createTask({
      subject: 'Ship TaskBoard UI',
      description: 'Render tasks & scope overlaps',
      writeScopes: ['packages/client-ui/'],
    })
    await waitFor(() => bob.model.current.activeRoom?.tasks.some(t => t.taskId === created.taskId))

    await bob.model.transitionTask(created.taskId, 1, { action: 'claim' })
    await waitFor(() => alice.model.current.activeRoom?.tasks[0]?.status === 'in_progress')

    await bob.model.transitionTask(created.taskId, 2, {
      action: 'submit_review',
      reviewerActorId: alice.model.findLocalHumanActor()!.actorId,
    })
    await waitFor(() => alice.model.current.activeRoom?.tasks[0]?.status === 'in_review')

    await alice.model.transitionTask(created.taskId, 3, {
      action: 'approve',
      resultSummary: 'LGTM, TaskBoard merged',
    })
    const completed = await waitFor(() => {
      const t = bob.model.current.activeRoom?.tasks[0]
      return t?.status === 'completed' ? t : undefined
    })
    expect(completed.resultSummary).toBe('LGTM, TaskBoard merged')

    // 3. Kick Bob from MemberPanel (`model.kickNode`)
    const bobNodeId = bob.model.current.localNodeId!
    await alice.model.kickNode(roomId, bobNodeId)
    await waitFor(() => bob.model.current.rooms[0]?.connection === 'idle')

    // 4. Unbind `@a1-fe`
    await alice.model.unbindAgent(roomId, bound.actorId)
    await waitFor(() => alice.model.current.bindings.length === 0)
  })

  it('parses dsh-multiplayer CLI flags, reads hidden stdin invite, and redacts #psk from all log banners', async () => {
    const hostCmd = parseBundleCliArgs(['host', '--name', 'Sprint-7', '--relay', 'wss://relay.example.com', '--no-open'])
    expect(hostCmd).toEqual({
      mode: 'host',
      roomName: 'Sprint-7',
      relayUrl: 'wss://relay.example.com',
      profile: 'mp',
      noOpen: true,
    })
    const hostSpec = buildChildLaunchSpec(hostCmd, undefined, {})
    expect(hostSpec.dshArgs).toEqual(['--profile', 'mp', '--no-open'])
    expect(hostSpec.env['DSH_ROOM_HOST']).toBe('Sprint-7')
    expect(hostSpec.env['DSH_ROOM_RELAY']).toBe('wss://relay.example.com')

    // Read invite from stream (simulating hidden stdin when `dsh-multiplayer join` has no positional invite)
    const fakeStdin = new PassThrough()
    const secretInvite = 'dshm://127.0.0.1:8787/room_abc123?m=relay&t=tk_1234&h=0011223344556677#SUPER_SECRET_PSK_32BYTES_VALUE_XYZ'
    const readPromise = readSecretInviteLine(fakeStdin)
    fakeStdin.write(`${secretInvite}\n`)
    const readBack = await readPromise
    expect(readBack).toBe(secretInvite)

    const joinCmd = parseBundleCliArgs(['join', '--profile', 'team-dev'])
    const joinSpec = buildChildLaunchSpec(joinCmd, readBack, {})
    expect(joinSpec.env['DSH_ROOM_JOIN']).toBe(secretInvite)
    expect(joinSpec.safeBanner).not.toContain('SUPER_SECRET_PSK_32BYTES_VALUE_XYZ')
    expect(joinSpec.safeBanner).toContain('#[REDACTED]')
    expect(stripInviteFragmentForLog(`Failed joining ${secretInvite}`)).not.toContain('SUPER_SECRET_PSK_32BYTES_VALUE_XYZ')

    expect(isPluginMountedInConfigDump('plugins:\n  - name: "@dsh-multiplayer/host"')).toBe(true)
    expect(isPluginMountedInConfigDump('plugins: []')).toBe(false)
  })
})
