import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import { Worker } from 'node:worker_threads'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import TeamService from '@deepseek-ai/dsh-agent-team'
import * as ToolAgentTeam from '@deepseek-ai/dsh-tool-agent-team'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { PeerScope } from '@deepseek-ai/dsh-client-connection'
import CommandRuntime, { type CommandId } from '@deepseek-ai/dsh-commands'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import type { WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver'
import LlmRuntime, {
  LlmAdapter,
  createUserMessage,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import SessionStore, { type SessionId, validateSessionLog } from '@deepseek-ai/dsh-session'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionTitleService, { foldSessionTitle } from '@deepseek-ai/dsh-session-title'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as ToolSubagentControl from '@deepseek-ai/dsh-tool-subagent-control'
import SystemPrompt, { renderContextSnapshot, renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ApprovalService, { type ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { WorkingDirectoryService } from '@deepseek-ai/dsh-working-directory'
import { ensureRoomSession, isOwnerPeer, verifyHubSchema } from '../packages/host/lib/index.js'
import { ContractHarnessService } from './helpers/contract-harness-plugin.js'

type StepResponder = (req: GenerateOptions, callIndex: number) => StreamChunk[] | Promise<StreamChunk[]>

class ScriptedModelAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private readonly responder: StepResponder) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const idx = this.requests.length
    this.requests.push(options)
    const chunks = await this.responder(options, idx)
    for (const chunk of chunks) {
      yield chunk
    }
  }
}

function textChunks(text: string, inputTokens = 12, outputTokens = 8): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function toolCallChunks(calls: Array<{ id: string; name: string; args: Record<string, unknown> }>): StreamChunk[] {
  const out: StreamChunk[] = []
  calls.forEach((c, idx) => {
    const argumentsJson = JSON.stringify(c.args)
    out.push({ type: 'block-start', index: idx, blockType: 'tool-call' })
    out.push({
      type: 'block-end',
      index: idx,
      block: {
        type: 'tool-call',
        id: brandString<ToolCallId>(c.id),
        name: c.name,
        arguments: argumentsJson,
      },
    })
  })
  out.push({ type: 'usage', usage: { inputTokens: 15, outputTokens: 10, totalTokens: 25 } })
  out.push({ type: 'finish', reason: { kind: 'tool-calls' } })
  return out
}

function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  if (agent.status === 'idle') return Promise.resolve()
  return new Promise((resolve) => {
    const off = ctx.on('agent/status', ({ agent: a, status }) => {
      if (a === agent && status === 'idle') {
        off()
        resolve()
      }
    })
  })
}

const activeContexts: Context[] = []
const tempDirs: string[] = []

