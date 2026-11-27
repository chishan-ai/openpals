import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_GENERAL_CHANNEL_ID,
  MAX_BASELINE_CHUNK_BYTES,
  SyncFrameSchema,
  type ActorId,
  type ActorView,
  type CommandAction,
  type CommandResultFrame,
  type Handle,
  type MessageId,
  type MessageView,
  type NodeId,
  type TaskDepView,
  type TaskId,
  type TaskView,
  type ThreadId,
} from '@dsh-multiplayer/protocol'
import { generateNodeIdentity } from '@dsh-multiplayer/protocol/node'
import { afterEach, describe, expect, it } from 'vitest'
import {
  PAIRING_TTL_MS,
  RoomHub,
  projectTaskForModel,
  type HubCommittedBatch,
} from '../packages/host/src/index.js'

const utf8 = new TextEncoder()

interface HubFixture {
  dir: string
  hub: RoomHub
  advanceTime: (ms: number) => number
  now: () => number
  captainNodeId: NodeId
  captainActor: ActorView
  joinMember: (displayName: string, ticketId?: string) => {
    nodeId: NodeId
    publicKeyB64: string
    actor: ActorView
    relayDoorToken: string
  }
  bindAgent: (nodeId: NodeId, callerActorId: ActorId, handle: string, roleSummary?: string) => ActorView
  cmd: (nodeId: NodeId, actorId: ActorId, action: CommandAction, opts?: { reqId?: string; causeSeqs?: number[] }) => CommandResultFrame
}

