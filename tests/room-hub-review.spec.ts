import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_GENERAL_CHANNEL_ID,
  DomainEventSchema,
  MAX_BASELINE_CHUNK_BYTES,
  MAX_WIRE_FRAME_BYTES,
  PushFrameSchema,
  type ActorId,
  type ActorView,
  type CommandAction,
  type CommandResultFrame,
  type Handle,
  type NodeId,
  type TaskView,
} from '@dsh-multiplayer/protocol'
import { generateNodeIdentity } from '@dsh-multiplayer/protocol/node'
import { afterEach, describe, expect, it } from 'vitest'
import { RoomHub, projectTaskForModel } from '../packages/host/src/index.js'

const utf8 = new TextEncoder()
const NO_LIMITS = { nodePerSec: 10_000, nodeBurst: 10_000, actorPerSec: 10_000, actorBurst: 10_000 }

describe('M2 RoomHub review regressions (T1)', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  function setup(extra?: Parameters<typeof RoomHub.open>[1]) {
    const dir = mkdtempSync(join(tmpdir(), 'dshm-hub-review-'))
    dirs.push(dir)
    let clock = 1_760_000_000_000
    const cap = generateNodeIdentity('Alice')
    const hub = RoomHub.open(dir, {
      name: 'Review Room',
      captain: { nodeId: cap.nodeId, publicKeyB64: cap.publicKeyB64, displayName: 'Alice', handle: 'alice' as Handle },
      now: () => clock,
      rateLimits: NO_LIMITS,
      ...extra,
    })
    const roomPart = hub.baseline().parts.find(p => p.type === 'room')
    if (roomPart?.type !== 'room') throw new Error('missing room part')
    const alice = roomPart.actors[0]!
    let n = 0
    const cmd = (nodeId: NodeId, actorId: ActorId, action: CommandAction, opts?: { reqId?: string; causeSeqs?: number[] }) =>
      hub.execute(nodeId, {
        kind: 'cmd',
        reqId: opts?.reqId ?? `r${++n}`,
        actorId,
        ...(opts?.causeSeqs ? { causeSeqs: opts.causeSeqs } : {}),
        action,
      })
    const joinMember = (name: string) => {
      const id = generateNodeIdentity(name)
      const ticketId = hub.createTicket().ticketId
      expect(hub.authenticate({ mode: 'join', nodeId: id.nodeId, publicKeyB64: id.publicKeyB64, displayName: name, ticketId }).kind).toBe('pairing')
      const dec = hub.decidePairing(id.nodeId, true)
      if (dec.kind !== 'accepted') throw new Error('pairing failed')
      hub.setNodeOnline(id.nodeId, true)
      return { nodeId: id.nodeId, publicKeyB64: id.publicKeyB64, actor: dec.actor }
    }
    const agent = (nodeId: NodeId, human: ActorId, handle: string) => {
      const res = cmd(nodeId, human, { type: 'actor.upsert_agent', handle: handle as Handle, displayName: handle, roleSummary: '' })
      if (res.kind !== 'ack') throw new Error(JSON.stringify(res))
      return (res.data as { actor: ActorView }).actor
    }
    return { dir, hub, cap, alice, cmd, join: joinMember, agent, tick: (ms: number) => (clock += ms) }
  }

  const ackData = <T>(r: CommandResultFrame): T => {
    if (r.kind !== 'ack') throw new Error(`expected ack, got ${JSON.stringify(r)}`)
    return r.data as T
  }

  it('keeps event_log seqs gap-free across rejected commands and every payload matches DomainEventSchema', () => {
    const { hub, cap, alice, cmd } = setup()
    try {
      const ok = (a: CommandAction) => expect(cmd(cap.nodeId, alice.actorId, a).kind).toBe('ack')
      const bad = (a: CommandAction) => expect(cmd(cap.nodeId, alice.actorId, a).kind).toBe('err')

      ok({ type: 'message.send', channelId: DEFAULT_GENERAL_CHANNEL_ID, bodyMd: 'one' })
      bad({ type: 'channel.create', name: 'general' as Handle })
      ok({ type: 'task.create', subject: 'T', description: '' })
      bad({ type: 'task.transition', taskId: 'task-1', expectedRevision: 9, transition: { action: 'claim' } })
      bad({ type: 'task.transition', taskId: 'task-99', expectedRevision: 1, transition: { action: 'claim' } })
      ok({ type: 'task.transition', taskId: 'task-1', expectedRevision: 1, transition: { action: 'claim' } })
      bad({ type: 'thread.set_status', threadId: 'th_0000000000000000' as never, status: 'resolved' })
      ok({ type: 'channel.create', name: 'api' as Handle })

      const events = hub.eventsAfter(0, 100)
      expect(events.map(e => e.seq)).toEqual([1, 2, 3, 4])
      expect(hub.headSeq()).toBe(4)
      for (const e of events) {
        expect(DomainEventSchema.safeParse(e.event).success).toBe(true)
        expect(PushFrameSchema.safeParse({ kind: 'evt', seq: e.seq, event: e.event }).success).toBe(true)
      }
    } finally {
      hub.close()
    }
  })

  it('does NOT cache business-error receipts so transient failures can be retried and never evict committed acks', () => {
    const { hub, cap, alice, cmd } = setup({
      retentionLimits: { maxEvents: 100, maxReceipts: 3, ackedWakeRetentionMs: 60_000 },
    })
    try {
      const committed = cmd(cap.nodeId, alice.actorId, {
        type: 'task.create', subject: 'T', description: '',
      }, { reqId: 'committed-ack-1' })
      expect(committed.kind).toBe('ack')

      const stale: CommandAction = {
        type: 'task.transition',
        taskId: 'task-1',
        expectedRevision: 2,
        transition: { action: 'edit', subject: 'renamed' },
      }
      // 10 failing attempts neither poison `retry-me` nor evict `committed-ack-1`
      for (let i = 0; i < 10; i++) {
        const bad = cmd(cap.nodeId, alice.actorId, stale, { reqId: i === 0 ? 'retry-me' : `bad-${i}` })
        expect(bad).toMatchObject({ kind: 'err', code: 'CAS_CONFLICT' })
      }
      hub.pruneRetention()

      // Committed receipt is still preserved
      const replayCommitted = cmd(cap.nodeId, alice.actorId, {
        type: 'task.create', subject: 'Duplicate', description: '',
      }, { reqId: 'committed-ack-1' })
      expect(replayCommitted).toEqual(committed)

      // Once task advances to revision 2, retrying `retry-me` succeeds cleanly
      expect(cmd(cap.nodeId, alice.actorId, {
        type: 'task.transition', taskId: 'task-1', expectedRevision: 1, transition: { action: 'claim' },
      }).kind).toBe('ack')
      expect(cmd(cap.nodeId, alice.actorId, stale, { reqId: 'retry-me' }).kind).toBe('ack')
    } finally {
      hub.close()
    }
  })

  it('does not record receipts for RATE_LIMITED so the client may retry with the same reqId', () => {
    const { hub, cap, alice, cmd, tick } = setup({
      rateLimits: { nodePerSec: 1, nodeBurst: 1, actorPerSec: 1, actorBurst: 1 },
    })
    try {
      const send: CommandAction = { type: 'message.send', channelId: DEFAULT_GENERAL_CHANNEL_ID, bodyMd: 'x' }
      expect(cmd(cap.nodeId, alice.actorId, send, { reqId: 'a' }).kind).toBe('ack')
      expect(cmd(cap.nodeId, alice.actorId, send, { reqId: 'b' })).toMatchObject({ kind: 'err', code: 'RATE_LIMITED' })
      tick(1_500)
      expect(cmd(cap.nodeId, alice.actorId, send, { reqId: 'b' }).kind).toBe('ack')
    } finally {
      hub.close()
    }
  })

  it('rejects events whose UTF-8 payload exceeds 112 KiB and keeps every accepted event within wire/baseline limits', () => {
    const { hub, cap, alice, cmd } = setup()
    try {
      const head0 = hub.headSeq()
      // 60,000 CJK chars pass the 65,536-char schema limit but serialize to ~180 KB
      const hugeCjk = cmd(cap.nodeId, alice.actorId, {
        type: 'message.send', channelId: DEFAULT_GENERAL_CHANNEL_ID, bodyMd: '中'.repeat(60_000),
      })
      expect(hugeCjk).toMatchObject({ kind: 'err', code: 'VALIDATION_FAILED' })

      // Control chars expand 6x under JSON escaping
      const escaped = cmd(cap.nodeId, alice.actorId, {
        type: 'message.send', channelId: DEFAULT_GENERAL_CHANNEL_ID, bodyMd: `x${'\u0001'.repeat(30_000)}`,
      })
      expect(escaped).toMatchObject({ kind: 'err', code: 'VALIDATION_FAILED' })

      const hugeDoc = cmd(cap.nodeId, alice.actorId, {
        type: 'memory.write', docSlug: 'big', expectedRevision: 0, title: 'big', contentMd: 'a'.repeat(131_000),
      })
      expect(hugeDoc).toMatchObject({ kind: 'err', code: 'VALIDATION_FAILED' })
      expect(hub.headSeq()).toBe(head0)

      // Near-limit single messages (~63 KB UTF-8 each; 5 * 63 KB = 315 KB -> >= 3 baseline chunks)
      // and max-size CJK task description + summary succeed
      for (let i = 0; i < 5; i++) {
        expect(cmd(cap.nodeId, alice.actorId, {
          type: 'message.send', channelId: DEFAULT_GENERAL_CHANNEL_ID, bodyMd: `${'中'.repeat(21_000)}${i}`,
        }).kind).toBe('ack')
      }
      // Max-byte CJK description (~30 KB) + max-byte CJK resultSummary (~15 KB) fits well under 112 KiB
      expect(cmd(cap.nodeId, alice.actorId, {
        type: 'task.create', subject: '长中文任务', description: '述'.repeat(10_000),
      }).kind).toBe('ack')
      expect(cmd(cap.nodeId, alice.actorId, {
        type: 'task.transition', taskId: 'task-1', expectedRevision: 1, transition: { action: 'claim' },
      }).kind).toBe('ack')
      expect(cmd(cap.nodeId, alice.actorId, {
        type: 'task.transition',
        taskId: 'task-1',
        expectedRevision: 2,
        transition: { action: 'complete', resultSummary: '果'.repeat(5_000) },
      }).kind).toBe('ack')
      for (const e of hub.eventsAfter(0, 100)) {
        const bytes = utf8.encode(JSON.stringify({ kind: 'evt', seq: e.seq, event: e.event })).byteLength
        expect(bytes).toBeLessThan(MAX_WIRE_FRAME_BYTES / 2)
      }
      const snap = hub.baseline()
      expect(snap.parts.filter(p => p.type === 'messages').length).toBeGreaterThanOrEqual(3)
      snap.parts.forEach((part, index) => {
        const bytes = utf8.encode(JSON.stringify({ kind: 'sync.baseline_chunk', atSeq: snap.atSeq, index, part })).byteLength
        expect(bytes).toBeLessThanOrEqual(MAX_BASELINE_CHUNK_BYTES)
      })
    } finally {
      hub.close()
    }
  })

  it('splits room/channels baseline parts when many actors or threads exceed the chunk limit', () => {
    const { hub, cap, alice, cmd } = setup()
    try {
      // 120 agents with ~480-byte role summaries -> room part > 32 KiB at a small chunk cap
      for (let i = 0; i < 120; i++) {
        expect(cmd(cap.nodeId, alice.actorId, {
          type: 'actor.upsert_agent', handle: `bot-${i}` as Handle, displayName: `Bot ${i}`, roleSummary: 'r'.repeat(480),
        }).kind).toBe('ack')
      }
      for (let i = 0; i < 80; i++) {
        expect(cmd(cap.nodeId, alice.actorId, {
          type: 'channel.create', name: `chan-${i}` as Handle, topic: 't'.repeat(450),
        }).kind).toBe('ack')
      }
      const maxChunkBytes = 32 * 1024
      const snap = hub.baseline({ maxChunkBytes })
      const roomParts = snap.parts.filter(p => p.type === 'room')
      const channelParts = snap.parts.filter(p => p.type === 'channels')
      expect(roomParts.length).toBeGreaterThan(1)
      expect(channelParts.length).toBeGreaterThan(1)
      const allActors = roomParts.flatMap(p => (p.type === 'room' ? p.actors : []))
      const allChannels = channelParts.flatMap(p => (p.type === 'channels' ? p.channels : []))
      expect(new Set(allActors.map(a => a.actorId)).size).toBe(121)
      expect(new Set(allChannels.map(c => c.channelId)).size).toBe(81)
      snap.parts.forEach((part, index) => {
        const bytes = utf8.encode(JSON.stringify({ kind: 'sync.baseline_chunk', atSeq: snap.atSeq, index, part })).byteLength
        expect(bytes).toBeLessThanOrEqual(maxChunkBytes)
      })
    } finally {
      hub.close()
    }
  })

  it('denies resident agents captain privileges, actor.* and wake.ack; denies agents registering agents', () => {
    const { hub, cap, alice, cmd, join, agent } = setup()
    try {
      const bob = join('Bob')
      const aliceAgent = agent(cap.nodeId, alice.actorId, 'a1-fe')
      const pm = hub.upsertResidentAgent({ handle: 'room-pm' as Handle, displayName: 'PM', roleSummary: 'notes' })

      expect(hub.executeResident(pm.actorId, {
        type: 'actor.upsert_agent', handle: 'pm-child' as Handle, displayName: 'child', roleSummary: '',
      })).toMatchObject({ kind: 'err', code: 'FORBIDDEN' })
      expect(hub.executeResident(pm.actorId, {
        type: 'actor.set_enabled', targetActorId: aliceAgent.actorId, enabled: false,
      })).toMatchObject({ kind: 'err', code: 'FORBIDDEN' })
      expect(hub.executeResident(pm.actorId, { type: 'wake.ack', wakeIds: ['wake_x'] }))
        .toMatchObject({ kind: 'err', code: 'FORBIDDEN' })

      // Bob creates a task; neither resident NOR captain's member_agent can delete it; only human captain can
      ackData(cmd(bob.nodeId, bob.actor.actorId, { type: 'task.create', subject: 'Bob task', description: '' }))
      expect(hub.executeResident(pm.actorId, {
        type: 'task.transition', taskId: 'task-1', expectedRevision: 1, transition: { action: 'delete' },
      })).toMatchObject({ kind: 'err', code: 'FORBIDDEN' })
      expect(cmd(cap.nodeId, aliceAgent.actorId, {
        type: 'task.transition', taskId: 'task-1', expectedRevision: 1, transition: { action: 'delete' },
      })).toMatchObject({ kind: 'err', code: 'FORBIDDEN' })
      expect(cmd(cap.nodeId, alice.actorId, {
        type: 'task.transition', taskId: 'task-1', expectedRevision: 1, transition: { action: 'delete' },
      }).kind).toBe('ack')

      // A member agent cannot register further agents OR toggle actor.set_enabled (even on captain's node)
      expect(cmd(cap.nodeId, aliceAgent.actorId, {
        type: 'actor.upsert_agent', handle: 'a1-child' as Handle, displayName: 'child', roleSummary: '',
      })).toMatchObject({ kind: 'err', code: 'FORBIDDEN' })
      expect(cmd(cap.nodeId, aliceAgent.actorId, {
        type: 'actor.set_enabled', targetActorId: pm.actorId, enabled: false,
      })).toMatchObject({ kind: 'err', code: 'FORBIDDEN' })

      // Runtime validation on upsertResidentAgent
      expect(() => hub.upsertResidentAgent({ handle: 'BAD_UPPER' as Handle, displayName: 'x', roleSummary: '' }))
        .toThrow(/Invalid resident handle/)
      expect(() => hub.upsertResidentAgent({ handle: 'ok-pm' as Handle, displayName: '   ', roleSummary: '' }))
        .toThrow(/displayName/)

      // Resident handle collision with an existing member agent
      expect(() => hub.upsertResidentAgent({ handle: 'a1-fe' as Handle, displayName: 'x', roleSummary: '' }))
        .toThrow(/already taken/)
    } finally {
      hub.close()
    }
  })

  it('routes resident wakes through openResidentWakes instead of the captain node resend list', () => {
    const { hub, cap, alice, cmd, agent } = setup()
    try {
      const aliceAgent = agent(cap.nodeId, alice.actorId, 'a1-fe')
      const pm = hub.upsertResidentAgent({ handle: 'room-pm' as Handle, displayName: 'PM', roleSummary: '' })
      ackData(cmd(cap.nodeId, alice.actorId, {
        type: 'message.send', channelId: DEFAULT_GENERAL_CHANNEL_ID, bodyMd: '@room-pm @a1-fe 请整理',
      }))
      const nodeWakes = hub.openWakesFor(cap.nodeId)
      expect(nodeWakes.map(w => w.targetActorId)).toEqual([aliceAgent.actorId])
      const residentWakes = hub.openResidentWakes()
      expect(residentWakes.map(w => w.targetActorId)).toEqual([pm.actorId])

      // Captain node cannot ack a resident wake through its network channel helper,
      // but the Hub-internal ack does
      expect(hub.ackResidentWakes(nodeWakes.map(w => w.wakeId))).toBe(0)
      expect(hub.ackResidentWakes(residentWakes.map(w => w.wakeId))).toBe(1)
      expect(hub.openResidentWakes()).toHaveLength(0)
    } finally {
      hub.close()
    }
  })

  it('isolates throwing onCommitted listeners from the committed command result', () => {
    const errors: unknown[] = []
    const { hub, cap, alice, cmd } = setup({ onListenerError: err => errors.push(err) })
    try {
      const seen: number[] = []
      hub.onCommitted(() => {
        throw new Error('listener boom')
      })
      hub.onCommitted(b => seen.push(...b.events.map(e => e.seq)))
      const res = cmd(cap.nodeId, alice.actorId, { type: 'message.send', channelId: DEFAULT_GENERAL_CHANNEL_ID, bodyMd: 'hi' })
      expect(res.kind).toBe('ack')
      expect(seen).toEqual([1])
      expect(errors).toHaveLength(1)
    } finally {
      hub.close()
    }
  })

  it('persists membership, revocation, tickets, and wakes across reopen', () => {
    const { dir, hub, cap, alice, cmd, join, agent } = setup()
    const bob = join('Bob')
    const carol = join('Carol')
    const bobAgent = agent(bob.nodeId, bob.actor.actorId, 'b1-api')
    ackData(cmd(cap.nodeId, alice.actorId, { type: 'message.send', channelId: DEFAULT_GENERAL_CHANNEL_ID, bodyMd: '@b1-api ping' }))
    const ticket = hub.createTicket({ maxUses: 3 })
    expect(hub.kickNode(carol.nodeId).ok).toBe(true)
    const head = hub.headSeq()
    hub.close()

    const reopened = RoomHub.open(dir, { rateLimits: NO_LIMITS, now: () => 1_760_000_100_000 })
    try {
      expect(reopened.headSeq()).toBe(head)
      expect(reopened.openWakesFor(bob.nodeId).map(w => w.targetActorId)).toEqual([bobAgent.actorId])
      expect(reopened.authenticate({ mode: 'resume', nodeId: bob.nodeId, publicKeyB64: bob.publicKeyB64, displayName: 'Bob' }).kind)
        .toBe('accepted')
      expect(reopened.authenticate({ mode: 'resume', nodeId: carol.nodeId, publicKeyB64: carol.publicKeyB64, displayName: 'Carol' }))
        .toMatchObject({ kind: 'rejected', code: 'NODE_REVOKED' })
      // Same nodeId with a different key can neither resume nor re-join
      const impostor = generateNodeIdentity('Bob2')
      expect(reopened.authenticate({ mode: 'resume', nodeId: bob.nodeId, publicKeyB64: impostor.publicKeyB64, displayName: 'Bob' }))
        .toMatchObject({ kind: 'rejected', code: 'NODE_REVOKED' })
      expect(reopened.authenticate({
        mode: 'join', nodeId: bob.nodeId, publicKeyB64: impostor.publicKeyB64, displayName: 'Bob', ticketId: ticket.ticketId,
      })).toMatchObject({ kind: 'rejected', code: 'NODE_REVOKED' })
      // Ticket created before reopen is still valid
      const dave = generateNodeIdentity('Dave')
      expect(reopened.authenticate({
        mode: 'join', nodeId: dave.nodeId, publicKeyB64: dave.publicKeyB64, displayName: 'Dave', ticketId: ticket.ticketId,
      }).kind).toBe('pairing')
    } finally {
      reopened.close()
    }
  })

  it('projectTaskForModel hides deleted tasks and reports ready only when all deps are completed', () => {
    const { hub, cap, alice, cmd } = setup()
    try {
      const t1 = ackData<{ task: TaskView }>(cmd(cap.nodeId, alice.actorId, { type: 'task.create', subject: 'a', description: '' })).task
      const t2 = ackData<{ task: TaskView }>(cmd(cap.nodeId, alice.actorId, {
        type: 'task.create', subject: 'b', description: '', blockedBy: [t1.taskId],
      })).task
      const actors = new Map([[alice.actorId, alice]])
      const deps = new Map([[t2.taskId, [t1.taskId]]])
      expect(projectTaskForModel(t2, new Map([[t1.taskId, t1], [t2.taskId, t2]]), deps, actors)?.ready).toBe(false)
      const done = { ...t1, status: 'completed' as const }
      expect(projectTaskForModel(t2, new Map([[t1.taskId, done], [t2.taskId, t2]]), deps, actors)?.ready).toBe(true)
      expect(projectTaskForModel({ ...t2, status: 'deleted' }, new Map(), deps, actors)).toBeNull()
    } finally {
      hub.close()
    }
  })
})
