import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import TeamService from '@deepseek-ai/dsh-agent-team'
import * as ToolAgentTeam from '@deepseek-ai/dsh-tool-agent-team'
import { brandString } from '@deepseek-ai/dsh-brand'
import CommandRuntime, { type CommandId } from '@deepseek-ai/dsh-commands'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import LlmRuntime, {
  LlmAdapter,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionTitleService, { foldSessionTitle } from '@deepseek-ai/dsh-session-title'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as ToolSubagentControl from '@deepseek-ai/dsh-tool-subagent-control'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ApprovalService, { type ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { WorkingDirectoryService } from '@deepseek-ai/dsh-working-directory'
import { DEFAULT_GENERAL_CHANNEL_ID, type Handle } from 'openpals-protocol'
import OpenPalsHostService, { type Config as HostConfig } from '../packages/host/lib/index.js'

type StepResponder = (req: GenerateOptions, callIndex: number) => StreamChunk[] | Promise<StreamChunk[]>

class ScriptedModelAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private responder: StepResponder) {
    super()
  }

  setResponder(next: StepResponder): void {
    this.responder = next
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

function toolCallChunks(
  calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
  inputTokens = 15,
  outputTokens = 10,
): StreamChunk[] {
  const out: StreamChunk[] = []
  calls.forEach((c, idx) => {
    out.push({ type: 'block-start', index: idx, blockType: 'tool-call' })
    out.push({
      type: 'block-end',
      index: idx,
      block: {
        type: 'tool-call',
        id: brandString<ToolCallId>(c.id),
        name: c.name,
        arguments: JSON.stringify(c.args),
      },
    })
  })
  out.push({ type: 'usage', usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens } })
  out.push({ type: 'finish', reason: { kind: 'tool-calls' } })
  return out
}

async function waitFor<T>(
  read: () => T | undefined | false,
  timeoutMs = 8_000,
  stepMs = 20,
  debug?: () => unknown,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = read()
    if (val !== undefined && val !== false) return val
    await new Promise(r => setTimeout(r, stepMs))
  }
  const extra = debug ? ` | debug=${JSON.stringify(debug())}` : ''
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition${extra}`)
}

function hasAgentIdentity(req: GenerateOptions, handle: string): boolean {
  return JSON.stringify(req.messages).includes(`Your room handle is \\"@${handle}\\"`)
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

async function createHostInstance(opts: {
  rootDir?: string
  displayName: string
  coalesceWindowMs?: number
  responder?: StepResponder
  hostConfig?: Partial<HostConfig>
}) {
  const rootDir = opts.rootDir ?? mkdtempSync(join(tmpdir(), `dsh-mp-m4-${opts.displayName.toLowerCase()}-`))
  if (!opts.rootDir) tempDirs.push(rootDir)
  const sessionsDir = join(rootDir, 'sessions')
  const workspacesFile = join(rootDir, 'workspaces.json')
  const mpDataDir = join(rootDir, 'multiplayer')
  const repoDir = join(rootDir, 'repo')
  mkdirSync(repoDir, { recursive: true })

  const ctx = new Context()
  activeContexts.push(ctx)

  ctx.provide('webServer')
  ;(ctx as unknown as { webServer: unknown }).webServer = {
    register: () => () => {},
    registerUpgrade: () => () => {},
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
  ;(ctx as unknown as { workspaceRegistry: { create: (p: string) => Promise<unknown>; list: () => Array<{ path: string; sessions: SessionId[] }> } }).workspaceRegistry = {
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
  await ctx.plugin(TeamService, { defaultEnabled: true })
  await ctx.plugin(ToolAgentTeam)

  const adapter = new ScriptedModelAdapter(opts.responder ?? (() => textChunks('ack')))
  ctx.llm.registerAdapter(['mock'], adapter)

  const writtenFiles: string[] = []
  ctx.tools.register(defineTool({
    name: 'write',
    description: 'Write file to workspace',
    parameters: {
      file_path: { type: 'string', required: true },
      content: { type: 'string', required: true },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { written: { type: 'boolean', required: true } },
      },
      render: (_args) => [{ type: 'text', text: 'written' }],
    },
    async execute(args) {
      writtenFiles.push(args.file_path)
      return { written: true }
    },
  }))

  const hostFork = await ctx.plugin(OpenPalsHostService, {
    dataDir: mpDataDir,
    displayName: opts.displayName,
    listenHost: '127.0.0.1',
    listenPort: 0,
    tunnel: 'none',
    coalesceWindowMs: opts.coalesceWindowMs ?? 60,
    ...opts.hostConfig,
  })

  return {
    ctx,
    hostFork,
    mp: ctx.openpals,
    adapter,
    rootDir,
    sessionsDir,
    mpDataDir,
    repoDir,
    writtenFiles,
    listAttachedSessions: (wsPath = repoDir): SessionId[] => {
      return readWsRecords().find(r => r.path === wsPath)?.sessions ?? []
    },
  }
}

describe('M4 Multi-Room Container, AgentBridge & Dual-Node Scripted LLM Collaboration', () => {
  it('enforces cross-room isolation, sharedWorkspace overlap warning, and blank-session anti-hijack (deferWorkspaceAttach)', async () => {
    const r1Reads: unknown[] = []
    const stepByAgent = new Map<string, number>()

    const host = await createHostInstance({
      displayName: 'Alice',
      coalesceWindowMs: 25,
      responder: (req) => {
        const isA1 = hasAgentIdentity(req, 'a1')
        const key = isA1 ? 'a1' : 'other'
        const idx = (stepByAgent.get(key) ?? 0) + 1
        stepByAgent.set(key, idx)

        if (isA1 && idx === 1) {
          return toolCallChunks([
            { id: 'c_mem', name: 'room_list_members', args: {} },
            { id: 'c_msg', name: 'room_read_messages', args: { limit: 20 } },
            { id: 'c_tsk', name: 'room_task_list', args: {} },
          ])
        }
        r1Reads.push(req.messages)
        return textChunks('R1 check complete')
      },
    })

    const r1 = await host.mp.hostRoom({ name: 'Room-R1', mode: 'direct' })
    const r2 = await host.mp.hostRoom({ name: 'Room-R2', mode: 'direct' })
    expect(r1.roomId).not.toBe(r2.roomId)

    const b1 = await host.mp.bindAgent({
      roomId: r1.roomId,
      handle: 'a1' as Handle,
      displayName: 'Agent R1',
      roleSummary: 'Frontend R1',
      workspacePath: host.repoDir,
    })
    expect(b1.sharedWorkspace).toBe(false)

    const b2 = await host.mp.bindAgent({
      roomId: r2.roomId,
      handle: 'a2' as Handle,
      displayName: 'Agent R2',
      roleSummary: 'Backend R2',
      workspacePath: host.repoDir,
    })

    // 1. Distinct SessionIds + sharedWorkspace flag set on both bindings sharing `host.repoDir` once b2 is bound
    expect(b1.sessionId).not.toBe(b2.sessionId)
    expect(b2.sharedWorkspace).toBe(true)
    const allBindings = host.mp.bindings.current
    expect(allBindings.find(x => x.actorId === b1.actorId)?.sharedWorkspace).toBe(true)
    expect(allBindings.find(x => x.actorId === b2.actorId)?.sharedWorkspace).toBe(true)

    // 2. Blank-session anti-hijack: `ensureAgentSession` creates blank session WITHOUT attaching to workspaceRegistry!
    const ensured = await host.mp.ensureAgentSession(r1.roomId, b1.actorId)
    expect(String(ensured.sessionId)).toBe(b1.sessionId)
    expect(host.listAttachedSessions()).not.toContain(ensured.sessionId)

    const a1Agent = host.ctx.agents.get(ensured.sessionId)!
    expect(foldSessionTitle(a1Agent.session.snapshotEvents())?.title).toBe('[Room] @a1')
    // Team tools disabled on room-bound agent
    expect(host.ctx.tools.schemas(a1Agent).some(t => t.name === 'team_task_create')).toBe(false)

    // Seed secret messages and tasks in Room R2
    const r2Node = host.mp.manager.getRoomNode(r2.roomId)!
    const r2Alice = r2Node.view.current.actors.find(a => a.kind === 'human')!
    const r2MsgRes = await host.mp.command(r2.roomId, r2Alice.actorId, {
      type: 'message.send',
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      bodyMd: 'TOP_SECRET_R2_ONLY_PAYLOAD',
    })
    expect(r2MsgRes.kind).toBe('ack')
    const r2TaskRes = await host.mp.command(r2.roomId, r2Alice.actorId, {
      type: 'task.create',
      subject: 'SECRET_R2_TASK',
      description: 'Never visible in R1',
      writeScopes: ['r2/'],
      blockedBy: [],
    })
    expect(r2TaskRes.kind).toBe('ack')

    // Wake `@a1` in Room R1 -> starts Turn 1 -> automatically attaches session to workspaceRegistry!
    const r1Node = host.mp.manager.getRoomNode(r1.roomId)!
    const r1Alice = r1Node.view.current.actors.find(a => a.kind === 'human')!
    const r1MsgRes = await host.mp.command(r1.roomId, r1Alice.actorId, {
      type: 'message.send',
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      bodyMd: 'Hello @a1 check R1 state only',
    })
    expect(r1MsgRes.kind).toBe('ack')

    await waitFor(() => r1Reads.length >= 1)
    await waitForIdle(host.ctx, a1Agent)

    // Background room sessions are NEVER attached to personal DSH workspaces (Workspace & Lifecycle RFC)
    expect(host.listAttachedSessions()).not.toContain(ensured.sessionId)

    // R1 tool outputs must contain R1 message and ZERO R2 messages/tasks/actors!
    const toolResultJson = JSON.stringify(r1Reads[0])
    expect(toolResultJson).toContain('Hello @a1 check R1 state only')
    expect(toolResultJson).not.toContain('TOP_SECRET_R2_ONLY_PAYLOAD')
    expect(toolResultJson).not.toContain('SECRET_R2_TASK')
    expect(toolResultJson).not.toContain('Agent R2')
  })

  it('runs end-to-end dual-node collaboration: coalesced wakeup, writeScopes + waiting_local_approval, handoff to @a2-qa, and synchronous wait_agent steer', async () => {
    let b1TurnStep = 0
    let b1RepliedToFe = false
    let a2TurnStep = 0
    let a1TurnStep = 0
    let createdTaskId = ''

    const bobApprovals: string[] = []
    let releaseBobApproval: (() => void) | undefined
    const bobApprovalEntered = Promise.withResolvers<void>()

    const alice = await createHostInstance({
      displayName: 'Alice',
      coalesceWindowMs: 40,
      responder: (req) => {
        if (hasAgentIdentity(req, 'a2-qa')) {
          a2TurnStep++
          if (a2TurnStep === 1) {
            return toolCallChunks([
              { id: 'qa_list', name: 'room_task_list', args: { status: 'in_progress' } },
            ])
          }
          if (a2TurnStep === 2) {
            return toolCallChunks([
              {
                id: 'qa_done',
                name: 'room_task_update',
                args: {
                  task_id: createdTaskId,
                  action: 'complete',
                  expected_revision: 3,
                  result_summary: 'QA verified payment endpoint',
                },
              },
              {
                id: 'qa_msg',
                name: 'room_send_message',
                args: { message: 'QA passed for payment endpoint!' },
              },
            ])
          }
          return textChunks('a2-qa finished')
        }

        if (hasAgentIdentity(req, 'a1-fe')) {
          a1TurnStep++
          if (a1TurnStep === 1) {
            // Send question to `@b1-api` AND immediately block in `wait_agent` inside the SAME turn!
            return toolCallChunks([
              {
                id: 'fe_ask',
                name: 'room_send_message',
                args: { message: '@b1-api what response field did you return for /pay?' },
              },
              {
                id: 'fe_wait',
                name: 'wait_agent',
                args: { timeout_ms: 15_000 },
              },
            ])
          }
          return textChunks('a1-fe received steer answer in same turn!')
        }

        return textChunks('alice default')
      },
    })

    const bob = await createHostInstance({
      displayName: 'Bob',
      coalesceWindowMs: 120,
      responder: (req) => {
        const lastMsgText = JSON.stringify(req.messages)
        // Phase 2: `@a1-fe` asked `@b1-api` a question while waiting in `wait_agent`
        if (lastMsgText.includes('what response field did you return for /pay?') && b1TurnStep >= 6) {
          b1TurnStep++
          if (!b1RepliedToFe) {
            b1RepliedToFe = true
            return toolCallChunks([
              {
                id: 'b1_reply_fe',
                name: 'room_send_message',
                args: { message: '@a1-fe we return { paymentId, ok: true }!' },
              },
            ])
          }
          return textChunks('b1-api answered a1-fe')
        }

        // Phase 1: Coalesced initial wakeup -> discover members -> create task -> claim task -> write in-scope & out-of-scope -> handoff to `@a2-qa`
        b1TurnStep++
        if (b1TurnStep === 1) {
          return toolCallChunks([
            { id: 'b1_members', name: 'room_list_members', args: {} },
            {
              id: 'b1_create',
              name: 'room_task_create',
              args: {
                subject: 'Implement /pay API',
                description: 'Build /pay handler and handoff to QA',
                write_scopes: ['api/'],
              },
            },
          ])
        }
        if (b1TurnStep === 2) {
          // Extract created task id (`task-1`) from tool result in req.messages and claim it!
          const match = /(task-\d+)/.exec(lastMsgText)
          if (match?.[1]) createdTaskId = match[1]
          return toolCallChunks([
            {
              id: 'b1_claim',
              name: 'room_task_update',
              args: {
                task_id: createdTaskId,
                expected_revision: 1,
                action: 'claim',
              },
            },
          ])
        }
        if (b1TurnStep === 3) {
          // Write `api/pay.ts` (inside writeScopes of owned `in_progress` task -> NO approval!)
          return toolCallChunks([
            { id: 'b1_w_in', name: 'write', args: { file_path: 'api/pay.ts', content: 'export const pay = true' } },
          ])
        }
        if (b1TurnStep === 4) {
          // Write `web/ui.tsx` (OUTSIDE writeScopes `['api/']` -> triggers local approval on Bob & remote `waiting_local_approval` on Alice!)
          return toolCallChunks([
            { id: 'b1_w_out', name: 'write', args: { file_path: 'web/ui.tsx', content: 'export const ui = true' } },
          ])
        }
        if (b1TurnStep === 5) {
          // Handoff task (currently rev 2 after create + claim) to `@a2-qa`!
          return toolCallChunks([
            {
              id: 'b1_handoff',
              name: 'room_task_update',
              args: {
                task_id: createdTaskId,
                action: 'handoff',
                expected_revision: 2,
                owner: 'a2-qa',
                note: 'API ready in api/pay.ts, handing off to @a2-qa',
              },
            },
          ])
        }
        return textChunks('b1-api phase 1 complete')
      },
    })

    bob.ctx.on('approval/request', async (req) => {
      bobApprovals.push(req.toolName)
      bobApprovalEntered.resolve()
      await new Promise<void>((resolve) => {
        releaseBobApproval = resolve
      })
      return 'allowed-once' satisfies ApprovalOutcome
    })

    // 1. Alice hosts room via `/room host` slash command; Bob joins via `/room join <invite>`
    const aliceCmdSession = await alice.ctx.agents.create({
      sessionId: brandString<SessionId>('alice-cli-session'),
      meta: { cwd: alice.repoDir },
    })
    const bobCmdSession = await bob.ctx.agents.create({
      sessionId: brandString<SessionId>('bob-cli-session'),
      meta: { cwd: bob.repoDir },
    })

    const hostExec = await alice.ctx.commands.execute(
      aliceCmdSession.agent,
      '/room host Sprint-M4',
      [],
      new AbortController().signal,
      brandString<CommandId>('cmd_m4_host'),
    )
    expect(hostExec.result.kind).toBe('success')
    const inviteLine = (hostExec.result as { text: string }).text.split('\n').find(l => l.startsWith('dshm://'))!
    const pskFragment = inviteLine.split('#')[1]!
    expect(pskFragment.length).toBeGreaterThan(20)
    const roomId = alice.mp.rooms.current[0]!.roomId

    const joinExec = await bob.ctx.commands.execute(
      bobCmdSession.agent,
      `/room join ${inviteLine}`,
      [],
      new AbortController().signal,
      brandString<CommandId>('cmd_m4_join'),
    )
    expect(joinExec.result.kind).toBe('success')
    await bob.ctx.sessions.flush(bobCmdSession.agent.session)
    // Verify `#psk` was stripped from recorded slash command and never written to sessionsDir
    expect(bob.mp.lastSlashCommand).not.toContain(pskFragment)
    if (existsSync(bob.sessionsDir)) {
      for (const f of readdirSync(bob.sessionsDir, { recursive: true }).map(String)) {
        const full = join(bob.sessionsDir, f)
        if (full.endsWith('.jsonl')) {
          expect(readFileSync(full, 'utf8')).not.toContain(pskFragment)
        }
      }
    }

    // 2. Wait for Bob to connect directly via invite
    await waitFor(() => bob.mp.rooms.current[0]?.connection === 'connected')

    // 3. Bind `@a1-fe`, `@a2-qa` on Alice and `@b1-api` on Bob
    const a1Binding = await alice.mp.bindAgent({
      roomId,
      handle: 'a1-fe' as Handle,
      displayName: 'Alice FE',
      roleSummary: 'Frontend engineer',
      workspacePath: alice.repoDir,
    })
    const a2Binding = await alice.mp.bindAgent({
      roomId,
      handle: 'a2-qa' as Handle,
      roleSummary: 'QA verifier',
      displayName: 'Alice QA',
      workspacePath: alice.repoDir,
    })
    const b1Binding = await bob.mp.bindAgent({
      roomId,
      handle: 'b1-api' as Handle,
      displayName: 'Bob API',
      roleSummary: 'Backend API engineer',
      workspacePath: bob.repoDir,
    })

    // Record ephemeral activities observed on Alice's CaptainRoomNode
    const aliceObservedActivities: Array<{ actorId: string; phase: string; detail?: string }> = []
    alice.mp.subscribe(roomId, (frame) => {
      if (frame.kind === 'ephemeral' && frame.state.type === 'agent.activity') {
        aliceObservedActivities.push({
          actorId: frame.state.actorId,
          phase: frame.state.phase,
          detail: frame.state.detail,
        })
      }
    })

    // 4. Alice posts TWO `@b1-api` messages back-to-back within Bob's 120ms coalescing window!
    const aliceHuman = alice.mp.manager.getRoomNode(roomId)!.view.current.actors.find(
      a => a.nodeId === alice.mp.manager.identity.nodeId && a.kind === 'human',
    )!
    const m1 = await alice.mp.command(roomId, aliceHuman.actorId, {
      type: 'message.send',
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      bodyMd: 'Hey @b1-api please start building the /pay API.',
    })
    const m2 = await alice.mp.command(roomId, aliceHuman.actorId, {
      type: 'message.send',
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      bodyMd: 'Also @b1-api remember to claim write_scopes api/ and handoff to teammate a2-qa!',
    })
    expect(m1.kind).toBe('ack')
    expect(m2.kind).toBe('ack')
    const seq1 = (m1 as { data: { seq: number } }).data.seq
    const seq2 = (m2 as { data: { seq: number } }).data.seq

    // Wait until `@b1-api` hits the out-of-scope `web/ui.tsx` approval barrier (meaning in-scope `api/pay.ts` ALREADY succeeded with 0 approvals!)
    await bobApprovalEntered.promise
    expect(bob.writtenFiles).toEqual(['api/pay.ts'])
    expect(bobApprovals).toEqual(['write'])

    // Verify Alice's node observed `@b1-api` enter `waiting_local_approval` in real time!
    await waitFor(() =>
      aliceObservedActivities.some(
        a => a.actorId === b1Binding.actorId && a.phase === 'waiting_local_approval' && a.detail === 'write',
      ),
    )

    // Verify the TWO `@b1-api` mentions were coalesced into ONE `room-message` with `triggerSeqs: [seq1, seq2]`!
    const b1Agent = bob.ctx.agents.get(brandString<SessionId>(b1Binding.sessionId))!
    const b1UserEvents = b1Agent.session.snapshotEvents().filter(
      e => e.type === 'user/message' && (e.data.source as { kind?: string }).kind === 'room-message',
    )
    expect(b1UserEvents).toHaveLength(1)
    const coalescedSrc = b1UserEvents[0]!.data.source as {
      kind: string
      triggerSeqs: number[]
    }
    expect(coalescedSrc.kind).toBe('room-message')
    expect(coalescedSrc.triggerSeqs).toEqual([seq1, seq2])

    // Release Bob's local approval -> `@b1-api` writes `web/ui.tsx` and calls `room_task_update(handoff)` to `@a2-qa` -> `@a2-qa` wakes on Alice and completes the task!
    releaseBobApproval?.()
    await waitFor(
      () => {
        const task = alice.mp.manager.getRoomNode(roomId)?.view.current.tasks.find(t => t.taskId === createdTaskId)
        return task?.status === 'completed' ? task : undefined
      },
      3_500,
      20,
      () => ({
        createdTaskId,
        b1TurnStep,
        a2TurnStep,
        tasks: alice.mp.manager.getRoomNode(roomId)?.view.current.tasks,
        b1Events: b1Agent.session.snapshotEvents().slice(-4),
      }),
    )

    const completedTask = alice.mp.manager.getRoomNode(roomId)!.view.current.tasks.find(t => t.taskId === createdTaskId)!
    expect(completedTask.ownerActorId).toBe(a2Binding.actorId)
    expect(completedTask.resultSummary).toContain('QA verified payment endpoint')
    expect(bob.writtenFiles).toEqual(['api/pay.ts', 'web/ui.tsx'])

    // Wait for `@b1-api` and `@a2-qa` (running in its isolated Task ExecutionRun session) to settle idle before Phase 2
    await waitForIdle(bob.ctx, b1Agent)
    const a2TaskRun = alice.mp.manager.executions.current.find(
      r => r.actorId === a2Binding.actorId && r.scope === 'task' && r.taskId === createdTaskId,
    )
    expect(a2TaskRun).toBeDefined()
    const a2Agent = alice.ctx.agents.get(brandString<SessionId>(a2TaskRun!.sessionId))!
    await waitForIdle(alice.ctx, a2Agent)

    // 5. Synchronous `wait_agent` wakeup via `steer()`!
    // Alice mentions `@a1-fe` -> `@a1-fe` sends question to `@b1-api` + calls `wait_agent(15_000)` -> `@b1-api` replies -> `@a1-fe` wakes immediately (<2s) in the SAME turn!
    const tStart = Date.now()
    const askSeedRes = await alice.mp.command(roomId, aliceHuman.actorId, {
      type: 'message.send',
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      bodyMd: '@a1-fe please confirm /pay response schema with @b1-api right now.',
    })
    expect(askSeedRes.kind).toBe('ack')

    await waitFor(() => a1TurnStep >= 2)
    const a1Agent = alice.ctx.agents.get(brandString<SessionId>(a1Binding.sessionId))!
    await waitForIdle(alice.ctx, a1Agent)
    const elapsedMs = Date.now() - tStart
    expect(elapsedMs).toBeLessThan(3_500)
  })

  it('trips hop = 7 > 6 circuit breaker, enforces UTC dailyTokenLimit (budget_paused), and restores autoConnect rooms on restart', async () => {
    let pingCount = 0
    let pongCount = 0
    let budgetBotCalls = 0

    const isNewUserWake = (req: GenerateOptions): boolean => {
      const nonContext = req.messages.filter(
        m => !JSON.stringify(m).includes('working-directory:current'),
      )
      return JSON.stringify(nonContext.at(-1) ?? '').includes('<room-message>')
    }

    const alice = await createHostInstance({
      displayName: 'Alice',
      coalesceWindowMs: 10,
      responder: (req) => {
        if (hasAgentIdentity(req, 'ping-a')) {
          if (isNewUserWake(req)) {
            pingCount++
            return toolCallChunks([
              { id: `pa_${pingCount}`, name: 'room_send_message', args: { message: `@ping-b ping #${pingCount}` } },
            ])
          }
          return textChunks('ping-a turn done')
        }
        if (hasAgentIdentity(req, 'budget-bot')) {
          budgetBotCalls++
          // Emit 50 total tokens (input 30 + output 20) to exceed dailyTokenLimit = 40 on Turn 1!
          return textChunks('budget-bot answered once', 30, 20)
        }
        return textChunks('alice ack')
      },
    })

    const bob = await createHostInstance({
      displayName: 'Bob',
      coalesceWindowMs: 10,
      responder: (req) => {
        if (hasAgentIdentity(req, 'ping-b')) {
          if (isNewUserWake(req)) {
            pongCount++
            return toolCallChunks([
              { id: `pb_${pongCount}`, name: 'room_send_message', args: { message: `@ping-a pong #${pongCount}` } },
            ])
          }
          return textChunks('ping-b turn done')
        }
        return textChunks('bob ack')
      },
    })

    const hosted = await alice.mp.hostRoom({ name: 'Guard-Room', mode: 'direct' })
    const roomId = hosted.roomId
    await bob.mp.joinRoom({ inviteUri: hosted.invite })
    await waitFor(() => bob.mp.rooms.current[0]?.connection === 'connected')

    await alice.mp.bindAgent({
      roomId,
      handle: 'ping-a' as Handle,
      displayName: 'Ping A',
      roleSummary: 'Ping bot',
      workspacePath: alice.repoDir,
    })
    const budgetBind = await alice.mp.bindAgent({
      roomId,
      handle: 'budget-bot' as Handle,
      displayName: 'Budget Bot',
      roleSummary: 'Token-capped helper',
      workspacePath: alice.repoDir,
      dailyTokenLimit: 40,
    })
    await bob.mp.bindAgent({
      roomId,
      handle: 'ping-b' as Handle,
      displayName: 'Ping B',
      roleSummary: 'Pong bot',
      workspacePath: bob.repoDir,
    })

    const aliceHuman = alice.mp.manager.getRoomNode(roomId)!.view.current.actors.find(
      a => a.nodeId === alice.mp.manager.identity.nodeId && a.kind === 'human',
    )!

    // 1. Trigger infinite `@ping-a` <-> `@ping-b` loop:
    // Human seed (hop 0) -> `@ping-a` (hop 1) -> `@ping-b` (hop 2) -> ... -> hop 7 (`wakeSuppressed: true`!)
    const seedLoopRes = await alice.mp.command(roomId, aliceHuman.actorId, {
      type: 'message.send',
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      bodyMd: 'Start @ping-a loop test',
    })
    expect(seedLoopRes.kind).toBe('ack')

    const suppressedMsg = await waitFor(
      () => {
        const page = alice.mp.manager.getRoomNode(roomId)!.readLocalMessages({
          channelId: DEFAULT_GENERAL_CHANNEL_ID,
          limit: 50,
        })
        return page.messages.find(m => m.wakeSuppressed === true)
      },
      3_500,
      20,
      () => ({
        pingCount,
        pongCount,
        msgs: alice.mp.manager.getRoomNode(roomId)!.readLocalMessages({
          channelId: DEFAULT_GENERAL_CHANNEL_ID,
          limit: 50,
        }).messages.map(m => ({ seq: m.seq, hop: m.hop, body: m.bodyMd, sup: m.wakeSuppressed })),
      }),
    )
    expect(suppressedMsg.hop).toBe(7)
    expect(suppressedMsg.wakeSuppressed).toBe(true)

    // Wait briefly to assert zero further messages after hop 7 circuit breaker!
    await new Promise(r => setTimeout(r, 150))
    const allLoopMsgs = alice.mp.manager.getRoomNode(roomId)!.readLocalMessages({
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      limit: 50,
    }).messages
    expect(allLoopMsgs.filter(m => m.hop > 7)).toHaveLength(0)

    // 2. Daily token budget (`dailyTokenLimit: 40`) enforcement (`budget_paused`)
    const observedBudgetPaused: string[] = []
    alice.mp.subscribe(roomId, (frame) => {
      if (
        frame.kind === 'ephemeral'
        && frame.state.type === 'agent.activity'
        && frame.state.actorId === budgetBind.actorId
        && frame.state.phase === 'budget_paused'
      ) {
        observedBudgetPaused.push(frame.state.detail ?? 'paused')
      }
    })

    const b1MsgRes = await alice.mp.command(roomId, aliceHuman.actorId, {
      type: 'message.send',
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      bodyMd: 'First question for @budget-bot',
    })
    expect(b1MsgRes.kind).toBe('ack')
    await waitFor(() => budgetBotCalls === 1)
    const budgetAgent = alice.ctx.agents.get(brandString<SessionId>(budgetBind.sessionId))!
    await waitForIdle(alice.ctx, budgetAgent)
    expect(observedBudgetPaused.length).toBeGreaterThanOrEqual(1)

    // Second mention after exceeding daily budget -> MUST NOT call LLM (`budgetBotCalls` stays 1), acks wake, and broadcasts `budget_paused`!
    const prevPausedCount = observedBudgetPaused.length
    const b2MsgRes = await alice.mp.command(roomId, aliceHuman.actorId, {
      type: 'message.send',
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      bodyMd: 'Second question for @budget-bot over budget',
    })
    expect(b2MsgRes.kind).toBe('ack')
    await waitFor(() => observedBudgetPaused.length > prevPausedCount)
    expect(budgetBotCalls).toBe(1)

    // 3. Restart `autoConnect` recovery: preserve Alice's worker port so Bob's `rooms_registry.json` authority reconnects seamlessly!
    const alicePort = alice.mp.manager.workerPort
    const aliceRoot = alice.rootDir
    const bobRoot = bob.rootDir

    await bob.ctx.fiber.dispose()
    await alice.ctx.fiber.dispose()
    activeContexts.length = 0

    const alice2 = await createHostInstance({
      rootDir: aliceRoot,
      displayName: 'Alice',
      hostConfig: { listenPort: alicePort },
    })
    const bob2 = await createHostInstance({
      rootDir: bobRoot,
      displayName: 'Bob',
    })

    await waitFor(() => alice2.mp.rooms.current.find(r => r.roomId === roomId)?.connection === 'hosting')
    await waitFor(() => bob2.mp.rooms.current.find(r => r.roomId === roomId)?.connection === 'connected')

    // Historical messages & bindings survived full process restart on both nodes!
    expect(alice2.mp.bindings.current.some(b => b.handle === 'budget-bot')).toBe(true)
    expect(bob2.mp.bindings.current.some(b => b.handle === 'ping-b')).toBe(true)
    const bobHistory = bob2.mp.manager.getRoomNode(roomId)!.readLocalMessages({
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      limit: 50,
    })
    expect(bobHistory.messages.some(m => m.wakeSuppressed && m.hop === 7)).toBe(true)
  })

  it('re-attaches room tools and guards to already-loaded live agents after plugin hot-reload', async () => {
    let replyCount = 0
    const seenToolErrors: string[] = []

    const host = await createHostInstance({
      displayName: 'Alice',
      coalesceWindowMs: 25,
      responder: (req) => {
        const lastMsg = req.messages.at(-1)
        const serialized = JSON.stringify(lastMsg ?? {})
        if (serialized.includes('unknown tool') || serialized.includes('isError":true')) {
          seenToolErrors.push(serialized)
        }
        const isUserTrigger = lastMsg?.role === 'user'
        if (isUserTrigger) {
          replyCount += 1
          return toolCallChunks([
            {
              id: `call_hotreload_${replyCount}`,
              name: 'room_send_message',
              args: { message: `reply #${replyCount} after mention`, post_to_channel: true },
            },
          ])
        }
        return textChunks('done')
      },
    })

    const created = await host.mp.hostRoom({ name: 'HotReload Room', mode: 'direct' })
    const roomId = created.roomId
    const humanActor = host.mp.manager.getRoomNode(roomId)!.view.current.actors.find(a => a.kind === 'human')!

    const bound = await host.mp.bindAgent({
      roomId,
      handle: '小林' as Handle,
      displayName: '@小林',
      roleSummary: 'assistant',
      workspacePath: host.repoDir,
    })

    // 1. First mention creates the live agent session in `ctx.agents` and replies via `room_send_message`.
    const firstSend = await host.mp.command(roomId, humanActor.actorId, {
      type: 'message.send',
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      bodyMd: '@小林 第一条消息',
    })
    expect(firstSend.kind).toBe('ack')

    await waitFor(() =>
      host.mp.manager.getRoomNode(roomId)?.readLocalMessages({
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        limit: 20,
      }).messages.some(m => m.bodyMd.includes('reply #1 after mention')),
    )

    const liveAgentBeforeReload = host.ctx.agents.get(brandString<SessionId>(bound.sessionId))
    expect(liveAgentBeforeReload).toBeDefined()
    await waitForIdle(host.ctx, liveAgentBeforeReload!)

    // 2. Simulate plugin hot-reload / DSH Desktop keeping the bound session already loaded in `ctx.agents`:
    //    dispose old OpenPalsHostService, resume the session on root `ctx` (outside the plugin fork,
    //    just like DSH's session-controller), then load the new OpenPalsHostService while the agent is live.
    await host.hostFork.dispose()
    const resumedOnRoot = await host.ctx.agents.resume({
      resumeSessionId: brandString<SessionId>(bound.sessionId),
      agentOptions: { provider: 'mock', model: 'mock-1' },
    })
    const liveAgentAcrossReload = resumedOnRoot.agent
    expect(host.ctx.agents.get(brandString<SessionId>(bound.sessionId)) === liveAgentAcrossReload).toBe(true)

    await host.ctx.plugin(OpenPalsHostService, {
      dataDir: host.mpDataDir,
      displayName: 'Alice',
      listenHost: '127.0.0.1',
      listenPort: 0,
      tunnel: 'none',
      coalesceWindowMs: 25,
    })

    const mp2 = host.ctx.openpals
    await waitFor(() => mp2.rooms.current.find(r => r.roomId === roomId)?.connection === 'hosting')

    // 3. Mention the already-loaded live agent after hot-reload; `agent/created` will NOT fire again,
    //    yet `room_send_message` and activity hooks MUST be re-attached so the agent replies!
    const secondSend = await mp2.command(roomId, humanActor.actorId, {
      type: 'message.send',
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      bodyMd: '@小林 你干啥呢',
    })
    expect(secondSend.kind).toBe('ack')

    const secondReply = await waitFor(() =>
      mp2.manager.getRoomNode(roomId)?.readLocalMessages({
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        limit: 20,
      }).messages.find(m => m.bodyMd.includes('reply #2 after mention')),
    )
    expect(secondReply.senderActorId).toBe(bound.actorId)
    expect(host.ctx.agents.get(brandString<SessionId>(bound.sessionId)) === liveAgentAcrossReload).toBe(true)
    expect(seenToolErrors).toEqual([])
  })
})