describe('M2 RoomHub Domain Engine & Authoritative SQLite Store (T1)', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true })
    }
  })

  function createFixture(overrides?: Parameters<typeof RoomHub.open>[1]): HubFixture {
    const dir = mkdtempSync(join(tmpdir(), 'dshm-hub-m2-'))
    tempDirs.push(dir)

    let clock = 1_760_000_000_000
    const now = () => clock
    const advanceTime = (ms: number) => {
      clock += ms
      return clock
    }

    const capId = generateNodeIdentity('Alice')
    const hub = RoomHub.open(dir, {
      name: '支付重构专项组',
      captain: {
        nodeId: capId.nodeId,
        publicKeyB64: capId.publicKeyB64,
        displayName: 'Alice',
        handle: 'alice' as Handle,
      },
      now,
      ...overrides,
    })

    const baseRoom = hub.baseline().parts.find(p => p.type === 'room')
    if (!baseRoom || baseRoom.type !== 'room') throw new Error('Missing room baseline part')
    const captainActor = baseRoom.actors[0]!

    let reqCounter = 0
    const cmd: HubFixture['cmd'] = (nodeId, actorId, action, opts) => {
      const reqId = opts?.reqId ?? `req_${++reqCounter}`
      return hub.execute(nodeId, {
        kind: 'cmd',
        reqId,
        actorId,
        ...(opts?.causeSeqs === undefined ? {} : { causeSeqs: opts.causeSeqs }),
        action,
      })
    }

    const joinMember: HubFixture['joinMember'] = (displayName, customTicketId) => {
      const ticketId = customTicketId ?? hub.createTicket().ticketId
      const memberIdentity = generateNodeIdentity(displayName)
      const auth1 = hub.authenticate({
        mode: 'join',
        nodeId: memberIdentity.nodeId,
        publicKeyB64: memberIdentity.publicKeyB64,
        displayName,
        ticketId,
      })
      expect(auth1.kind).toBe('pairing')
      const auth2 = hub.decidePairing(memberIdentity.nodeId, true)
      if (auth2.kind !== 'accepted') {
        throw new Error(`Expected pairing accepted, got ${JSON.stringify(auth2)}`)
      }
      hub.setNodeOnline(memberIdentity.nodeId, true)
      return {
        nodeId: memberIdentity.nodeId,
        publicKeyB64: memberIdentity.publicKeyB64,
        actor: auth2.actor,
        relayDoorToken: auth2.relayDoorToken,
      }
    }

    const bindAgent: HubFixture['bindAgent'] = (nodeId, callerActorId, handle, roleSummary = 'Backend') => {
      const res = cmd(nodeId, callerActorId, {
        type: 'actor.upsert_agent',
        handle: handle as Handle,
        displayName: handle,
        roleSummary,
        capabilities: ['code', 'review'],
      })
      if (res.kind !== 'ack') {
        throw new Error(`bindAgent(${handle}) failed: ${JSON.stringify(res)}`)
      }
      return (res.data as { actor: ActorView }).actor
    }

    return {
      dir,
      hub,
      advanceTime,
      now,
      captainNodeId: capId.nodeId,
      captainActor,
      joinMember,
      bindAgent,
      cmd,
    }
  }

  it('initializes room.v1.sqlite with 0600 permissions and preserves state across reopen', () => {
    const fx = createFixture()
    const mode = statSync(fx.hub.dbPath).mode & 0o777
    expect(mode).toBe(0o600)
    expect(fx.hub.roomMeta.name).toBe('支付重构专项组')
    expect(fx.hub.roomMeta.maxAgentHops).toBe(6)

    const sendRes = fx.cmd(fx.captainNodeId, fx.captainActor.actorId, {
      type: 'message.send',
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      bodyMd: '房间初始化完成',
    })
    expect(sendRes.kind).toBe('ack')
    const roomId = fx.hub.roomMeta.roomId
    fx.hub.close()

    const reopened = RoomHub.open(fx.dir)
    try {
      expect(reopened.roomMeta.roomId).toBe(roomId)
      expect(reopened.headSeq()).toBe(1)
      const events = reopened.eventsAfter(0, 10)
      expect(events).toHaveLength(1)
      expect(events[0]?.event.type).toBe('message.posted')
    } finally {
      reopened.close()
    }
  })

  it('enforces 1-command-1-seq, (nodeId, reqId) idempotency, auto-thread single seq, and hop=7 wake suppression', () => {
    const fx = createFixture()
    try {
      const bob = fx.joinMember('Bob')
      const agentA = fx.bindAgent(fx.captainNodeId, fx.captainActor.actorId, 'a1-fe', 'Frontend')
      const agentB = fx.bindAgent(bob.nodeId, bob.actor.actorId, 'b1-api', 'Payment API')

      const batches: HubCommittedBatch[] = []
      fx.hub.onCommitted(b => batches.push(b))

      const headBefore = fx.hub.headSeq()

      // 1. Idempotent replay of `(nodeId, reqId)` returns identical response without advancing `seq`
      const rootRes1 = fx.cmd(
        fx.captainNodeId,
        fx.captainActor.actorId,
        {
          type: 'message.send',
          channelId: DEFAULT_GENERAL_CHANNEL_ID,
          bodyMd: '请看下收银台退款超时问题',
        },
        { reqId: 'idempotent-msg-1' },
      )
      expect(rootRes1.kind).toBe('ack')
      if (rootRes1.kind !== 'ack') return
      expect(rootRes1.seq).toBe(headBefore + 1)
      const rootMessageId = (rootRes1.data as { messageId: MessageId }).messageId

      const rootRes2 = fx.cmd(
        fx.captainNodeId,
        fx.captainActor.actorId,
        {
          type: 'message.send',
          channelId: DEFAULT_GENERAL_CHANNEL_ID,
          bodyMd: '完全不同的篡改内容（重放同 reqId 应直接返回原回执）',
        },
        { reqId: 'idempotent-msg-1' },
      )
      expect(rootRes2).toEqual(rootRes1)
      expect(fx.hub.headSeq()).toBe(headBefore + 1)

      // 2. `replyToMessageId` on a threadless root message auto-creates a thread under ONE `seq`
      const replyRes = fx.cmd(bob.nodeId, bob.actor.actorId, {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        replyToMessageId: rootMessageId,
        bodyMd: '@a1-fe 我先拉个子话题排查退款超时',
      })
      expect(replyRes.kind).toBe('ack')
      if (replyRes.kind !== 'ack') return
      expect(replyRes.seq).toBe(headBefore + 2)
      expect(fx.hub.headSeq()).toBe(headBefore + 2)

      const autoThreadBatch = batches.at(-1)!
      expect(autoThreadBatch.events).toHaveLength(1)
      const postedEvt = autoThreadBatch.events[0]!
      expect(postedEvt.seq).toBe(replyRes.seq)
      expect(postedEvt.event.type).toBe('message.posted')
      if (postedEvt.event.type !== 'message.posted') return
      expect(postedEvt.event.thread).toBeDefined()
      expect(postedEvt.event.thread?.rootMessageId).toBe(rootMessageId)
      expect(postedEvt.event.message.threadId).toBe(postedEvt.event.thread?.threadId)
      expect(postedEvt.event.message.hop).toBe(0) // Human caller always resets hop = 0
      expect(autoThreadBatch.wakes).toHaveLength(1)
      expect(autoThreadBatch.wakes[0]?.targetActorId).toBe(agentA.actorId)
      expect(autoThreadBatch.wakes[0]?.hop).toBe(0)

      const threadId = postedEvt.event.thread!.threadId

      // 3. Agent ping-pong chain: hops 1..6 emit wakes; hop 7 > maxAgentHops (6) suppresses wakes in 1 seq!
      let prevSeq = replyRes.seq!
      for (let expectedHop = 1; expectedHop <= 7; expectedHop++) {
        const isOdd = expectedHop % 2 === 1
        const senderNode = isOdd ? fx.captainNodeId : bob.nodeId
        const senderActor = isOdd ? agentA : agentB
        const targetHandle = isOdd ? 'b1-api' : 'a1-fe'
        const targetActor = isOdd ? agentB : agentA

        const hopRes = fx.cmd(
          senderNode,
          senderActor.actorId,
          {
            type: 'message.send',
            channelId: DEFAULT_GENERAL_CHANNEL_ID,
            threadId,
            bodyMd: `@${targetHandle} 自动协作第 ${expectedHop} 跳`,
          },
          { causeSeqs: [prevSeq] },
        )
        expect(hopRes.kind).toBe('ack')
        if (hopRes.kind !== 'ack') return
        expect(hopRes.seq).toBe(prevSeq + 1) // Strictly +1 seq per command (no extra system message seq!)

        const batch = batches.at(-1)!
        expect(batch.events).toHaveLength(1)
        const evt = batch.events[0]!.event
        if (evt.type !== 'message.posted') throw new Error('Expected message.posted')
        expect(evt.message.hop).toBe(expectedHop)

        if (expectedHop <= 6) {
          expect(evt.message.wakeSuppressed).toBe(false)
          expect((hopRes.data as { wakeSuppressed: boolean }).wakeSuppressed).toBe(false)
          expect(batch.wakes).toHaveLength(1)
          expect(batch.wakes[0]?.targetActorId).toBe(targetActor.actorId)
          expect(batch.wakes[0]?.hop).toBe(expectedHop)
        } else {
          // hop === 7: circuit breaker trips!
          expect(evt.message.wakeSuppressed).toBe(true)
          expect((hopRes.data as { wakeSuppressed: boolean }).wakeSuppressed).toBe(true)
          expect(batch.wakes).toHaveLength(0)
        }
        prevSeq = hopRes.seq!
      }

      // 4. Human reply immediately resets `hop = 0` and resumes normal wakes
      const humanReset = fx.cmd(
        fx.captainNodeId,
        fx.captainActor.actorId,
        {
          type: 'message.send',
          channelId: DEFAULT_GENERAL_CHANNEL_ID,
          threadId,
          bodyMd: '@b1-api 人工确认继续推进',
        },
        { causeSeqs: [prevSeq] }, // Even if causeSeqs were passed, human actor forces hop = 0
      )
      expect(humanReset.kind).toBe('ack')
      const resetBatch = batches.at(-1)!
      if (resetBatch.events[0]?.event.type === 'message.posted') {
        expect(resetBatch.events[0].event.message.hop).toBe(0)
        expect(resetBatch.events[0].event.message.wakeSuppressed).toBe(false)
      }
      expect(resetBatch.wakes).toHaveLength(1)
      expect(resetBatch.wakes[0]?.targetActorId).toBe(agentB.actorId)
    } finally {
      fx.hub.close()
    }
  })

  it('enforces authorization matrix, resident_agent isolation, wake.ack scoping, and dual-tier rate limits', () => {
    const fx = createFixture({
      rateLimits: {
        nodePerSec: 10,
        nodeBurst: 10,
        actorPerSec: 2,
        actorBurst: 3,
      },
    })
    try {
      const bob = fx.joinMember('Bob')
      const bobAgent = fx.bindAgent(bob.nodeId, bob.actor.actorId, 'b1-api')
      const residentPm = fx.hub.upsertResidentAgent({
        handle: 'room-pm' as Handle,
        displayName: 'Room PM',
        roleSummary: '整理纪要与任务板',
        residentDailyTokens: 50_000,
      })

      // 1. Cross-node spoofing of another node's human or agent actorId -> FORBIDDEN
      const spoofHuman = fx.cmd(bob.nodeId, fx.captainActor.actorId, {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        bodyMd: '冒充队长发言',
      })
      expect(spoofHuman).toMatchObject({ kind: 'err', code: 'FORBIDDEN' })

      const spoofMemberAgent = fx.cmd(fx.captainNodeId, bobAgent.actorId, {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        bodyMd: '队长冒充队员 Agent',
      })
      expect(spoofMemberAgent).toMatchObject({ kind: 'err', code: 'FORBIDDEN' })

      // 2. Network `execute` naming a `resident_agent` (even from captain's nodeId!) -> FORBIDDEN
      const spoofResident = fx.cmd(fx.captainNodeId, residentPm.actorId, {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        bodyMd: '经网络指令冒充常驻 Agent',
      })
      expect(spoofResident).toMatchObject({ kind: 'err', code: 'FORBIDDEN' })

      // `executeResident` succeeds for `resident_agent` and rejects human/member_agent
      const residentOk = fx.hub.executeResident(residentPm.actorId, {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        bodyMd: '@b1-api 请同步一下今日进度',
      })
      expect(residentOk.kind).toBe('ack')

      const residentRejectMember = fx.hub.executeResident(bobAgent.actorId, {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        bodyMd: '非法调用',
      })
      expect(residentRejectMember).toMatchObject({ kind: 'err', code: 'FORBIDDEN' })

      // 3. `wake.ack` only acknowledges wakes belonging to the calling `nodeId`
      const bobOpenWakes = fx.hub.openWakesFor(bob.nodeId)
      expect(bobOpenWakes).toHaveLength(1)
      const wakeId = bobOpenWakes[0]!.wakeId

      const crossNodeAck = fx.cmd(fx.captainNodeId, fx.captainActor.actorId, {
        type: 'wake.ack',
        wakeIds: [wakeId],
      })
      expect(crossNodeAck).toMatchObject({ kind: 'ack', data: { ackedCount: 0 } })
      expect(fx.hub.openWakesFor(bob.nodeId)).toHaveLength(1)

      const ownerAck = fx.cmd(bob.nodeId, bob.actor.actorId, {
        type: 'wake.ack',
        wakeIds: [wakeId],
      })
      expect(ownerAck).toMatchObject({ kind: 'ack', data: { ackedCount: 1 } })
      expect(fx.hub.openWakesFor(bob.nodeId)).toHaveLength(0)

      // 4. `actor.upsert_agent` handle collisions (`HANDLE_TAKEN`) & cross-node edit (`FORBIDDEN`)
      fx.advanceTime(2_000)
      const clashHuman = fx.cmd(fx.captainNodeId, fx.captainActor.actorId, {
        type: 'actor.upsert_agent',
        handle: 'alice' as Handle,
        displayName: 'Fake Alice',
        roleSummary: '',
      })
      expect(clashHuman).toMatchObject({ kind: 'err', code: 'HANDLE_TAKEN' })

      const clashAgent = fx.cmd(fx.captainNodeId, fx.captainActor.actorId, {
        type: 'actor.upsert_agent',
        handle: 'b1-api' as Handle,
        displayName: 'Duplicate b1-api',
        roleSummary: '',
      })
      expect(clashAgent).toMatchObject({ kind: 'err', code: 'HANDLE_TAKEN' })

      const hijackAgent = fx.cmd(fx.captainNodeId, fx.captainActor.actorId, {
        type: 'actor.upsert_agent',
        actorId: bobAgent.actorId,
        handle: 'b1-hijack' as Handle,
        displayName: 'Hijacked',
        roleSummary: '',
      })
      expect(hijackAgent).toMatchObject({ kind: 'err', code: 'FORBIDDEN' })

      // Cannot disable human actor via `actor.set_enabled`; member cannot disable another member's agent
      fx.advanceTime(2_000)
      const disableHuman = fx.cmd(fx.captainNodeId, fx.captainActor.actorId, {
        type: 'actor.set_enabled',
        targetActorId: bob.actor.actorId,
        enabled: false,
      })
      expect(disableHuman).toMatchObject({ kind: 'err', code: 'INVALID_TRANSITION' })

      // 5. Token-bucket rate limiter (`actorBurst: 3`, `actorPerSec: 2`)
      fx.advanceTime(5_000)
      const r1 = fx.cmd(bob.nodeId, bobAgent.actorId, {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        bodyMd: 'burst 1',
      }, { reqId: 'burst-1' })
      const r2 = fx.cmd(bob.nodeId, bobAgent.actorId, {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        bodyMd: 'burst 2',
      })
      const r3 = fx.cmd(bob.nodeId, bobAgent.actorId, {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        bodyMd: 'burst 3',
      })
      const r4 = fx.cmd(bob.nodeId, bobAgent.actorId, {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        bodyMd: 'burst 4 (exceeds burst 3)',
      })
      expect(r1.kind).toBe('ack')
      expect(r2.kind).toBe('ack')
      expect(r3.kind).toBe('ack')
      expect(r4).toMatchObject({ kind: 'err', code: 'RATE_LIMITED' })

      // Idempotent replay of `burst-1` succeeds even while rate-limited!
      const replayWhileLimited = fx.cmd(bob.nodeId, bobAgent.actorId, {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        bodyMd: 'burst 1',
      }, { reqId: 'burst-1' })
      expect(replayWhileLimited).toEqual(r1)

      // Advancing clock by 500ms refills 1 token (`2/sec * 0.5s = 1`)
      fx.advanceTime(500)
      const r5 = fx.cmd(bob.nodeId, bobAgent.actorId, {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        bodyMd: 'after refill',
      })
      expect(r5.kind).toBe('ack')
    } finally {
      fx.hub.close()
    }
  })

  it('validates all 12 TaskTransitions, CAS conflicts, DAG cycle detection, review rules, and writeScopeWarnings', () => {
    const fx = createFixture({
      rateLimits: { nodePerSec: 1_000, nodeBurst: 1_000, actorPerSec: 1_000, actorBurst: 1_000 },
    })
    try {
      const bob = fx.joinMember('Bob')
      const agentApi = fx.bindAgent(bob.nodeId, bob.actor.actorId, 'b1-api', 'API')
      const agentFe = fx.bindAgent(fx.captainNodeId, fx.captainActor.actorId, 'a1-fe', 'Frontend')
      const agentQa = fx.bindAgent(fx.captainNodeId, fx.captainActor.actorId, 'a2-qa', 'QA Reviewer')

      const batches: HubCommittedBatch[] = []
      fx.hub.onCommitted(b => batches.push(b))

      // Create t1 (upstream), t2 (blockedBy t1, with reviewer @a2-qa), t3 (for cycle/cancel/delete tests)
      const c1 = fx.cmd(fx.captainNodeId, fx.captainActor.actorId, {
        type: 'task.create',
        subject: '定义退款错误码契约',
        description: '更新 packages/protocol 错误枚举',
        writeScopes: ['packages/protocol/src'],
      })
      expect(c1.kind).toBe('ack')
      const t1 = (c1 as Extract<CommandResultFrame, { kind: 'ack' }>).data as { task: TaskView; deps: TaskDepView[] }
      expect(t1.task.taskId).toBe('task-1')

      const c2 = fx.cmd(fx.captainNodeId, fx.captainActor.actorId, {
        type: 'task.create',
        subject: '实现退款微服务接口',
        description: '实现 POST /v1/refunds',
        reviewerActorId: agentQa.actorId,
        blockedBy: [t1.task.taskId],
        writeScopes: ['services/pay/api'],
      })
      expect(c2.kind).toBe('ack')
      const t2 = (c2 as Extract<CommandResultFrame, { kind: 'ack' }>).data as { task: TaskView; deps: TaskDepView[] }
      expect(t2.task.taskId).toBe('task-2')

      const c3 = fx.cmd(bob.nodeId, bob.actor.actorId, {
        type: 'task.create',
        subject: '联调前端收银台退款弹窗',
        description: '调用退款接口',
        blockedBy: [t2.task.taskId],
        writeScopes: ['services/pay'], // Parent directory of `services/pay/api` -> overlaps!
      })
      expect(c3.kind).toBe('ack')
      const t3 = (c3 as Extract<CommandResultFrame, { kind: 'ack' }>).data as { task: TaskView; deps: TaskDepView[] }
      expect(t3.task.taskId).toBe('task-3')

      // 1. `claim` blocked while upstream `task-1` is still `pending`
      const headBeforeFail = fx.hub.headSeq()
      const prematureClaim = fx.cmd(bob.nodeId, agentApi.actorId, {
        type: 'task.transition',
        taskId: t2.task.taskId,
        expectedRevision: 1,
        transition: { action: 'claim' },
      })
      expect(prematureClaim).toMatchObject({ kind: 'err', code: 'INVALID_TRANSITION' })
      expect(fx.hub.headSeq()).toBe(headBeforeFail) // Rejected transition never advances `seq`

      // 2. DAG cycle detection (`task-1` -> `task-3` creates `task-1 -> task-3 -> task-2 -> task-1`) & self-dependency
      const selfCycle = fx.cmd(fx.captainNodeId, fx.captainActor.actorId, {
        type: 'task.transition',
        taskId: t1.task.taskId,
        expectedRevision: 1,
        transition: { action: 'set_dependencies', blockedBy: [t1.task.taskId] },
      })
      expect(selfCycle).toMatchObject({ kind: 'err', code: 'CYCLE_DETECTED' })

      const threeNodeCycle = fx.cmd(fx.captainNodeId, fx.captainActor.actorId, {
        type: 'task.transition',
        taskId: t1.task.taskId,
        expectedRevision: 1,
        transition: { action: 'set_dependencies', blockedBy: [t3.task.taskId] },
      })
      expect(threeNodeCycle).toMatchObject({ kind: 'err', code: 'CYCLE_DETECTED' })

      // 3. `claim` -> `release` -> `assign` (wakes agent) -> `complete` without reviewer on `task-1`
      const claimT1 = fx.cmd(fx.captainNodeId, agentFe.actorId, {
        type: 'task.transition',
        taskId: t1.task.taskId,
        expectedRevision: 1,
        transition: { action: 'claim' },
      })
      expect(claimT1.kind).toBe('ack')

      // Stale `expectedRevision: 1` returns `CAS_CONFLICT` with `latest` at revision 2
      const casErr = fx.cmd(fx.captainNodeId, fx.captainActor.actorId, {
        type: 'task.transition',
        taskId: t1.task.taskId,
        expectedRevision: 1,
        transition: { action: 'edit', subject: '过期的修改' },
      })
      expect(casErr).toMatchObject({
        kind: 'err',
        code: 'CAS_CONFLICT',
        latest: { taskId: 'task-1', revision: 2, status: 'in_progress' },
      })

      const releaseT1 = fx.cmd(fx.captainNodeId, agentFe.actorId, {
        type: 'task.transition',
        taskId: t1.task.taskId,
        expectedRevision: 2,
        transition: { action: 'release' },
      })
      expect(releaseT1.kind).toBe('ack')

      const assignT1 = fx.cmd(fx.captainNodeId, fx.captainActor.actorId, {
        type: 'task.transition',
        taskId: t1.task.taskId,
        expectedRevision: 3,
        transition: { action: 'assign', ownerActorId: agentFe.actorId },
      })
      expect(assignT1.kind).toBe('ack')
      expect(batches.at(-1)?.wakes).toMatchObject([
        { targetActorId: agentFe.actorId, reason: 'task_assigned', taskId: 'task-1' },
      ])

      const editT1 = fx.cmd(fx.captainNodeId, agentFe.actorId, {
        type: 'task.transition',
        taskId: t1.task.taskId,
        expectedRevision: 4,
        transition: { action: 'edit', description: '补充幂等错误码说明' },
      })
      expect(editT1.kind).toBe('ack')

      const completeT1 = fx.cmd(fx.captainNodeId, agentFe.actorId, {
        type: 'task.transition',
        taskId: t1.task.taskId,
        expectedRevision: 5,
        transition: {
          action: 'complete',
          resultSummary: '已完成错误码定义',
          gitRef: { branch: 'feat/refund-codes', commit: 'a1b2c3d' },
        },
      })
      expect(completeT1.kind).toBe('ack')

      // 4. Now `task-2` is unblocked! `@a1-fe` claims `task-2`, then hands off to `@b1-api`
      const claimT2 = fx.cmd(fx.captainNodeId, agentFe.actorId, {
        type: 'task.transition',
        taskId: t2.task.taskId,
        expectedRevision: 1,
        transition: { action: 'claim' },
      })
      expect(claimT2.kind).toBe('ack')

      // Non-owner cannot `handoff`
      const badHandoff = fx.cmd(bob.nodeId, agentApi.actorId, {
        type: 'task.transition',
        taskId: t2.task.taskId,
        expectedRevision: 2,
        transition: { action: 'handoff', ownerActorId: agentApi.actorId, handoffNote: '抢夺任务' },
      })
      expect(badHandoff).toMatchObject({ kind: 'err', code: 'FORBIDDEN' })

      const handoffT2 = fx.cmd(fx.captainNodeId, agentFe.actorId, {
        type: 'task.transition',
        taskId: t2.task.taskId,
        expectedRevision: 2,
        transition: {
          action: 'handoff',
          ownerActorId: agentApi.actorId,
          handoffNote: '协议已就绪，请接手实现后端退款接口',
        },
      })
      expect(handoffT2.kind).toBe('ack')
      expect(batches.at(-1)?.wakes).toMatchObject([
        { targetActorId: agentApi.actorId, reason: 'handoff', taskId: 'task-2' },
      ])

      // Verify `projectTaskForModel`: `task-3` has `ready: false` (blocked by `task-2`) AND `writeScopeWarnings`
      const snapMid = fx.hub.baseline()
      const roomPart = snapMid.parts.find(p => p.type === 'room')!
      const taskPart = snapMid.parts.find(p => p.type === 'tasks')!
      if (roomPart.type === 'room' && taskPart.type === 'tasks') {
        const actorsById = new Map(roomPart.actors.map(a => [a.actorId, a]))
        const tasksById = new Map(taskPart.tasks.map(t => [t.taskId, t]))
        const depsByTaskId = new Map<TaskId, TaskId[]>()
        for (const d of taskPart.deps) {
          const arr = depsByTaskId.get(d.taskId) ?? []
          arr.push(d.dependsOnTaskId)
          depsByTaskId.set(d.taskId, arr)
        }
        const projectedT3 = projectTaskForModel(tasksById.get('task-3')!, tasksById, depsByTaskId, actorsById)
        expect(projectedT3?.ready).toBe(false)
        expect(projectedT3?.writeScopeWarnings).toEqual([
          'overlaps with in_progress task-2 (@b1-api) on "services/pay/api"',
        ])
      }

      // 5. `complete` is rejected when `reviewer` is set; must go through `submit_review` -> `request_changes` -> `submit_review` -> `approve`
      const illegalComplete = fx.cmd(bob.nodeId, agentApi.actorId, {
        type: 'task.transition',
        taskId: t2.task.taskId,
        expectedRevision: 3,
        transition: { action: 'complete', resultSummary: '跳过审核直接完成' },
      })
      expect(illegalComplete).toMatchObject({ kind: 'err', code: 'INVALID_TRANSITION' })

      const submitRev1 = fx.cmd(bob.nodeId, agentApi.actorId, {
        type: 'task.transition',
        taskId: t2.task.taskId,
        expectedRevision: 3,
        transition: { action: 'submit_review', gitRef: { branch: 'feat/refund-api', commit: '1111111' } },
      })
      expect(submitRev1.kind).toBe('ack')
      expect(batches.at(-1)?.wakes).toMatchObject([
        { targetActorId: agentQa.actorId, reason: 'review_requested', taskId: 'task-2' },
      ])

      const reqChanges = fx.cmd(fx.captainNodeId, agentQa.actorId, {
        type: 'task.transition',
        taskId: t2.task.taskId,
        expectedRevision: 4,
        transition: { action: 'request_changes', note: '请补充并发幂等锁测试' },
      })
      expect(reqChanges.kind).toBe('ack')
      expect(batches.at(-1)?.wakes).toMatchObject([
        { targetActorId: agentApi.actorId, reason: 'changes_requested', taskId: 'task-2' },
      ])

      const submitRev2 = fx.cmd(bob.nodeId, agentApi.actorId, {
        type: 'task.transition',
        taskId: t2.task.taskId,
        expectedRevision: 5,
        transition: { action: 'submit_review', gitRef: { commit: '2222222', prUrl: 'https://git.example/pr/42' } },
      })
      expect(submitRev2.kind).toBe('ack')

      const approveT2 = fx.cmd(fx.captainNodeId, agentQa.actorId, {
        type: 'task.transition',
        taskId: t2.task.taskId,
        expectedRevision: 6,
        transition: { action: 'approve', resultSummary: 'LGTM，压测与单测全部通过' },
      })
      expect(approveT2.kind).toBe('ack')
      // L1 §6: `approve` emits ZERO wakes while unblocking downstream `task-3` (`ready: true`)
      expect(batches.at(-1)?.wakes).toHaveLength(0)
      const approvedTask = ((approveT2 as Extract<CommandResultFrame, { kind: 'ack' }>).data as { task: TaskView }).task
      expect(approvedTask.status).toBe('completed')
      expect(approvedTask.gitRef).toEqual({
        branch: 'feat/refund-api',
        commit: '2222222',
        prUrl: 'https://git.example/pr/42',
      })

      // 6. `delete` blocked while non-deleted `task-3` depends on `task-2`; `cancel` + `delete` `task-3` unblocks deleting `task-2`
      const blockedDelete = fx.cmd(fx.captainNodeId, fx.captainActor.actorId, {
        type: 'task.transition',
        taskId: t2.task.taskId,
        expectedRevision: 7,
        transition: { action: 'delete' },
      })
      expect(blockedDelete).toMatchObject({ kind: 'err', code: 'INVALID_TRANSITION' })

      const cancelT3 = fx.cmd(bob.nodeId, bob.actor.actorId, {
        type: 'task.transition',
        taskId: t3.task.taskId,
        expectedRevision: 1,
        transition: { action: 'cancel' },
      })
      expect(cancelT3.kind).toBe('ack')

      const deleteT3 = fx.cmd(bob.nodeId, bob.actor.actorId, {
        type: 'task.transition',
        taskId: t3.task.taskId,
        expectedRevision: 2,
        transition: { action: 'delete' },
      })
      expect(deleteT3.kind).toBe('ack')

      const deleteT2 = fx.cmd(fx.captainNodeId, fx.captainActor.actorId, {
        type: 'task.transition',
        taskId: t2.task.taskId,
        expectedRevision: 7,
        transition: { action: 'delete' },
      })
      expect(deleteT2.kind).toBe('ack')
    } finally {
      fx.hub.close()
    }
  })

  it('handles pairing queue cap (5), 180s timeout, ticket exhaustion/revocation, node kicking, and ephemerals', () => {
    const fx = createFixture()
    try {
      // 1. Ticket `maxUses: 1` exhaustion & `revokeOpenTickets`
      const singleTicket = fx.hub.createTicket({ maxUses: 1 })
      const bob = fx.joinMember('Bob', singleTicket.ticketId)

      const extraJoiner = generateNodeIdentity('Charlie')
      const exhaustedAuth = fx.hub.authenticate({
        mode: 'join',
        nodeId: extraJoiner.nodeId,
        publicKeyB64: extraJoiner.publicKeyB64,
        displayName: 'Charlie',
        ticketId: singleTicket.ticketId,
      })
      expect(exhaustedAuth).toEqual({
        kind: 'rejected',
        code: 'INVALID_TICKET',
        message: 'Invite ticket is invalid, expired, or exhausted',
      })

      const revocableTicket = fx.hub.createTicket({ maxUses: 10 })
      expect(fx.hub.revokeOpenTickets()).toBeGreaterThanOrEqual(1)
      expect(
        fx.hub.authenticate({
          mode: 'join',
          nodeId: extraJoiner.nodeId,
          publicKeyB64: extraJoiner.publicKeyB64,
          displayName: 'Charlie',
          ticketId: revocableTicket.ticketId,
        }),
      ).toMatchObject({ kind: 'rejected', code: 'INVALID_TICKET' })

      // 2. Pairing queue cap (max 5 concurrent) & 180s TTL expiry & denial
      const batchTicket = fx.hub.createTicket({ maxUses: 20 })
      const candidates = Array.from({ length: 6 }, (_, i) => generateNodeIdentity(`Peer-${i + 1}`))

      for (let i = 0; i < 5; i++) {
        const c = candidates[i]!
        const res = fx.hub.authenticate({
          mode: 'join',
          nodeId: c.nodeId,
          publicKeyB64: c.publicKeyB64,
          displayName: `Peer-${i + 1}`,
          ticketId: batchTicket.ticketId,
        })
        expect(res).toEqual({ kind: 'pairing', expiresInSec: 180 })
      }

      // 6th concurrent joiner is rejected with PAIRING_QUEUE_FULL
      const c6 = candidates[5]!
      expect(
        fx.hub.authenticate({
          mode: 'join',
          nodeId: c6.nodeId,
          publicKeyB64: c6.publicKeyB64,
          displayName: 'Peer-6',
          ticketId: batchTicket.ticketId,
        }),
      ).toMatchObject({ kind: 'rejected', code: 'PAIRING_QUEUE_FULL' })

      // Explicit denial frees a slot and returns PAIRING_DENIED
      expect(fx.hub.decidePairing(candidates[0]!.nodeId, false)).toMatchObject({
        kind: 'rejected',
        code: 'PAIRING_DENIED',
      })

      // Advancing clock past 180s expires remaining pending requests -> PAIRING_TIMEOUT
      fx.advanceTime(PAIRING_TTL_MS + 1)
      expect(fx.hub.decidePairing(candidates[1]!.nodeId, true)).toMatchObject({
        kind: 'rejected',
        code: 'PAIRING_TIMEOUT',
      })
      expect(fx.hub.listPendingPairings()).toHaveLength(0)

      // 3. Ephemerals, presence, `offlineMentions`, and `kickNode` rotating `relayDoorToken`
      const bobAgent = fx.bindAgent(bob.nodeId, bob.actor.actorId, 'b1-api')
      const batches: HubCommittedBatch[] = []
      fx.hub.onCommitted(b => batches.push(b))

      // Valid agent activity is stored & broadcast; human actor or spoofed node activity is ignored
      fx.hub.acceptEphemeral(bob.nodeId, {
        kind: 'ephemeral',
        state: {
          type: 'agent.activity',
          actorId: bobAgent.actorId,
          phase: 'waiting_local_approval',
          detail: 'write outside task scope: web/checkout.tsx',
        },
      })
      expect(fx.hub.getAgentActivities()).toHaveLength(1)
      expect(batches.at(-1)?.ephemerals).toMatchObject([
        { kind: 'ephemeral', state: { type: 'agent.activity', actorId: bobAgent.actorId, phase: 'waiting_local_approval' } },
      ])

      fx.hub.acceptEphemeral(bob.nodeId, {
        kind: 'ephemeral',
        state: { type: 'agent.activity', actorId: bob.actor.actorId, phase: 'thinking' },
      })
      expect(fx.hub.getAgentActivities()).toHaveLength(1) // Human ignored

      // Disconnect Bob -> clears Bob's agent activities & marks `@b1-api` in `offlineMentions`
      fx.hub.setNodeOnline(bob.nodeId, false)
      expect(fx.hub.getAgentActivities()).toHaveLength(0)

      const offlineSend = fx.cmd(fx.captainNodeId, fx.captainActor.actorId, {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        bodyMd: '@b1-api 离线期间留言（唤醒仍写入 pending_wakes）',
      })
      expect(offlineSend.kind).toBe('ack')
      expect((offlineSend as Extract<CommandResultFrame, { kind: 'ack' }>).data).toMatchObject({
        offlineMentions: ['b1-api'],
      })
      expect(fx.hub.openWakesFor(bob.nodeId)).toHaveLength(1)

      // Bob can `resume` while active
      const resumeOk = fx.hub.authenticate({
        mode: 'resume',
        nodeId: bob.nodeId,
        publicKeyB64: bob.publicKeyB64,
        displayName: 'Bob',
      })
      expect(resumeOk.kind).toBe('accepted')

      // Cannot kick captain; kicking Bob revokes node, disables actors, and rotates `relayDoorToken`
      const oldDoorToken = fx.hub.relayDoorToken
      expect(fx.hub.kickNode(fx.captainNodeId).ok).toBe(false)

      const kickRes = fx.hub.kickNode(bob.nodeId)
      expect(kickRes.ok).toBe(true)
      expect(kickRes.newRelayDoorToken).not.toBe(oldDoorToken)
      expect(fx.hub.relayDoorToken).toBe(kickRes.newRelayDoorToken)

      // Kicked Bob cannot `resume`, `join`, or `execute`
      expect(
        fx.hub.authenticate({
          mode: 'resume',
          nodeId: bob.nodeId,
          publicKeyB64: bob.publicKeyB64,
          displayName: 'Bob',
        }),
      ).toMatchObject({ kind: 'rejected', code: 'NODE_REVOKED' })

      expect(
        fx.cmd(bob.nodeId, bob.actor.actorId, {
          type: 'message.send',
          channelId: DEFAULT_GENERAL_CHANNEL_ID,
          bodyMd: '被踢后发言',
        }),
      ).toMatchObject({ kind: 'err', code: 'FORBIDDEN' })
      expect(fx.hub.openWakesFor(bob.nodeId)).toHaveLength(0) // Actors disabled
    } finally {
      fx.hub.close()
    }
  })

  it('supports Chinese trigram & special-char search, history pagination, <=128 KiB baseline splitting, and retention pruning', () => {
    const fx = createFixture({
      rateLimits: { nodePerSec: 10_000, nodeBurst: 10_000, actorPerSec: 10_000, actorBurst: 10_000 },
      retentionLimits: {
        maxEvents: 8,
        maxReceipts: 5,
        ackedWakeRetentionMs: 60_000,
      },
    })
    try {
      const bob = fx.joinMember('Bob')
      const bobAgent = fx.bindAgent(bob.nodeId, bob.actor.actorId, 'bob-api')

      // 1. Channel creation, thread status toggling, and memory doc CAS
      const chRes = fx.cmd(fx.captainNodeId, fx.captainActor.actorId, {
        type: 'channel.create',
        name: 'architecture' as Handle,
        topic: '架构评审频道',
      })
      expect(chRes.kind).toBe('ack')

      const memCreateBad = fx.cmd(fx.captainNodeId, fx.captainActor.actorId, {
        type: 'memory.write',
        docSlug: 'api-conventions',
        expectedRevision: 1,
        title: 'API 规范',
        contentMd: 'v1',
      })
      expect(memCreateBad).toMatchObject({ kind: 'err', code: 'CAS_CONFLICT' })

      const memV1 = fx.cmd(fx.captainNodeId, fx.captainActor.actorId, {
        type: 'memory.write',
        docSlug: 'api-conventions',
        expectedRevision: 0,
        title: 'API 规范',
        contentMd: '所有金额字段使用整数分（cents）。',
        pinnedInPrompt: true,
      })
      expect(memV1.kind).toBe('ack')

      const memConflict = fx.cmd(bob.nodeId, bob.actor.actorId, {
        type: 'memory.write',
        docSlug: 'api-conventions',
        expectedRevision: 0,
        title: '冲突覆盖',
        contentMd: 'stale',
      })
      expect(memConflict).toMatchObject({
        kind: 'err',
        code: 'CAS_CONFLICT',
        latest: { docSlug: 'api-conventions', revision: 1 },
      })

      // 2. Trigram FTS5 (>= 3 chars) + special chars + short (< 3 chars) LIKE escaping
      const sampleBodies = [
        '@bob-api 请排查支付退款接口在高并发下的超时告警',
        'SQL 包含 "quoted_column" 与 FTS 关键字 NEAR AND OR NOT * ^ (test)',
        '短词命中：100% 覆盖率与 a_b 字面量，不含百分号通配误伤 1000X',
      ]
      let firstMsgId!: MessageId
      for (const bodyMd of sampleBodies) {
        const res = fx.cmd(fx.captainNodeId, fx.captainActor.actorId, {
          type: 'message.send',
          channelId: DEFAULT_GENERAL_CHANNEL_ID,
          bodyMd,
        })
        expect(res.kind).toBe('ack')
        if (!firstMsgId) {
          firstMsgId = ((res as Extract<CommandResultFrame, { kind: 'ack' }>).data as { messageId: MessageId }).messageId
        }
      }

      // Create & resolve a thread
      const reply = fx.cmd(bob.nodeId, bob.actor.actorId, {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        replyToMessageId: firstMsgId,
        bodyMd: '已定位连接池泄漏',
      })
      const threadId = ((reply as Extract<CommandResultFrame, { kind: 'ack' }>).data as { threadId: ThreadId }).threadId
      const resolveThread = fx.cmd(fx.captainNodeId, fx.captainActor.actorId, {
        type: 'thread.set_status',
        threadId,
        status: 'resolved',
      })
      expect(resolveThread.kind).toBe('ack')

      // Search: Chinese >= 3 chars
      const cnSearch = fx.cmd(fx.captainNodeId, fx.captainActor.actorId, {
        type: 'search.messages',
        query: '支付退款接口',
        limit: 10,
      })
      expect(cnSearch.kind).toBe('ack')
      expect(((cnSearch as Extract<CommandResultFrame, { kind: 'ack' }>).data as { messages: MessageView[] }).messages).toHaveLength(1)

      // Search: `@bob-api` and `"quoted_column"` FTS syntax edge cases
      for (const trickyQuery of ['@bob-api', '"quoted_column"', 'NEAR AND OR']) {
        const res = fx.cmd(fx.captainNodeId, fx.captainActor.actorId, {
          type: 'search.messages',
          query: trickyQuery,
          limit: 10,
        })
        expect(res.kind).toBe('ack')
        expect(((res as Extract<CommandResultFrame, { kind: 'ack' }>).data as { messages: MessageView[] }).messages.length).toBeGreaterThanOrEqual(1)
      }

      // Search: < 3 chars `LIKE` with `%` and `_` properly escaped (does NOT match unrelated messages!)
      const pctSearch = fx.cmd(fx.captainNodeId, fx.captainActor.actorId, {
        type: 'search.messages',
        query: '0%',
        limit: 10,
      })
      expect(pctSearch.kind).toBe('ack')
      const pctHits = ((pctSearch as Extract<CommandResultFrame, { kind: 'ack' }>).data as { messages: MessageView[] }).messages
      expect(pctHits).toHaveLength(1)
      expect(pctHits[0]?.bodyMd).toContain('100%')

      // 3. Large payload insertion + `baseline()` strictly <= 128 KiB per `sync.baseline_chunk`
      const largeBody = `压测大消息载荷 ${'中'.repeat(6_000)}` // ~18 KB UTF-8 per message
      for (let i = 0; i < 12; i++) {
        const res = fx.cmd(fx.captainNodeId, fx.captainActor.actorId, {
          type: 'message.send',
          channelId: DEFAULT_GENERAL_CHANNEL_ID,
          bodyMd: `${largeBody} #${i}`,
        })
        expect(res.kind).toBe('ack')
      }

      // History cursor pagination (`limit: 5`) returns chronological slices and `nextBeforeSeq`
      const page1 = fx.cmd(fx.captainNodeId, fx.captainActor.actorId, {
        type: 'history.page',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        limit: 5,
      })
      expect(page1.kind).toBe('ack')
      const p1Data = (page1 as Extract<CommandResultFrame, { kind: 'ack' }>).data as {
        messages: MessageView[]
        nextBeforeSeq?: number
      }
      expect(p1Data.messages).toHaveLength(5)
      expect(p1Data.messages[0]!.seq).toBeLessThan(p1Data.messages[4]!.seq)
      expect(p1Data.nextBeforeSeq).toBe(p1Data.messages[0]!.seq)

      // Baseline chunk size check (total messages ~216 KB > 128 KiB -> must split into >= 2 `messages` chunks)
      const snap = fx.hub.baseline()
      const msgChunks = snap.parts.filter(p => p.type === 'messages' && p.channelId === DEFAULT_GENERAL_CHANNEL_ID)
      expect(msgChunks.length).toBeGreaterThanOrEqual(2)
      snap.parts.forEach((part, index) => {
        const wireFrame = { kind: 'sync.baseline_chunk' as const, atSeq: snap.atSeq, index, part }
        expect(SyncFrameSchema.safeParse(wireFrame).success).toBe(true)
        const byteLen = utf8.encode(JSON.stringify(wireFrame)).byteLength
        expect(byteLen).toBeLessThanOrEqual(MAX_BASELINE_CHUNK_BYTES)
      })

      // 4. Retention pruning: ack first wake, create a second unacked wake, advance clock > 60s, prune
      const initialWakes = fx.hub.openWakesFor(bob.nodeId)
      expect(initialWakes.length).toBeGreaterThanOrEqual(1)
      fx.cmd(bob.nodeId, bob.actor.actorId, {
        type: 'wake.ack',
        wakeIds: initialWakes.map(w => w.wakeId),
      })

      fx.advanceTime(120_000)
      fx.cmd(fx.captainNodeId, fx.captainActor.actorId, {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        bodyMd: `@${bobAgent.handle} 新未确认唤醒在裁剪后仍必须保留`,
      })

      fx.hub.pruneRetention()
      const head = fx.hub.headSeq()
      expect(head).toBeGreaterThan(8)
      expect(fx.hub.minRetainedSeq()).toBe(head - 8 + 1)
      expect(fx.hub.eventsAfter(0, 100)).toHaveLength(8)
      // Unacked wake remains intact while old acked wakes were pruned
      expect(fx.hub.openWakesFor(bob.nodeId)).toHaveLength(1)
    } finally {
      fx.hub.close()
    }
  })
})
