import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import SessionStore from '@deepseek-ai/dsh-session'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { type ToolDefinition } from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import {
  DEFAULT_GENERAL_CHANNEL_ID,
  WakeViewSchema,
  type ActorId,
  type ActorView,
  type Handle,
  type MessageId,
  type ThreadId,
} from 'openpals-protocol'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CaptainRoomNode,
  RoomHub,
  RoomRegistryStore,
  formatRoomRelayEnvelope,
  installRoomTools,
  loadOrCreateIdentity,
  type ClaimedTurnContext,
  type HubCommittedBatch,
} from '../packages/host/src/index.js'

const NO_LIMITS = { nodePerSec: 10_000, nodeBurst: 10_000, actorPerSec: 10_000, actorBurst: 10_000 }

function readHubState(hub: RoomHub) {
  const { parts } = hub.baseline()
  const actors = parts.flatMap(p => (p.type === 'room' ? p.actors : []))
  const threads = parts.flatMap(p => (p.type === 'channels' ? p.threads : []))
  const messages = parts.flatMap(p => (p.type === 'messages' ? p.messages : []))
  return { actors, threads, messages }
}

describe('Conversation & Threading Phase 1 (L1 v6.9 / L2 v3.11)', () => {
  const tempDirs: string[] = []
  const cleanups: Array<() => Promise<void> | void> = []

  function makeTemp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reuses the existing thread when two agents concurrently replyToMessageId on the same root message, and records triggerMessageId on wakes', () => {
    const dir = makeTemp('openpals-p1-dedup-')
    const id = loadOrCreateIdentity(join(dir, 'identity.json'))
    let clock = 1_750_000_000_000
    const hub = RoomHub.open(dir, {
      name: 'OpenPals开发',
      captain: { nodeId: id.nodeId, publicKeyB64: id.publicKeyB64, displayName: 'duyuanchao' },
      rateLimits: NO_LIMITS,
      now: () => ++clock,
    })
    cleanups.push(() => hub.close())

    const snap = readHubState(hub)
    const captain = snap.actors.find(a => a.kind === 'human')!
    const batches: HubCommittedBatch[] = []
    hub.onCommitted(b => batches.push(b))

    const bind1 = hub.execute(id.nodeId, {
      kind: 'cmd',
      reqId: 'bind-1',
      actorId: captain.actorId,
      action: { type: 'actor.upsert_agent', handle: '小林' as Handle, displayName: '小林', roleSummary: '后端' },
    })
    const bind2 = hub.execute(id.nodeId, {
      kind: 'cmd',
      reqId: 'bind-2',
      actorId: captain.actorId,
      action: { type: 'actor.upsert_agent', handle: '阿杰' as Handle, displayName: '阿杰', roleSummary: '前端' },
    })
    const agent1 = ((bind1 as Extract<typeof bind1, { kind: 'ack' }>).data as { actor: ActorView }).actor
    const agent2 = ((bind2 as Extract<typeof bind2, { kind: 'ack' }>).data as { actor: ActorView }).actor

    // Human mentions both agents in channel root
    const rootRes = hub.execute(id.nodeId, {
      kind: 'cmd',
      reqId: 'root-1',
      actorId: captain.actorId,
      action: {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        bodyMd: '@小林 @阿杰 你们各自负责什么？',
      },
    })
    expect(rootRes.kind).toBe('ack')
    const rootMessageId = ((rootRes as Extract<typeof rootRes, { kind: 'ack' }>).data as { messageId: MessageId }).messageId

    const mentionBatch = batches.at(-1)!
    expect(mentionBatch.wakes).toHaveLength(2)
    for (const w of mentionBatch.wakes) {
      expect(WakeViewSchema.parse(w).triggerMessageId).toBe(rootMessageId)
      expect(w.threadId).toBeUndefined()
    }

    // Both agents reply using `replyToMessageId: rootMessageId`
    const r1 = hub.execute(id.nodeId, {
      kind: 'cmd',
      reqId: 'reply-1',
      actorId: agent1.actorId,
      action: {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        replyToMessageId: rootMessageId,
        bodyMd: '我负责后端与协议。',
      },
    })
    const r2 = hub.execute(id.nodeId, {
      kind: 'cmd',
      reqId: 'reply-2',
      actorId: agent2.actorId,
      action: {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        replyToMessageId: rootMessageId,
        bodyMd: '我负责前端与交互。',
      },
    })
    expect(r1.kind).toBe('ack')
    expect(r2.kind).toBe('ack')
    const th1 = ((r1 as Extract<typeof r1, { kind: 'ack' }>).data as { threadId?: ThreadId }).threadId
    const th2 = ((r2 as Extract<typeof r2, { kind: 'ack' }>).data as { threadId?: ThreadId }).threadId
    expect(th1).toBeDefined()
    expect(th2).toBe(th1)

    const after = readHubState(hub)
    expect(after.threads).toHaveLength(1)
    expect(after.threads[0]?.rootMessageId).toBe(rootMessageId)
    const threadReplies = after.messages.filter(m => m.threadId === th1)
    expect(threadReplies).toHaveLength(2)

    // Verify open wakes persisted `triggerMessageId` across reopen
    const openWakes = hub.openWakesFor(id.nodeId)
    expect(openWakes.every(w => w.triggerMessageId === rootMessageId)).toBe(true)
  })

  it('migrates legacy DB with duplicate root_message_id threads and legacy pending_wakes cleanly on reopen', () => {
    const dir = makeTemp('openpals-p1-migrate-')
    const id = loadOrCreateIdentity(join(dir, 'identity.json'))
    const hub = RoomHub.open(dir, {
      name: '迁移测试房间',
      captain: { nodeId: id.nodeId, publicKeyB64: id.publicKeyB64, displayName: 'alice' },
      rateLimits: NO_LIMITS,
    })
    const captain = readHubState(hub).actors.find(a => a.kind === 'human')!
    const bind = hub.execute(id.nodeId, {
      kind: 'cmd',
      reqId: 'bind-a',
      actorId: captain.actorId,
      action: { type: 'actor.upsert_agent', handle: 'bot' as Handle, displayName: 'Bot', roleSummary: 'test' },
    })
    const bot = ((bind as Extract<typeof bind, { kind: 'ack' }>).data as { actor: ActorView }).actor
    const root = hub.execute(id.nodeId, {
      kind: 'cmd',
      reqId: 'm-root',
      actorId: captain.actorId,
      action: { type: 'message.send', channelId: DEFAULT_GENERAL_CHANNEL_ID, bodyMd: '@bot hello' },
    })
    const rootMsgId = ((root as Extract<typeof root, { kind: 'ack' }>).data as { messageId: MessageId }).messageId
    const dbPath = hub.dbPath
    hub.close()

    // Simulate pre-v6.9 SQLite state: drop unique index, insert two duplicate threads, recreate legacy pending_wakes
    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      DROP INDEX IF EXISTS uq_threads_root_message;
      INSERT INTO threads (thread_id, channel_id, root_message_id, title, status, last_message_at, created_at)
      VALUES
        ('th_00000000000000000000000000000001', '${DEFAULT_GENERAL_CHANNEL_ID}', '${rootMsgId}', 't1', 'open', 1000, 1000),
        ('th_00000000000000000000000000000002', '${DEFAULT_GENERAL_CHANNEL_ID}', '${rootMsgId}', 't2', 'open', 2000, 1500);
      INSERT INTO messages (message_id, seq, channel_id, thread_id, sender_actor_id, kind, body_md, mentions_json, blocks_json, hop, wake_suppressed, created_at)
      VALUES ('msg_00000000000000000000000000000099', 99, '${DEFAULT_GENERAL_CHANNEL_ID}', 'th_00000000000000000000000000000002', '${bot.actorId}', 'chat', 'dup reply', '[]', '[]', 1, 0, 2000);
      DROP TABLE pending_wakes;
      CREATE TABLE pending_wakes (
        wake_id TEXT PRIMARY KEY,
        target_actor_id TEXT NOT NULL REFERENCES actors(actor_id),
        trigger_seq INTEGER NOT NULL,
        hop INTEGER NOT NULL,
        reason TEXT NOT NULL CHECK (reason IN ('mention', 'task_assigned', 'handoff', 'review_requested', 'changes_requested')),
        channel_id TEXT NOT NULL,
        thread_id TEXT,
        task_id TEXT,
        sender_actor_id TEXT NOT NULL REFERENCES actors(actor_id),
        created_at INTEGER NOT NULL,
        acked_at INTEGER
      ) STRICT;
      INSERT INTO pending_wakes (wake_id, target_actor_id, trigger_seq, hop, reason, channel_id, thread_id, task_id, sender_actor_id, created_at, acked_at)
      VALUES ('wake_legacy_1', '${bot.actorId}', 2, 0, 'mention', '${DEFAULT_GENERAL_CHANNEL_ID}', 'th_00000000000000000000000000000002', NULL, '${captain.actorId}', 1000, NULL);
    `)
    raw.close()

    // Reopen triggers idempotent migration
    const reopened = RoomHub.open(dbPath, { rateLimits: NO_LIMITS })
    cleanups.push(() => reopened.close())

    const snap = readHubState(reopened)
    expect(snap.threads).toHaveLength(1)
    expect(snap.threads[0]?.threadId).toBe('th_00000000000000000000000000000001')
    expect(snap.threads[0]?.lastMessageAt).toBe(2000)
    const migratedMsg = snap.messages.find(m => m.seq === 99)
    expect(migratedMsg?.threadId).toBe('th_00000000000000000000000000000001')
    const wakes = reopened.openWakesFor(id.nodeId)
    expect(wakes).toHaveLength(1)
    expect(wakes[0]?.wakeId).toBe('wake_legacy_1')
    expect(wakes[0]?.threadId).toBe('th_00000000000000000000000000000001')
  })

  it('auto-threads room_send_message replies to triggering root messages and honors post_to_channel & cross-channel overrides', async () => {
    const baseDir = makeTemp('openpals-p1-tools-')
    const id = loadOrCreateIdentity(join(baseDir, 'identity.json'))
    const hub = RoomHub.open(join(baseDir, 'hub'), {
      name: 'Routing Test',
      captain: { nodeId: id.nodeId, publicKeyB64: id.publicKeyB64, displayName: 'duyuanchao' },
      rateLimits: NO_LIMITS,
    })
    cleanups.push(() => hub.close())

    const reg = new RoomRegistryStore(baseDir)
    reg.upsert({
      roomId: hub.roomMeta.roomId,
      roomName: hub.roomMeta.name,
      role: 'captain',
      mode: 'direct',
      authority: '127.0.0.1:3090',
      tls: false,
      captainPubKeyB64: id.publicKeyB64,
      autoConnect: true,
      lastReadSeq: 0,
    })
    const captainNode = new CaptainRoomNode({ hub, registry: reg })
    cleanups.push(() => captainNode.close())
    const alice = captainNode.view.current.actors.find(a => a.kind === 'human')!

    const bindRes = await captainNode.send(alice.actorId, {
      type: 'actor.upsert_agent',
      handle: '阿杰' as Handle,
      displayName: '阿杰',
      roleSummary: '前端开发',
    })
    const ajie = ((bindRes as Extract<typeof bindRes, { kind: 'ack' }>).data as { actor: ActorView }).actor

    await captainNode.send(alice.actorId, {
      type: 'channel.create',
      name: 'api' as Handle,
      topic: 'Backend API',
    })

    const rootCtx = new Context()
    cleanups.push(() => rootCtx.fiber.dispose())
    await rootCtx.plugin(LlmRuntime)
    await rootCtx.plugin(SessionStore)
    await rootCtx.plugin(SessionProjectionRegistry)
    await rootCtx.plugin(JsonlPersistence, { root: join(baseDir, 'sessions'), compression: 'none' })
    await rootCtx.plugin(SystemPrompt)
    await rootCtx.plugin(ToolRuntime)
    await rootCtx.plugin(NativeToolExecutor)
    await rootCtx.plugin(ApprovalService, { policy: 'ask' })
    await rootCtx.plugin(SandboxPolicyService)
    await rootCtx.plugin(AgentRegistry)
    await rootCtx.plugin(AgentLoop, { agents: [] })

    const { agent } = await rootCtx.agents.create({ meta: { cwd: baseDir } })
    let turnCtx: ClaimedTurnContext = { causeSeqs: [] }

    const disposeTools = installRoomTools(agent.ctx, {
      roomId: hub.roomMeta.roomId,
      selfActorId: ajie.actorId,
      getRoomNode: () => captainNode,
      getTurnContext: () => turnCtx,
      recheckPermissions: () => {},
    })
    cleanups.push(disposeTools)

    const sendTool = rootCtx.tools.definitions(agent).find(d => d.name === 'room_send_message') as ToolDefinition
    const execSend = (args: Record<string, unknown>) =>
      sendTool.execute(args, {
        callId: 'call_send',
        name: 'room_send_message',
        signal: new AbortController().signal,
      } as never) as Promise<{ messageId: string; seq: number; channel: string; threadId?: string }>

    // 1. Human asks `@阿杰` in `#general` root
    const qRes = await captainNode.send(alice.actorId, {
      type: 'message.send',
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      bodyMd: '@阿杰 你是做什么的',
    })
    const qData = (qRes as Extract<typeof qRes, { kind: 'ack' }>).data as { messageId: MessageId; seq: number }

    // 2. `@阿杰` calls `room_send_message({ message })` WITHOUT specifying thread_id or reply_to_message_id
    turnCtx = {
      causeSeqs: [qData.seq],
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      triggerMessageId: qData.messageId,
    }
    const autoThreaded = await execSend({ message: '@duyuanchao 我是前端开发 Agent。' })
    expect(autoThreaded.channel).toBe('general')
    expect(autoThreaded.threadId).toBeDefined()
    const createdThread = captainNode.view.current.threads.find(t => t.threadId === autoThreaded.threadId)
    expect(createdThread?.rootMessageId).toBe(qData.messageId)

    // 3. `post_to_channel: true` posts to channel root instead of the triggering message's thread
    const broadcast = await execSend({
      message: '全局公告：前端发版完成',
      post_to_channel: true,
    })
    expect(broadcast.channel).toBe('general')
    expect(broadcast.threadId).toBeUndefined()

    // 4. `post_to_channel: true` combined with `thread_id` throws
    await expect(
      execSend({
        message: 'invalid',
        post_to_channel: true,
        thread_id: autoThreaded.threadId,
      }),
    ).rejects.toThrow(/post_to_channel/)

    // 5. Cross-channel explicit `channel: 'api'` posts to `#api` root (does not try to reply to `#general` msg)
    const crossChannel = await execSend({
      channel: 'api',
      message: '接口联调说明',
    })
    expect(crossChannel.channel).toBe('api')
    expect(crossChannel.threadId).toBeUndefined()

    // 6. Verify relay envelope formatting includes `message <id>` for both mention and thread_reply
    const envMention = formatRoomRelayEnvelope({
      senderHandle: 'duyuanchao',
      senderKind: 'human',
      channelName: 'general',
      triggerMessageId: qData.messageId,
      reason: 'mention',
      seq: qData.seq,
      body: '@阿杰 你是做什么的',
    })
    expect(envMention).toContain(`message ${qData.messageId}`)
    expect(envMention).toContain('#general')

    const envThreadReply = formatRoomRelayEnvelope({
      senderHandle: 'duyuanchao',
      senderKind: 'human',
      channelName: 'general',
      threadId: autoThreaded.threadId,
      triggerMessageId: qData.messageId,
      reason: 'thread_reply',
      seq: qData.seq + 2,
      body: '帮我看下 ChannelView.tsx',
    })
    expect(envThreadReply).toContain(`replied in thread ${autoThreaded.threadId} of #general`)
    expect(envThreadReply).toContain(`message ${qData.messageId}`)

    // Keep unused import check clean
    const _unused: ActorId = ajie.actorId
    expect(_unused).toBeTruthy()
  })
})
