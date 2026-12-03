import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_GENERAL_CHANNEL_ID,
  type ActorId,
  type ActorView,
  type Handle,
  type MessageId,
  type MessageView,
  type NodeId,
  type ThreadId,
} from 'openpals-protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { RoomHub, loadOrCreateIdentity, type HubCommittedBatch } from '../packages/host/src/index.js'
import { analyzeThreadWakeState, stripMarkdownForPreview } from '../packages/client-ui/src/client/thread-utils.js'
import { tokenizeInline } from '../packages/client-ui/src/client/components/MessageContent.js'

const NO_LIMITS = { nodePerSec: 10_000, nodeBurst: 10_000, actorPerSec: 10_000, actorBurst: 10_000 }

function readHubActors(hub: RoomHub) {
  return hub.baseline().parts.flatMap(p => (p.type === 'room' ? p.actors : []))
}

describe('Conversation & Threading Phase 2 & 3 (Implicit Wake, UI Utils & Markdown)', () => {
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

  it('triggers implicit thread_reply wake ONLY for human replies in single-agent threads without explicit @mentions or mute', () => {
    const dir = makeTemp('openpals-p2-implicit-')
    const capId = loadOrCreateIdentity(join(dir, 'cap.json'))
    const peerId = loadOrCreateIdentity(join(dir, 'peer.json'))
    let clock = 1_750_000_000_000
    const hub = RoomHub.open(dir, {
      name: 'Phase 2 Implicit Wake',
      captain: { nodeId: capId.nodeId, publicKeyB64: capId.publicKeyB64, displayName: 'duyuanchao', handle: 'duyuanchao' as Handle },
      rateLimits: NO_LIMITS,
      now: () => ++clock,
    })
    cleanups.push(() => hub.close())

    // Pair a second human member `@chishan`
    const ticket = hub.createTicket({ maxUses: 2, ttlMs: 3600_000 })
    const peerAuth = hub.authenticate({
      mode: 'join',
      ticketId: ticket.ticketId,
      nodeId: peerId.nodeId,
      publicKeyB64: peerId.publicKeyB64,
      displayName: 'chishan',
    })
    expect(peerAuth.kind).toBe('accepted')
    if (peerAuth.kind !== 'accepted') return
    expect(peerAuth.actor.handle).toBe('chishan')

    const captain = readHubActors(hub).find(a => a.handle === 'duyuanchao')!
    const bind1 = hub.execute(capId.nodeId, {
      kind: 'cmd',
      reqId: 'b1',
      actorId: captain.actorId,
      action: { type: 'actor.upsert_agent', handle: '阿杰' as Handle, displayName: '阿杰', roleSummary: '前端' },
    })
    const bind2 = hub.execute(capId.nodeId, {
      kind: 'cmd',
      reqId: 'b2',
      actorId: captain.actorId,
      action: { type: 'actor.upsert_agent', handle: '小林' as Handle, displayName: '小林', roleSummary: '后端' },
    })
    const ajie = ((bind1 as Extract<typeof bind1, { kind: 'ack' }>).data as { actor: ActorView }).actor
    const xiaolin = ((bind2 as Extract<typeof bind2, { kind: 'ack' }>).data as { actor: ActorView }).actor

    const batches: HubCommittedBatch[] = []
    hub.onCommitted(b => batches.push(b))

    // 1. Human starts a root question mentioning `@阿杰` -> `@阿杰` replies in auto-created thread
    const root1 = hub.execute(capId.nodeId, {
      kind: 'cmd',
      reqId: 'r1',
      actorId: captain.actorId,
      action: { type: 'message.send', channelId: DEFAULT_GENERAL_CHANNEL_ID, bodyMd: '@阿杰 你是做什么的' },
    })
    const root1Id = ((root1 as Extract<typeof root1, { kind: 'ack' }>).data as { messageId: MessageId }).messageId

    const rep1 = hub.execute(capId.nodeId, {
      kind: 'cmd',
      reqId: 'rep1',
      actorId: ajie.actorId,
      action: {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        replyToMessageId: root1Id,
        bodyMd: '我是前端开发 Agent。',
      },
    })
    const thread1Id = ((rep1 as Extract<typeof rep1, { kind: 'ack' }>).data as { threadId: ThreadId }).threadId

    // 2. Human follows up in thread1 WITHOUT `@阿杰` -> SHOULD emit `thread_reply` wake to `@阿杰`!
    const follow1 = hub.execute(capId.nodeId, {
      kind: 'cmd',
      reqId: 'f1',
      actorId: captain.actorId,
      action: {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        threadId: thread1Id,
        bodyMd: '帮我看下 ChannelView.tsx',
      },
    })
    expect(follow1.kind).toBe('ack')
    const follow1Batch = batches.at(-1)!
    expect(follow1Batch.wakes).toHaveLength(1)
    expect(follow1Batch.wakes[0]?.reason).toBe('thread_reply')
    expect(follow1Batch.wakes[0]?.targetActorId).toBe(ajie.actorId)
    expect(follow1Batch.wakes[0]?.threadId).toBe(thread1Id)

    // 3. Human follows up with `suppressImplicitWake: true` -> NO wake!
    hub.execute(capId.nodeId, {
      kind: 'cmd',
      reqId: 'f2',
      actorId: captain.actorId,
      action: {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        threadId: thread1Id,
        bodyMd: '先记一条备忘，不用回复',
        suppressImplicitWake: true,
      },
    })
    expect(batches.at(-1)!.wakes).toHaveLength(0)

    // 4. Human mentions another human `@chishan` in single-agent thread -> NO implicit wake to `@阿杰`!
    hub.execute(capId.nodeId, {
      kind: 'cmd',
      reqId: 'f3',
      actorId: captain.actorId,
      action: {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        threadId: thread1Id,
        bodyMd: '@chishan 你看下这个方案',
      },
    })
    expect(batches.at(-1)!.wakes).toHaveLength(0)

    // 5. Agent posts in single-agent thread without `@` -> NEVER triggers implicit wake!
    hub.execute(capId.nodeId, {
      kind: 'cmd',
      reqId: 'f4',
      actorId: ajie.actorId,
      action: {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        threadId: thread1Id,
        bodyMd: '补充一条进度更新',
      },
    })
    expect(batches.at(-1)!.wakes).toHaveLength(0)

    // 6. Second agent `@小林` joins the thread -> now 2 agents participate -> human reply without `@` triggers NO implicit wake!
    hub.execute(capId.nodeId, {
      kind: 'cmd',
      reqId: 'f5',
      actorId: xiaolin.actorId,
      action: {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        threadId: thread1Id,
        bodyMd: '后端协议已就绪',
      },
    })
    hub.execute(capId.nodeId, {
      kind: 'cmd',
      reqId: 'f6',
      actorId: captain.actorId,
      action: {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        threadId: thread1Id,
        bodyMd: '好的辛苦两位',
      },
    })
    expect(batches.at(-1)!.wakes).toHaveLength(0)
  })

  it('computes accurate UI thread wake hints, strips preview Markdown, and safely tokenizes inline Markdown', () => {
    const mkActor = (id: string, handle: string, kind: ActorView['kind'], enabled = true): ActorView => ({
      actorId: id as ActorId,
      nodeId: 'node_1' as NodeId,
      kind,
      handle: handle as Handle,
      displayName: handle,
      roleSummary: '',
      capabilities: [],
      enabled,
      residentTokensToday: 0,
      budgetDayUtc: '2026-12-03',
      createdAt: 1,
    })
    const human = mkActor('act_h', 'duyuanchao', 'human')
    const ajie = mkActor('act_a1', '阿杰', 'member_agent')
    const xiaolin = mkActor('act_a2', '小林', 'member_agent')
    const disabledBot = mkActor('act_a3', 'oldbot', 'member_agent', false)

    const mkMsg = (seq: number, senderActorId: ActorId, mentions: Handle[] = []): MessageView => ({
      messageId: `msg_0000000000000000000000000000000${seq}` as MessageId,
      seq,
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      senderActorId,
      kind: 'chat',
      bodyMd: 'hi',
      mentions,
      blocks: [],
      hop: 0,
      wakeSuppressed: false,
      createdAt: 1,
    })

    const actors = [human, ajie, xiaolin, disabledBot]
    const rootSingle = mkMsg(1, human.actorId, ['阿杰' as Handle])

    // Single agent, empty draft -> single_auto_wake
    expect(analyzeThreadWakeState({ rootMsg: rootSingle, replyMsgs: [], actors, draft: '继续看下' }).mode).toBe('single_auto_wake')
    // Single agent, explicit @ in draft -> explicit_in_draft
    expect(analyzeThreadWakeState({ rootMsg: rootSingle, replyMsgs: [], actors, draft: '@duyuanchao 看下' }).mode).toBe('explicit_in_draft')
    // Multi agent -> multi_agent
    const multiReply = mkMsg(2, xiaolin.actorId)
    const multiHint = analyzeThreadWakeState({ rootMsg: rootSingle, replyMsgs: [multiReply], actors, draft: '' })
    expect(multiHint.mode).toBe('multi_agent')
    expect(multiHint.participantAgents.map(a => a.handle)).toEqual(['阿杰', '小林'])
    // Disabled agent ignored -> none
    const disabledRoot = mkMsg(3, human.actorId, ['oldbot' as Handle])
    expect(analyzeThreadWakeState({ rootMsg: disabledRoot, replyMsgs: [], actors, draft: '' }).mode).toBe('none')

    // Preview stripping
    expect(stripMarkdownForPreview('你好，我是 **阿杰**，查看 [文档](https://openpals.dev) 和 `code`')).toBe(
      '你好，我是 阿杰，查看 文档 和 code',
    )

    // Inline Markdown tokenization + XSS javascript: rejection
    const tokens = tokenizeInline('我是 **阿杰**，*前端*，看 [官网](https://openpals.dev) 与 [xss](javascript:alert(1)) `fn()` task-3')
    expect(tokens.some(t => t.kind === 'bold' && t.value === '阿杰')).toBe(true)
    expect(tokens.some(t => t.kind === 'italic' && t.value === '前端')).toBe(true)
    expect(tokens.some(t => t.kind === 'link' && t.href === 'https://openpals.dev')).toBe(true)
    expect(tokens.some(t => t.kind === 'link' && t.href.startsWith('javascript:'))).toBe(false)
    expect(tokens.some(t => t.kind === 'code' && t.value === 'fn()')).toBe(true)
    expect(tokens.some(t => t.kind === 'task' && t.value === 'task-3')).toBe(true)
  })
})