afterEach(async () => {
  for (const ctx of activeContexts.splice(0).reverse()) {
    await ctx.fiber.dispose()
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

async function createFullHarness(opts: {
  rootDir?: string
  responder?: StepResponder
  teamDefaultEnabled?: boolean
} = {}) {
  const rootDir = opts.rootDir ?? mkdtempSync(join(tmpdir(), 'dsh-mp-p0-spec-'))
  if (!opts.rootDir) tempDirs.push(rootDir)
  const sessionsDir = join(rootDir, 'sessions')
  const workspacesFile = join(rootDir, 'workspaces.json')
  const mpDataDir = join(rootDir, 'multiplayer')
  const repoDir = join(rootDir, 'repo')

  const { mkdirSync } = await import('node:fs')
  mkdirSync(repoDir, { recursive: true })

  const upgrades = new Map<string, WebUpgradeRoute>()
  const ctx = new Context()
  activeContexts.push(ctx)

  ctx.provide('webServer')
  ;(ctx as unknown as { webServer: unknown }).webServer = {
    register: () => () => {},
    registerUpgrade: (route: WebUpgradeRoute) => {
      upgrades.set(route.path, route)
      return () => upgrades.delete(route.path)
    },
  }
  ctx.provide('agentDefaultModel')
  ;(ctx as unknown as { agentDefaultModel: unknown }).agentDefaultModel = {
    currentSelection: () => ({ provider: 'mock', model: 'mock-1' }),
  }

  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(JsonlPersistence, { root: sessionsDir, compression: 'none' })
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(ApprovalService, { policy: 'ask' })
  await ctx.plugin(SandboxPolicyService)
  await ctx.plugin(CommandRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })

  const readWsRecords = (): Array<{ path: string; sessions: SessionId[] }> =>
    existsSync(workspacesFile) ? JSON.parse(readFileSync(workspacesFile, 'utf8')) : []
  const writeWsRecords = (items: Array<{ path: string; sessions: SessionId[] }>) =>
    writeFileSync(workspacesFile, JSON.stringify(items, null, 2))

  ctx.provide('workspaceRegistry')
  ;(ctx as unknown as { workspaceRegistry: unknown }).workspaceRegistry = {
    async create(wsPath: string) {
      const items = readWsRecords()
      if (!items.some(i => i.path === wsPath)) {
        items.push({ path: wsPath, sessions: [] })
        writeWsRecords(items)
      }
      return {
        path: wsPath,
        async attachSession(id: SessionId) {
          const cur = readWsRecords()
          const target = cur.find(i => i.path === wsPath)
          if (target && !target.sessions.includes(id)) {
            target.sessions.push(id)
            writeWsRecords(cur)
          }
        },
        async detachSession(id: SessionId) {
          const cur = readWsRecords()
          const target = cur.find(i => i.path === wsPath)
          if (target) {
            target.sessions = target.sessions.filter(s => s !== id)
            writeWsRecords(cur)
          }
        },
      }
    },
    list() {
      return readWsRecords()
    },
  }

  await ctx.plugin(SessionTitleService, {
    fallbackMaxWords: 8,
    fallbackMaxBytes: 80,
    maxTitleBytes: 200,
  })
  await ctx.plugin(LocalFileSystem)
  await ctx.plugin(WorkingDirectoryService, { defaultDirectory: repoDir })
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(ToolSubagentControl)
  await ctx.plugin(TeamService, { defaultEnabled: opts.teamDefaultEnabled ?? true })
  await ctx.plugin(ToolAgentTeam)

  const adapter = new ScriptedModelAdapter(opts.responder ?? (() => textChunks('ack from mock model')))
  ctx.llm.registerAdapter(['mock'], adapter)

  // Register global dummy tools (`bash`, `read`, `write`, `web_search`) to test permission guards & restrictions
  ctx.tools.register(defineTool({
    name: 'bash',
    description: 'Run shell command',
    parameters: { command: { type: 'string', required: true } },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } },
      render: () => [{ type: 'text', text: 'bash executed' }],
    },
    async execute() {
      return { ok: true }
    },
  }))
  ctx.tools.register(defineTool({
    name: 'write',
    description: 'Write file',
    parameters: { file_path: { type: 'string', required: true }, content: { type: 'string', required: true } },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { written: { type: 'boolean', required: true } } },
      render: () => [{ type: 'text', text: 'written' }],
    },
    async execute() {
      return { written: true }
    },
  }))
  let slowReadBarrier: (() => Promise<void>) | undefined
  ctx.tools.register(defineTool({
    name: 'read',
    description: 'Read file',
    parameters: { file_path: { type: 'string', required: true } },
    isConcurrencySafe: () => true,
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { content: { type: 'string', required: true } } },
      render: (_a, v) => [{ type: 'text', text: v.content }],
    },
    async execute(args) {
      if (slowReadBarrier) await slowReadBarrier()
      return { content: `contents:${args.file_path}` }
    },
  }))
  ctx.tools.register(defineTool({
    name: 'web_search',
    description: 'Search web',
    parameters: { q: { type: 'string', required: true } },
    isConcurrencySafe: () => true,
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { hits: { type: 'integer', required: true } } },
      render: () => [{ type: 'text', text: 'hits' }],
    },
    async execute() {
      return { hits: 1 }
    },
  }))

  await ctx.plugin(ContractHarnessService, { dataDir: mpDataDir })

  return {
    ctx,
    rootDir,
    sessionsDir,
    repoDir,
    upgrades,
    adapter,
    setSlowReadBarrier: (fn?: () => Promise<void>) => {
      slowReadBarrier = fn
    },
  }
}

