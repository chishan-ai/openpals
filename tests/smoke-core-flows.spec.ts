import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import TeamService from '@deepseek-ai/dsh-agent-team'
import * as ToolAgentTeam from '@deepseek-ai/dsh-tool-agent-team'
import { brandString } from '@deepseek-ai/dsh-brand'
import CommandRuntime from '@deepseek-ai/dsh-commands'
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
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as ToolSubagentControl from '@deepseek-ai/dsh-tool-subagent-control'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import { WorkingDirectoryService } from '@deepseek-ai/dsh-working-directory'
import { DEFAULT_GENERAL_CHANNEL_ID, type Handle } from 'openpals-protocol'
import OpenPalsHostService, { type Config as HostConfig } from '../packages/host/lib/index.js'

type StepResponder = (req: GenerateOptions, callIndex: number) => StreamChunk[] | Promise<StreamChunk[]>

class ScriptedModelAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private responder: StepResponder) {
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

function textChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 8, totalTokens: 18 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function toolCallChunks(
  calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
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
  out.push({ type: 'usage', usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 } })
  out.push({ type: 'finish', reason: { kind: 'tool-calls' } })
  return out
}

async function waitFor<T>(
  read: () => T | undefined | false,
  timeoutMs = 8_000,
  stepMs = 20,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = read()
    if (val !== undefined && val !== false) return val
    await new Promise(r => setTimeout(r, stepMs))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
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

async function createSmokeHost(opts: {
  rootDir?: string
  displayName: string
  responder: StepResponder
  hostConfig?: Partial<HostConfig>
}) {
  const rootDir = opts.rootDir ?? mkdtempSync(join(tmpdir(), `openpals-smoke-${opts.displayName.toLowerCase()}-`))
  if (!opts.rootDir) tempDirs.push(rootDir)
  const sessionsDir = join(rootDir, 'sessions')
  const workspacesFile = join(rootDir, 'workspaces.json')
  const mpDataDir = join(rootDir, 'openpals')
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
    list: () => readWsRecords(),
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

  const adapter = new ScriptedModelAdapter(opts.responder)
  ctx.llm.registerAdapter(['mock'], adapter)

  const hostFork = await ctx.plugin(OpenPalsHostService, {
    dataDir: mpDataDir,
    displayName: opts.displayName,
    listenHost: '127.0.0.1',
    listenPort: 0,
    tunnel: 'none',
    coalesceWindowMs: 25,
    ...opts.hostConfig,
  })

  return {
    ctx,
    hostFork,
    mp: ctx.openpals,
    adapter,
    rootDir,
    mpDataDir,
    repoDir,
  }
}

describe('Core Smoke Flows — Agent Mention, Lifecycle & Reply Guarantees', () => {
  it('1. cold-start @mention wakes agent, reports activity phases, and auto-threads reply', async () => {
    let callSeq = 0
    const toolErrors: string[] = []
    const host = await createSmokeHost({
      displayName: 'Captain',
      responder: (req) => {
        const last = req.messages.at(-1)
        const raw = JSON.stringify(last ?? {})
        if (raw.includes('unknown tool') || raw.includes('"isError":true')) toolErrors.push(raw)
        if (last?.role === 'user') {
          callSeq += 1
          return toolCallChunks([
            {
              id: `smoke_cold_${callSeq}`,
              name: 'room_send_message',
              args: { message: `hello from @小林 (#${callSeq})` },
            },
          ])
        }
        return textChunks('ok')
      },
    })

    const room = await host.mp.hostRoom({ name: 'Smoke Cold', mode: 'direct' })
    const roomId = room.roomId
    const captain = host.mp.manager.getRoomNode(roomId)!.view.current.actors.find(a => a.kind === 'human')!
    const agentBinding = await host.mp.bindAgent({
      roomId,
      handle: '小林' as Handle,
      displayName: '@小林',
      roleSummary: 'smoke assistant',
      workspacePath: host.repoDir,
    })

    const seenPhases: string[] = []
    host.mp.subscribe(roomId, (frame) => {
      if (
        frame.kind === 'ephemeral'
        && frame.state.type === 'agent.activity'
        && frame.state.actorId === agentBinding.actorId
      ) {
        seenPhases.push(frame.state.phase)
      }
    })

    const sent = await host.mp.command(roomId, captain.actorId, {
      type: 'message.send',
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      bodyMd: '@小林 帮我看下进度',
    })
    expect(sent.kind).toBe('ack')

    // Auto-threaded reply lands inside a newly created thread on the triggering message
    const thread = await waitFor(() =>
      host.mp.manager.getRoomNode(roomId)!.view.current.threads.find(
        t => t.rootMessageId === (sent.kind === 'ack' ? (sent.data as { messageId: string }).messageId : ''),
      ),
    )
    const reply = await waitFor(() =>
      host.mp.manager.getRoomNode(roomId)!.readLocalMessages({
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        threadId: thread.threadId,
        limit: 10,
      }).messages.find(m => m.bodyMd.includes('hello from @小林 (#1)')),
    )
    expect(reply.senderActorId).toBe(agentBinding.actorId)

    const liveAgent = host.ctx.agents.get(brandString<SessionId>(agentBinding.sessionId))!
    await waitForIdle(host.ctx, liveAgent)
    expect(seenPhases).toContain('thinking')
    expect(seenPhases.at(-1)).toBe('idle')
    expect(toolErrors).toEqual([])

    // Implicit single-agent thread follow-up without @mention still wakes @小林
    const followUp = await host.mp.command(roomId, captain.actorId, {
      type: 'message.send',
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      threadId: thread.threadId,
      bodyMd: '再确认一下细节',
    })
    expect(followUp.kind).toBe('ack')
    const reply2 = await waitFor(() =>
      host.mp.manager.getRoomNode(roomId)!.readLocalMessages({
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        threadId: thread.threadId,
        limit: 10,
      }).messages.find(m => m.bodyMd.includes('hello from @小林 (#2)')),
    )
    expect(reply2.senderActorId).toBe(agentBinding.actorId)
    expect(toolErrors).toEqual([])
  })

  it('2. remote member @mentions captain-owned agent across nodes and receives reply', async () => {
    let callSeq = 0
    const captainHost = await createSmokeHost({
      displayName: 'Captain',
      responder: (req) => {
        const last = req.messages.at(-1)
        if (last?.role === 'user') {
          callSeq += 1
          return toolCallChunks([
            {
              id: `smoke_remote_${callSeq}`,
              name: 'room_send_message',
              args: { message: '收到远端消息，马上处理', post_to_channel: true },
            },
          ])
        }
        return textChunks('done')
      },
    })
    const memberHost = await createSmokeHost({
      displayName: 'Chishan',
      responder: () => textChunks('unused'),
    })

    const created = await captainHost.mp.hostRoom({ name: 'Smoke CrossNode', mode: 'direct' })
    const roomId = created.roomId
    const agentBinding = await captainHost.mp.bindAgent({
      roomId,
      handle: '小林' as Handle,
      displayName: '@小林',
      roleSummary: 'helper',
      workspacePath: captainHost.repoDir,
    })

    const joined = await memberHost.mp.joinRoom({ inviteUri: created.invite })
    expect(joined.roomId).toBe(roomId)
    await waitFor(() => memberHost.mp.rooms.current.find(r => r.roomId === roomId)?.connection === 'connected')

    const chishanActor = await waitFor(() =>
      memberHost.mp.manager.getRoomNode(roomId)?.view.current.actors.find(
        a => a.kind === 'human' && a.nodeId === memberHost.mp.manager.getRoomNode(roomId)?.localNodeId,
      ),
    )

    const sendRes = await memberHost.mp.command(roomId, chishanActor.actorId, {
      type: 'message.send',
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      bodyMd: '@小林 你干啥呢',
    })
    expect(sendRes.kind).toBe('ack')

    // Reply from captain's @小林 syncs back to remote member Chishan
    const syncedReply = await waitFor(() =>
      memberHost.mp.manager.getRoomNode(roomId)?.readLocalMessages({
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        limit: 20,
      }).messages.find(m => m.bodyMd.includes('收到远端消息，马上处理')),
    )
    expect(syncedReply.senderActorId).toBe(agentBinding.actorId)
  })

  it('3. survives plugin hot-reload and pre-loaded DSH session without losing room_* tools', async () => {
    let callSeq = 0
    const toolErrors: string[] = []
    const host = await createSmokeHost({
      displayName: 'Captain',
      responder: (req) => {
        const last = req.messages.at(-1)
        const raw = JSON.stringify(last ?? {})
        if (raw.includes('unknown tool') || raw.includes('"isError":true')) toolErrors.push(raw)
        if (last?.role === 'user') {
          callSeq += 1
          return toolCallChunks([
            {
              id: `smoke_reload_${callSeq}`,
              name: 'room_send_message',
              args: { message: `alive after reload #${callSeq}`, post_to_channel: true },
            },
          ])
        }
        return textChunks('ok')
      },
    })

    const created = await host.mp.hostRoom({ name: 'Smoke HotReload', mode: 'direct' })
    const roomId = created.roomId
    const captain = host.mp.manager.getRoomNode(roomId)!.view.current.actors.find(a => a.kind === 'human')!
    const agentBinding = await host.mp.bindAgent({
      roomId,
      handle: '小林' as Handle,
      displayName: '@小林',
      roleSummary: 'helper',
      workspacePath: host.repoDir,
    })

    // Create persisted session on first mention
    await host.mp.command(roomId, captain.actorId, {
      type: 'message.send',
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      bodyMd: '@小林 启动测试',
    })
    await waitFor(() =>
      host.mp.manager.getRoomNode(roomId)!.readLocalMessages({
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        limit: 20,
      }).messages.some(m => m.bodyMd.includes('alive after reload #1')),
    )
    await waitForIdle(host.ctx, host.ctx.agents.get(brandString<SessionId>(agentBinding.sessionId))!)

    // Unload plugin, keep session already loaded on root ctx.agents (simulating DSH Desktop)
    await host.hostFork.dispose()
    const preloaded = await host.ctx.agents.resume({
      resumeSessionId: brandString<SessionId>(agentBinding.sessionId),
      agentOptions: { provider: 'mock', model: 'mock-1' },
    })
    expect(host.ctx.agents.get(brandString<SessionId>(agentBinding.sessionId)) === preloaded.agent).toBe(true)

    // Reload plugin while agent is already live in ctx.agents
    await host.ctx.plugin(OpenPalsHostService, {
      dataDir: host.mpDataDir,
      displayName: 'Captain',
      listenHost: '127.0.0.1',
      listenPort: 0,
      tunnel: 'none',
      coalesceWindowMs: 25,
    })
    const mp2 = host.ctx.openpals
    await waitFor(() => mp2.rooms.current.find(r => r.roomId === roomId)?.connection === 'hosting')

    // @mention must still wake the live agent with room_send_message attached
    await mp2.command(roomId, captain.actorId, {
      type: 'message.send',
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      bodyMd: '@小林 热更新后还在吗',
    })
    const reply2 = await waitFor(() =>
      mp2.manager.getRoomNode(roomId)!.readLocalMessages({
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        limit: 20,
      }).messages.find(m => m.bodyMd.includes('alive after reload #2')),
    )
    expect(reply2.senderActorId).toBe(agentBinding.actorId)
    expect(host.ctx.agents.get(brandString<SessionId>(agentBinding.sessionId)) === preloaded.agent).toBe(true)
    expect(toolErrors).toEqual([])
  })
})