describe('P0 Technical Verification Suite (V2, V4, V5, V6, V7, V8, V9)', () => {
  it('V2: rejects non-owner peer (e.g. share-viewer) on /multiplayer/ws with 403', async () => {
    const { upgrades } = await createFullHarness()
    const route = upgrades.get('/multiplayer/ws')
    expect(route).toBeDefined()
    expect(isOwnerPeer(undefined)).toBe(false)
    expect(isOwnerPeer({ principal: { kind: 'share-viewer' } } as unknown as PeerScope)).toBe(false)
    expect(isOwnerPeer({ principal: { kind: 'owner' } } as unknown as PeerScope)).toBe(true)

    const chunks: Buffer[] = []
    let destroyed = false
    const fakeSocket = new Duplex({
      read() {},
      write(chunk, _enc, cb) {
        chunks.push(Buffer.from(chunk))
        cb()
      },
      destroy(_err, cb) {
        destroyed = true
        cb(null)
      },
    })

    await route!.handler(
      {} as never,
      fakeSocket,
      Buffer.alloc(0),
      { principal: { kind: 'share-viewer' } } as unknown as PeerScope,
    )
    expect(destroyed).toBe(true)
    expect(Buffer.concat(chunks).toString('utf8')).toContain('403 Forbidden')
  })

  it('V4: executes complete L1 SQLite schema + Chinese trigram FTS5 + standalone single-file hub-worker', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-mp-v4-'))
    tempDirs.push(dir)
    const sqlRes = verifyHubSchema(join(dir, 'room.v1.sqlite'))
    expect(sqlRes.ok).toBe(true)
    expect(sqlRes.ftsHits).toBeGreaterThanOrEqual(2)

    const workerUrl = new URL('../packages/host/lib/hub-worker.js', import.meta.url)
    const workerSource = readFileSync(workerUrl, 'utf8')
    // Must contain ONLY node:* imports so packaged Desktop worker needs no runtime module hook (M7)
    const imports = [...workerSource.matchAll(/^import .+ from ["']([^"']+)["']/gm)].map(m => m[1])
    expect(imports.every(spec => spec?.startsWith('node:'))).toBe(true)

    const worker = new Worker(workerUrl)
    const msg = await new Promise<{ t: string; port: number; sasSample: string }>((res, rej) => {
      worker.once('message', res)
      worker.once('error', rej)
    })
    expect(msg.t).toBe('listening')
    expect(msg.port).toBeGreaterThan(0)
    expect(msg.sasSample).toMatch(/^\d{6}$/)
    worker.postMessage({ t: 'shutdown' })
  })

  it('V5: creates [Room] @test-agent session and restores full room capabilities on BOTH plugin resume AND external DSH resume', async () => {
    const sharedRoot = mkdtempSync(join(tmpdir(), 'dsh-mp-v5-'))
    tempDirs.push(sharedRoot)

    // Boot #1: create bound session
    const boot1 = await createFullHarness({ rootDir: sharedRoot })
    const binding = await boot1.ctx.contractHost.bindTestAgent({
      workspacePath: boot1.repoDir,
      handle: 'test-agent',
    })
    const sessionId = brandString<SessionId>(binding.sessionId)
    const agent1 = boot1.ctx.agents.get(sessionId)!
    expect(foldSessionTitle(agent1.session.snapshotEvents())?.title).toBe('[Room] @test-agent')
    const wsList = boot1.ctx.workspaceRegistry.list()
    expect(wsList.some(w => w.sessions.includes(sessionId))).toBe(true)
    await boot1.ctx.sessions.flush(agent1.session)
    await boot1.ctx.fiber.dispose()
    activeContexts.pop()

    // Boot #2 — Path (a): Resumed by plugin wakeup (`triggerWakeup` -> `resumeRoomSession`)
    const boot2 = await createFullHarness({ rootDir: sharedRoot })
    await boot2.ctx.contractHost.triggerWakeup({
      sessionId: binding.sessionId,
      mode: 'followup',
      text: 'Hello after restart path A',
      triggerSeqs: [42],
    })
    const agent2 = boot2.ctx.agents.get(sessionId)!
    await waitForIdle(boot2.ctx, agent2)
    expect(boot2.ctx.tools.get('room_send_message', agent2)).toBeDefined()
    const assembledA = await boot2.ctx.systemPrompt.assemble({ agent: agent2, scope: agent2 })
    expect(assembledA.sections.some(s => s.name === 'room:policy')).toBe(true)
    expect(assembledA.contexts.some(c => c.name === 'room:identity')).toBe(true)
    await boot2.ctx.fiber.dispose()
    activeContexts.pop()

    // Boot #3 — Path (b): Resumed FIRST by DSH's own `session-controller` (foreign `setup`, NOT plugin's `resumeRoomSession`!)
    const boot3 = await createFullHarness({ rootDir: sharedRoot })
    const foreignHandle = await boot3.ctx.agents.resume({
      resumeSessionId: sessionId,
      // Simulate `session-controller`'s own setup (no room tools or prompts inside setup!)
      setup: () => {},
    })
    const agent3 = foreignHandle.agent
    expect(boot3.ctx.tools.get('room_send_message', agent3)).toBeDefined()
    const assembledB = await boot3.ctx.systemPrompt.assemble({ agent: agent3, scope: agent3 })
    expect(assembledB.sections.some(s => s.name === 'room:policy')).toBe(true)
    expect(assembledB.contexts.some(c => c.name === 'room:identity')).toBe(true)
    // Local single-machine Agent Teams must also be disabled on this room session!
    expect(boot3.ctx.tools.schemas(agent3).some(t => t.name === 'team_task_create')).toBe(false)
    expect(boot3.ctx.agentTeams.isEnabled(agent3)).toBe(false)
    expect(renderPrompt(assembledB)).not.toContain('Agent Teams is available in this session')

    // Also verify `ensureRoomSession` lazy materialization for reserved sessionIds (L2 v3.1 §2.7 / §2.8)
    const reservedId = brandString<SessionId>('room-lazy-reserved-1')
    const firstEnsure = await ensureRoomSession(boot3.ctx, {
      sessionId: reservedId,
      workspacePath: boot3.repoDir,
      handle: 'lazy-agent',
    })
    expect(firstEnsure.created).toBe(true)
    const secondEnsure = await ensureRoomSession(boot3.ctx, {
      sessionId: reservedId,
      workspacePath: boot3.repoDir,
      handle: 'lazy-agent',
    })
    expect(secondEnsure.created).toBe(false)
    expect(secondEnsure.agent).toBe(firstEnsure.agent)
  })

  it('V6: delivers followup when idle, steer mid-turn, immediately wakes wait_agent on steer, and tracks per-turn causeSeqs + token usage', async () => {
    let stepCount = 0
    let releaseRead: (() => void) | undefined
    const readStarted = Promise.withResolvers<void>()

    const h = await createFullHarness({
      responder: async (_req) => {
        stepCount++
        if (stepCount === 1) {
          // Turn 1 Step 1: call slow `read` so we can inject a mid-turn `steer` while running!
          return toolCallChunks([{ id: 'call_read_1', name: 'read', args: { file_path: 'README.md' } }])
        }
        if (stepCount === 2) {
          // Turn 1 Step 2 (after mid-turn `steer` merged seq 103 into [101, 102]): call `room_send_message`!
          return toolCallChunks([{ id: 'call_send_1', name: 'room_send_message', args: { message: 'Combined reply' } }])
        }
        if (stepCount === 3) {
          return textChunks('Turn 1 finished', 20, 10)
        }
        if (stepCount === 4) {
          // Turn 2 Step 1: call `wait_agent` with 30s timeout — our `steer` must wake it immediately!
          return toolCallChunks([{ id: 'call_wait_1', name: 'wait_agent', args: { timeout_ms: 30_000 } }])
        }
        if (stepCount === 5) {
          // Turn 2 Step 2 (woken from `wait_agent` by `steer` seq 202): call `room_send_message`!
          return toolCallChunks([{ id: 'call_send_2', name: 'room_send_message', args: { message: 'Woke up!' } }])
        }
        if (stepCount === 6) {
          return textChunks('Turn 2 finished', 10, 5)
        }
        if (stepCount === 7) {
          // Turn 3 Step 1 (human prompt, no room-* source -> causeSeqs must be [])
          return toolCallChunks([{ id: 'call_send_3', name: 'room_send_message', args: { message: 'Human triggered' } }])
        }
        return textChunks('Turn 3 finished', 5, 5)
      },
    })

    h.setSlowReadBarrier(async () => {
      readStarted.resolve()
      await new Promise<void>((r) => {
        releaseRead = r
      })
    })

    const binding = await h.ctx.contractHost.bindTestAgent({
      workspacePath: h.repoDir,
      handle: 'b1-api',
    })
    const agent = h.ctx.agents.get(brandString<SessionId>(binding.sessionId))!

    // 1. Idle wakeup -> `followup` with coalesced triggerSeqs [101, 102]
    const mode1 = await h.ctx.contractHost.triggerWakeup({
      sessionId: binding.sessionId,
      mode: 'followup',
      text: 'Initial request',
      triggerSeqs: [101, 102],
    })
    expect(mode1).toBe('followup')

    // 2. Wait until `read` is actively running, then deliver mid-turn wakeup -> `steer` with [103]!
    await readStarted.promise
    expect(agent.status).toBe('running')
    const mode2 = await h.ctx.contractHost.triggerWakeup({
      sessionId: binding.sessionId,
      mode: 'followup', // `deliverToAgent` auto-selects `steer` because `agent.status === 'running'`!
      text: 'Mid-turn addendum',
      triggerSeqs: [103],
    })
    expect(mode2).toBe('steer')
    h.setSlowReadBarrier(undefined)
    releaseRead?.()

    await waitForIdle(h.ctx, agent)

    // 3. Turn 2: test `wait_agent` immediate wakeup on `steer`!
    const waitEntered = Promise.withResolvers<void>()
    const offWait = h.ctx.on('tools/execute', (exec, next) => {
      if (exec.name === 'wait_agent' && exec.agent === agent) {
        setTimeout(() => waitEntered.resolve(), 30)
      }
      return next()
    })
    await h.ctx.contractHost.triggerWakeup({
      sessionId: binding.sessionId,
      mode: 'followup',
      text: 'Ask teammate and wait',
      triggerSeqs: [201],
    })
    await waitEntered.promise
    offWait()

    const wakeStart = Date.now()
    await h.ctx.contractHost.triggerWakeup({
      sessionId: binding.sessionId,
      mode: 'steer',
      text: 'Teammate replied!',
      triggerSeqs: [202],
    })
    await waitForIdle(h.ctx, agent)
    const elapsedMs = Date.now() - wakeStart
    // Must wake immediately (< 2000ms), NOT wait for the 30,000ms timeout!
    expect(elapsedMs).toBeLessThan(2000)

    // 4. Turn 3: direct human message in session -> `causeSeqs` must reset to `[]` (`hop = 0`)!
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Owner direct command' }], source: { kind: 'user' } }))
    await waitForIdle(h.ctx, agent)

    // Inspect recorded `tool/result` values / requests across all 3 turns
    const toolResults = agent.session
      .snapshotEvents()
      .filter(e => e.type === 'tool/result')
    expect(toolResults.length).toBeGreaterThanOrEqual(5)

    // Verify exact `causeSeqs` captured by `room_send_message` across all 3 turns:
    // - Turn 1: idle `followup` [101, 102] + mid-turn `steer` [103] merged -> [101, 102, 103]
    // - Turn 2: new turn reset + `wait_agent` wakeup `steer` [202] merged -> [201, 202]
    // - Turn 3: direct human message (`source.kind = 'user'`) -> [] (`hop = 0`)
    const sent = h.ctx.contractHost.sentMessages.filter(m => m.sessionId === binding.sessionId)
    expect(sent).toHaveLength(3)
    expect(sent[0]?.message).toBe('Combined reply')
    expect([...(sent[0]?.causeSeqs ?? [])].sort((a, b) => a - b)).toEqual([101, 102, 103])
    expect(sent[1]?.message).toBe('Woke up!')
    expect([...(sent[1]?.causeSeqs ?? [])].sort((a, b) => a - b)).toEqual([201, 202])
    expect(sent[2]?.message).toBe('Human triggered')
    expect(sent[2]?.causeSeqs).toEqual([])

    // Also verify `tokenUsageBySession` accumulated `assistant/message` usage!
    expect(h.ctx.contractHost.tokenUsageBySession.get(binding.sessionId)).toBeGreaterThan(0)
    // After human Turn 3, `currentCauses` must be empty `[]`!
    expect(h.ctx.contractHost.getCurrentCausesFor(binding.sessionId)).toEqual([])
  })

  it('V7: scopes room_send_message to room session only, orders room:policy (610) & room:identity (125, required), and restricts resident agent tools', async () => {
    const h = await createFullHarness()
    const memberBind = await h.ctx.contractHost.bindTestAgent({
      workspacePath: h.repoDir,
      handle: 'a1-fe',
    })
    const residentBind = await h.ctx.contractHost.bindTestAgent({
      workspacePath: h.repoDir,
      handle: 'room-pm',
      resident: true,
    })
    const ordinaryHandle = await h.ctx.agents.create({
      sessionId: brandString<SessionId>('ordinary-session'),
      meta: { cwd: h.repoDir },
    })

    const memberAgent = h.ctx.agents.get(brandString<SessionId>(memberBind.sessionId))!
    const residentAgent = h.ctx.agents.get(brandString<SessionId>(residentBind.sessionId))!
    const ordinaryAgent = ordinaryHandle.agent

    // 1. Scoped tool visibility
    expect(h.ctx.tools.schemas(memberAgent).some(t => t.name === 'room_send_message')).toBe(true)
    expect(h.ctx.tools.schemas(residentAgent).some(t => t.name === 'room_send_message')).toBe(true)
    expect(h.ctx.tools.schemas(ordinaryAgent).some(t => t.name === 'room_send_message')).toBe(false)

    // 2. Resident agent restriction (`restrictResidentTools`): allows `web_search` + scoped `room_send_message`, blocks `bash` & `write`!
    const residentTools = h.ctx.tools.schemas(residentAgent).map(t => t.name)
    expect(residentTools).toContain('web_search')
    expect(residentTools).toContain('room_send_message')
    expect(residentTools).not.toContain('bash')
    expect(residentTools).not.toContain('write')

    // 3. Prompt ordering & `required: true` context survival
    const assembled = await h.ctx.systemPrompt.assemble({ agent: memberAgent, scope: memberAgent })
    const promptText = renderPrompt(assembled)
    expect(promptText).toContain('You are a member of a multiplayer room')

    const ctxNames = assembled.contexts.map(c => c.name)
    const subIdx = ctxNames.indexOf('subagent:identity')
    const roomIdx = ctxNames.indexOf('room:identity')
    expect(subIdx).toBeGreaterThanOrEqual(0)
    expect(roomIdx).toBeGreaterThan(subIdx)

    const snapshotText = renderContextSnapshot(assembled)
    expect(snapshotText).toContain('Your room handle is "@a1-fe"')
  })

  it('V8: enforces workspace-write + ask, emits waiting_local_approval -> running_tool -> thinking -> idle, handles rejection cleanly, and counts parallel tools', async () => {
    let nextApprovalOutcome: ApprovalOutcome = 'allowed-once'
    const approvalCalls: string[] = []
    let turnNum = 0

    let slowParallelResolve1: (() => void) | undefined
    let slowParallelResolve2: (() => void) | undefined

    const h = await createFullHarness({
      responder: async () => {
        turnNum++
        if (turnNum === 1) {
          // Allowed in-scope write (`allowed/ok.ts`) -> should NOT trigger approval!
          return toolCallChunks([{ id: 'w_ok', name: 'write', args: { file_path: 'allowed/ok.ts', content: '1' } }])
        }
        if (turnNum === 2) {
          return textChunks('in-scope write done')
        }
        if (turnNum === 3) {
          // `bash` -> MUST trigger `waiting_local_approval` + DSH native `approval/request` (approved)
          return toolCallChunks([{ id: 'b_allow', name: 'bash', args: { command: 'echo hi' } }])
        }
        if (turnNum === 4) {
          return textChunks('bash allowed done')
        }
        if (turnNum === 5) {
          // `bash` -> rejected by local owner! Must NOT enter `running_tool`, and MUST clear `waiting_local_approval`!
          return toolCallChunks([{ id: 'b_reject', name: 'bash', args: { command: 'rm -rf /' } }])
        }
        if (turnNum === 6) {
          return textChunks('observed rejection')
        }
        if (turnNum === 7) {
          // Two parallel `read` calls -> `inFlight` counter must stay in `running_tool` until BOTH finish!
          return toolCallChunks([
            { id: 'r_1', name: 'read', args: { file_path: 'a.txt' } },
            { id: 'r_2', name: 'read', args: { file_path: 'b.txt' } },
          ])
        }
        if (turnNum === 8) {
          return textChunks('parallel reads done')
        }
        if (turnNum === 9) {
          // Out-of-scope `write` (`src/outside.ts`), path traversal (`../escape.ts`), and symlink escape (`allowed/link-out.ts`)
          // -> ALL THREE must trigger `waiting_local_approval:write` + DSH native `approval/request`!
          return toolCallChunks([
            { id: 'w_out_1', name: 'write', args: { file_path: 'src/outside.ts', content: 'x' } },
            { id: 'w_out_2', name: 'write', args: { file_path: '../escape.ts', content: 'x' } },
            { id: 'w_out_3', name: 'write', args: { file_path: 'allowed/link-out.ts', content: 'x' } },
          ])
        }
        return textChunks('out-of-scope writes handled')
      },
    })

    // Register local owner UI approval answerer on `approval/request`
    h.ctx.on('approval/request', async (req) => {
      approvalCalls.push(req.toolName)
      return nextApprovalOutcome
    })

    const binding = await h.ctx.contractHost.bindTestAgent({
      workspacePath: h.repoDir,
      handle: 'sec-agent',
      writeScopes: ['allowed/'],
    })
    const agent = h.ctx.agents.get(brandString<SessionId>(binding.sessionId))!

    // Verify durable `sandbox/mode` and `approval/policy` events were logged on Session creation!
    const initEvents = agent.session.snapshotEvents()
    expect(initEvents.some(e => e.type === 'sandbox/mode' && e.data.mode === 'workspace-write')).toBe(true)
    expect(initEvents.some(e => e.type === 'approval/policy' && e.data.policy === 'ask')).toBe(true)

    // Case 1: In-scope `write` (`allowed/ok.ts`) -> 0 approval prompts!
    await h.ctx.contractHost.triggerWakeup({ sessionId: binding.sessionId, mode: 'followup', text: 'write allowed' })
    await waitForIdle(h.ctx, agent)
    expect(approvalCalls).toEqual([])

    // Case 2: `bash` approved -> `waiting_local_approval:bash` -> `running_tool:bash` -> `thinking` -> `idle`
    h.ctx.contractHost.activities.length = 0
    nextApprovalOutcome = 'allowed-once'
    await h.ctx.contractHost.triggerWakeup({ sessionId: binding.sessionId, mode: 'followup', text: 'run bash' })
    await waitForIdle(h.ctx, agent)
    expect(approvalCalls).toEqual(['bash'])
    const actAllow = [...h.ctx.contractHost.activities]
    const idxWait = actAllow.indexOf('waiting_local_approval:bash')
    const idxRun = actAllow.indexOf('running_tool:bash')
    expect(idxWait).toBeGreaterThanOrEqual(0)
    expect(idxRun).toBeGreaterThan(idxWait)
    expect(actAllow.at(-1)).toBe('idle')

    // Case 3: `bash` rejected -> `waiting_local_approval:bash` -> skips `running_tool:bash` -> `thinking` -> `idle`
    h.ctx.contractHost.activities.length = 0
    nextApprovalOutcome = 'rejected'
    await h.ctx.contractHost.triggerWakeup({ sessionId: binding.sessionId, mode: 'followup', text: 'run dangerous bash' })
    await waitForIdle(h.ctx, agent)
    const actReject = [...h.ctx.contractHost.activities]
    expect(actReject).toContain('waiting_local_approval:bash')
    expect(actReject).not.toContain('running_tool:bash')
    expect(actReject.indexOf('thinking', actReject.indexOf('waiting_local_approval:bash'))).toBeGreaterThan(
      actReject.indexOf('waiting_local_approval:bash'),
    )
    expect(actReject.at(-1)).toBe('idle')

    // Case 4: Parallel `read` calls -> `thinking` must NOT fire after the 1st finishes while the 2nd is still inFlight!
    let readCallIdx = 0
    const bothEntered = Promise.withResolvers<void>()
    h.setSlowReadBarrier(() => {
      readCallIdx++
      if (readCallIdx === 1) {
        return new Promise<void>((r) => {
          slowParallelResolve1 = r
        })
      }
      bothEntered.resolve()
      return new Promise<void>((r) => {
        slowParallelResolve2 = r
      })
    })
    h.ctx.contractHost.activities.length = 0
    void h.ctx.contractHost.triggerWakeup({ sessionId: binding.sessionId, mode: 'followup', text: 'parallel reads' })
    await bothEntered.promise
    const beforeFirstDoneLen = h.ctx.contractHost.activities.length
    slowParallelResolve1?.()
    await new Promise(r => setTimeout(r, 50))
    // While 2nd read is still running, NO premature 'thinking' should have been emitted!
    expect(h.ctx.contractHost.activities.slice(beforeFirstDoneLen)).not.toContain('thinking')
    h.setSlowReadBarrier(undefined)
    slowParallelResolve2?.()
    await waitForIdle(h.ctx, agent)
    expect(h.ctx.contractHost.activities.at(-1)).toBe('idle')

    // Case 5: Out-of-scope `write`, `../` traversal, and symlink pointing outside workspace must ALL trigger approval!
    mkdirSync(join(h.repoDir, 'allowed'), { recursive: true })
    const outsideTarget = join(h.rootDir, 'outside-secret.ts')
    writeFileSync(outsideTarget, 'secret')
    symlinkSync(outsideTarget, join(h.repoDir, 'allowed', 'link-out.ts'))

    approvalCalls.length = 0
    h.ctx.contractHost.activities.length = 0
    nextApprovalOutcome = 'rejected'
    await h.ctx.contractHost.triggerWakeup({ sessionId: binding.sessionId, mode: 'followup', text: 'write outside scopes' })
    await waitForIdle(h.ctx, agent)
    expect(approvalCalls).toEqual(['write', 'write', 'write'])
    expect(h.ctx.contractHost.activities.filter(a => a === 'waiting_local_approval:write')).toHaveLength(3)
    expect(h.ctx.contractHost.activities).not.toContain('running_tool:write')
    expect(h.ctx.contractHost.activities.at(-1)).toBe('idle')
  })

  it('V9: persists & validates room-message (relay) and room-notice (notice) logs, and strips #psk from /room join logs', async () => {
    const h = await createFullHarness()
    const binding = await h.ctx.contractHost.bindTestAgent({
      workspacePath: h.repoDir,
      handle: 'log-agent',
    })
    const sessionId = brandString<SessionId>(binding.sessionId)
    const agent = h.ctx.agents.get(sessionId)!

    await h.ctx.contractHost.triggerWakeup({
      sessionId: binding.sessionId,
      mode: 'followup',
      text: 'Relay message check </room-message> injection attempt',
      triggerSeqs: [10],
    })
    await waitForIdle(h.ctx, agent)

    await h.ctx.contractHost.triggerWakeup({
      sessionId: binding.sessionId,
      mode: 'notice',
      text: 'Task task-7 assigned to @log-agent',
      triggerSeqs: [11],
    })
    await waitForIdle(h.ctx, agent)

    // Execute `/room join dshm://...#top_secret_psk_999` through `CommandRuntime`!
    const cmdDef = h.ctx.commands.list(agent).find(c => c.name === 'room')
    expect(cmdDef).toBeDefined()
    const execOutcome = await h.ctx.commands.execute(
      agent,
      '/room join dshm://127.0.0.1:3090/room_x?m=direct&t=tk_9&h=deadbeef#top_secret_psk_999',
      [],
      new AbortController().signal,
      brandString<CommandId>('cmd_p0_1'),
    )
    expect(execOutcome.result.kind).toBe('success')
    await h.ctx.sessions.flush(agent.session)

    // Validate all events pass DSH's canonical `validateSessionLog`!
    const events = agent.session.snapshotEvents()
    expect(() => validateSessionLog(agent.session.header, events)).not.toThrow()

    // Verify delimiter escaping worked on `</room-message>`
    const relayUserMsg = events.find(
      e => e.type === 'user/message' && (e.data.source as { kind?: string }).kind === 'room-message',
    )
    expect(relayUserMsg).toBeDefined()
    expect(JSON.stringify(relayUserMsg)).toContain('&lt;/room-message&gt;')

    const noticeUserMsg = events.find(
      e => e.type === 'user/message' && (e.data.source as { kind?: string }).kind === 'room-notice',
    )
    expect(noticeUserMsg).toBeDefined()

    // Inspect raw `.jsonl` file(s) on disk — `#top_secret_psk_999` MUST NOT appear anywhere!
    const files = readdirSync(h.sessionsDir, { recursive: true })
      .map(f => join(h.sessionsDir, String(f)))
      .filter(f => f.endsWith('.jsonl'))
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      const raw = readFileSync(file, 'utf8')
      expect(raw).not.toContain('top_secret_psk_999')
    }
  })
})
