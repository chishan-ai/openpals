import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_GENERAL_CHANNEL_ID,
  type ActorId,
  type ActorView,
  type BaselinePart,
  type CommandAction,
  type Handle,
  type NodeId,
  type RoomId,
} from '@dsh-multiplayer/protocol'
import { generateNodeIdentity, generatePsk } from '@dsh-multiplayer/protocol/node'
import { afterEach, describe, expect, it } from 'vitest'
import {
  LocalFileError,
  MirrorBaselineError,
  MirrorSeqGapError,
  MirrorStore,
  RoomHub,
  RoomRegistryStore,
  atomicWriteJson,
  loadOrCreateIdentity,
  readRoomSecrets,
  roomDir,
  writeRoomSecrets,
} from '../packages/host/src/index.js'

const NO_LIMITS = { nodePerSec: 10_000, nodeBurst: 10_000, actorPerSec: 10_000, actorBurst: 10_000 }

describe('M3a local storage & member MirrorStore (T1)', () => {
  const dirs: string[] = []
  const tmp = (prefix: string) => {
    const d = mkdtempSync(join(tmpdir(), prefix))
    dirs.push(d)
    return d
  }
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  function hubWithMember() {
    const cap = generateNodeIdentity()
    const hub = RoomHub.open(tmp('dshm-m3a-hub-'), {
      name: 'Mirror Room',
      captain: { nodeId: cap.nodeId, publicKeyB64: cap.publicKeyB64, displayName: 'Alice', handle: 'alice' as Handle },
      rateLimits: NO_LIMITS,
    })
    const room = hub.baseline().parts.find(p => p.type === 'room')
    if (room?.type !== 'room') throw new Error('no room part')
    const alice = room.actors[0]!
    const bobId = generateNodeIdentity()
    hub.authenticate({
      mode: 'join', nodeId: bobId.nodeId, publicKeyRaw: bobId.publicKeyRaw, publicKeyB64: bobId.publicKeyB64,
      displayName: 'Bob', ticketId: hub.createTicket().ticketId,
    })
    const dec = hub.decidePairing(bobId.nodeId, true)
    if (dec.kind !== 'accepted') throw new Error('pairing failed')
    let n = 0
    const cmd = (nodeId: NodeId, actorId: ActorId, action: CommandAction, causeSeqs?: number[]) => {
      const res = hub.execute(nodeId, { kind: 'cmd', reqId: `q${++n}`, actorId, ...(causeSeqs ? { causeSeqs } : {}), action })
      if (res.kind !== 'ack') throw new Error(JSON.stringify(res))
      return res
    }
    return { hub, cap, alice, bob: { nodeId: bobId.nodeId, actor: dec.actor }, cmd }
  }

  function applyBaseline(mirror: MirrorStore, hub: RoomHub, opts?: { maxChunkBytes?: number }) {
    const snap = hub.baseline(opts)
    snap.parts.forEach((part, index) => mirror.applyBaselineChunk(snap.atSeq, index, part))
    mirror.finishBaseline(snap.atSeq, snap.parts.length)
    return snap
  }

  /** Fold a baseline's parts (possibly split) into canonical sorted collections for comparison. */
  function canonical(parts: BaselinePart[]) {
    const byKey = <T>(items: T[], key: (t: T) => string) => [...new Map(items.map(i => [key(i), i])).values()]
      .sort((a, b) => key(a).localeCompare(key(b)))
    const all = <K extends BaselinePart['type']>(type: K) => parts.filter((p): p is Extract<BaselinePart, { type: K }> => p.type === type)
    return {
      room: all('room')[0]?.room,
      nodes: byKey(all('room').flatMap(p => p.nodes), n => n.nodeId),
      actors: byKey(all('room').flatMap(p => p.actors), a => a.actorId),
      channels: byKey(all('channels').flatMap(p => p.channels), c => c.channelId),
      threads: byKey(all('channels').flatMap(p => p.threads), t => t.threadId),
      messages: byKey(all('messages').flatMap(p => p.messages), m => String(m.seq).padStart(10, '0')),
      tasks: byKey(all('tasks').flatMap(p => p.tasks), t => t.taskId),
      deps: byKey(all('tasks').flatMap(p => p.deps), d => `${d.taskId}>${d.dependsOnTaskId}`),
      docs: byKey(all('memory').flatMap(p => p.docs), d => d.docSlug),
    }
  }

  function mirrorCanonical(m: MirrorStore) {
    const sortBy = <T>(items: T[], key: (t: T) => string) => [...items].sort((a, b) => key(a).localeCompare(key(b)))
    const messages = m.listChannels().flatMap(c => m.listMessages({ channelId: c.channelId, limit: 1_000 }).messages)
    return {
      room: m.getRoom(),
      nodes: sortBy(m.listNodes(), n => n.nodeId),
      actors: sortBy(m.listActors(), a => a.actorId),
      channels: sortBy(m.listChannels(), c => c.channelId),
      threads: sortBy(m.listThreads(), t => t.threadId),
      messages: sortBy(messages, x => String(x.seq).padStart(10, '0')),
      tasks: sortBy(m.listTasks({ includeDeleted: true }), t => t.taskId),
      deps: sortBy(m.listTaskDeps(), d => `${d.taskId}>${d.dependsOnTaskId}`),
      docs: sortBy(m.listMemoryDocs(), d => d.docSlug),
    }
  }

  it('converges to the Hub state via baseline + live events, matching a fresh baseline exactly', () => {
    const { hub, cap, alice, bob, cmd } = hubWithMember()
    const mirror = MirrorStore.open(join(tmp('dshm-m3a-mirror-'), 'rooms', hub.roomMeta.roomId, 'mirror.v1.sqlite'), hub.roomMeta.roomId)
    try {
      // History before the member snapshot
      const first = cmd(cap.nodeId, alice.actorId, { type: 'message.send', channelId: DEFAULT_GENERAL_CHANNEL_ID, bodyMd: '支付退款接口超时排查' })
      cmd(cap.nodeId, alice.actorId, { type: 'task.create', subject: 'base', description: '' })
      applyBaseline(mirror, hub, { maxChunkBytes: 4 * 1024 })
      expect(mirror.lastAppliedSeq).toBe(hub.headSeq())

      // Live events: every DomainEvent type
      const live: Array<{ seq: number; event: Parameters<MirrorStore['applyEvent']>[1] }> = []
      hub.onCommitted(b => live.push(...b.events))
      const firstId = (first.data as { messageId: string }).messageId
      const agent = (cmd(bob.nodeId, bob.actor.actorId, {
        type: 'actor.upsert_agent', handle: 'b1-api' as Handle, displayName: 'b1', roleSummary: 'api',
      }).data as { actor: ActorView }).actor
      cmd(cap.nodeId, alice.actorId, { type: 'channel.create', name: 'api' as Handle, topic: 'API' })
      const reply = cmd(bob.nodeId, bob.actor.actorId, {
        type: 'message.send', channelId: DEFAULT_GENERAL_CHANNEL_ID, replyToMessageId: firstId as never, bodyMd: '@alice 收到',
      })
      const threadId = (reply.data as { threadId: string }).threadId as never
      // Second reply into the EXISTING thread must refresh the mirror's thread.lastMessageAt
      cmd(cap.nodeId, alice.actorId, { type: 'message.send', channelId: DEFAULT_GENERAL_CHANNEL_ID, threadId, bodyMd: 'follow-up' })
      cmd(cap.nodeId, alice.actorId, {
        type: 'thread.set_status', threadId: (reply.data as { threadId: string }).threadId as never, status: 'resolved',
      })
      cmd(cap.nodeId, alice.actorId, { type: 'task.create', subject: 'child', description: '', blockedBy: ['task-1' as never] })
      cmd(bob.nodeId, agent.actorId, { type: 'task.transition', taskId: 'task-1' as never, expectedRevision: 1, transition: { action: 'claim' } })
      cmd(cap.nodeId, alice.actorId, { type: 'memory.write', docSlug: 'conv', expectedRevision: 0, title: 'C', contentMd: 'cents' })
      cmd(cap.nodeId, alice.actorId, { type: 'actor.set_enabled', targetActorId: agent.actorId, enabled: false })
      cmd(cap.nodeId, alice.actorId, {
        type: 'task.transition', taskId: 'task-2' as never, expectedRevision: 1, transition: { action: 'cancel' },
      })
      cmd(cap.nodeId, alice.actorId, {
        type: 'task.transition', taskId: 'task-2' as never, expectedRevision: 2, transition: { action: 'delete' },
      })
      // node.upserted / room.updated are covered by the baseline (pairing happened before the snapshot)
      expect(new Set(live.map(e => e.event.type))).toEqual(new Set(['actor.upserted', 'channel.upserted', 'message.posted', 'thread.upserted', 'task.upserted', 'memory.upserted']))

      const followUp = live.find(e => e.event.type === 'message.posted' && e.event.message.bodyMd === 'follow-up')
      expect(followUp?.event.type === 'message.posted' && followUp.event.thread?.threadId).toBe(threadId)

      for (const e of live) mirror.applyEvent(e.seq, e.event)
      expect(mirror.lastAppliedSeq).toBe(hub.headSeq())
      // `nodes.lastSeenAt` is volatile and intentionally not evented (L1 v6.4 §3.1)
      const stripSeen = <T extends { nodes: Array<{ lastSeenAt: number }> }>(c: T) => ({
        ...c, nodes: c.nodes.map(n => ({ ...n, lastSeenAt: 0 })),
      })
      expect(stripSeen(mirrorCanonical(mirror))).toEqual(stripSeen(canonical(hub.baseline().parts)))

      // Deleted tasks are hidden by default; #general (created first) is ordered before #api
      expect(mirror.listTasks().map(t => t.taskId)).toEqual(['task-1'])
      expect(mirror.listChannels().map(c => c.name)).toEqual(['general', 'api'])
      expect(mirror.getActorByHandle('b1-api')?.enabled).toBe(false)
    } finally {
      mirror.close()
      hub.close()
    }
  })

  it('rejects seq gaps, duplicates, out-of-order or incomplete baselines, and events mid-baseline', () => {
    const { hub, cap, alice, cmd } = hubWithMember()
    const mirror = MirrorStore.open(join(tmp('dshm-m3a-gap-'), 'mirror.v1.sqlite'), hub.roomMeta.roomId)
    try {
      for (let i = 0; i < 30; i++) {
        cmd(cap.nodeId, alice.actorId, { type: 'message.send', channelId: DEFAULT_GENERAL_CHANNEL_ID, bodyMd: `m${i} ${'x'.repeat(300)}` })
      }
      const snap = hub.baseline({ maxChunkBytes: 4 * 1024 })
      expect(snap.parts.length).toBeGreaterThan(3)

      // Seed an initial valid baseline so we can verify interrupted re-sync preserves existing offline data!
      applyBaseline(mirror, hub, { maxChunkBytes: 4 * 1024 })
      const base = hub.headSeq()
      expect(mirror.lastAppliedSeq).toBe(base)
      expect(mirror.listMessages({ channelId: DEFAULT_GENERAL_CHANNEL_ID, limit: 50 }).messages).toHaveLength(30)

      cmd(cap.nodeId, alice.actorId, { type: 'message.send', channelId: DEFAULT_GENERAL_CHANNEL_ID, bodyMd: 'after-base' })
      const snap2 = hub.baseline({ maxChunkBytes: 4 * 1024 })
      expect(snap2.parts.length).toBeGreaterThan(3)

      // Start second baseline and drop mid-way: existing offline messages & `lastAppliedSeq` remain 100% intact!
      mirror.applyBaselineChunk(snap2.atSeq, 0, snap2.parts[0]!)
      expect(() => mirror.applyBaselineChunk(snap2.atSeq, 2, snap2.parts[2]!)).toThrow(MirrorBaselineError)
      expect(() => mirror.finishBaseline(snap2.atSeq, snap2.parts.length)).toThrow(MirrorBaselineError)
      expect(() => mirror.applyEvent(base + 1, { type: 'room.updated', room: hub.roomMeta })).toThrow(MirrorBaselineError)
      expect(mirror.lastAppliedSeq).toBe(base)
      expect(mirror.listMessages({ channelId: DEFAULT_GENERAL_CHANNEL_ID, limit: 50 }).messages).toHaveLength(30)
      mirror.abortBaseline()

      // Restart baseline from index 0 and complete it atomically
      applyBaseline(mirror, hub, { maxChunkBytes: 4 * 1024 })
      const base2 = hub.headSeq()
      expect(mirror.lastAppliedSeq).toBe(base2)

      const live: Array<{ seq: number; event: Parameters<MirrorStore['applyEvent']>[1] }> = []
      hub.onCommitted(b => live.push(...b.events))
      cmd(cap.nodeId, alice.actorId, { type: 'message.send', channelId: DEFAULT_GENERAL_CHANNEL_ID, bodyMd: 'a' })
      cmd(cap.nodeId, alice.actorId, { type: 'message.send', channelId: DEFAULT_GENERAL_CHANNEL_ID, bodyMd: 'b' })

      const gap = (() => {
        try {
          mirror.applyEvent(live[1]!.seq, live[1]!.event)
        } catch (err) {
          return err
        }
      })()
      expect(gap).toBeInstanceOf(MirrorSeqGapError)
      expect(gap).toMatchObject({ expectedSeq: base2 + 1, gotSeq: base2 + 2 })

      mirror.applyEvent(live[0]!.seq, live[0]!.event)
      expect(() => mirror.applyEvent(live[0]!.seq, live[0]!.event)).toThrow(MirrorSeqGapError) // duplicate
      mirror.applyEvent(live[1]!.seq, live[1]!.event)
      expect(mirror.lastAppliedSeq).toBe(base2 + 2)
    } finally {
      mirror.close()
      hub.close()
    }
  })

  it('serves offline reads after reopen: pagination, trigram/LIKE search, unread and mention counts', () => {
    const { hub, cap, alice, bob, cmd } = hubWithMember()
    const path = join(tmp('dshm-m3a-offline-'), 'mirror.v1.sqlite')
    const roomId = hub.roomMeta.roomId
    let mirror = MirrorStore.open(path, roomId)
    try {
      applyBaseline(mirror, hub)
      const live: Array<{ seq: number; event: Parameters<MirrorStore['applyEvent']>[1] }> = []
      hub.onCommitted(b => live.push(...b.events))
      const bodies = [
        '@bob 请排查支付退款接口超时',
        '包含 "quoted" 与 @bob-api 的特殊字符',
        '覆盖率 100% 达成',
        '@bob 第二次提醒',
        'Bob 自己的消息 @bob',
      ]
      bodies.forEach((bodyMd, i) => {
        const sender = i === 4 ? bob : { nodeId: cap.nodeId, actor: alice }
        cmd(sender.nodeId, sender.actor.actorId, { type: 'message.send', channelId: DEFAULT_GENERAL_CHANNEL_ID, bodyMd })
      })
      for (const e of live) mirror.applyEvent(e.seq, e.event)
      const head = mirror.lastAppliedSeq
      mirror.close()

      // Hub goes away; the mirror alone still answers
      hub.close()
      mirror = MirrorStore.open(path, roomId)
      expect(mirror.lastAppliedSeq).toBe(head)
      expect(statSync(path).mode & 0o777).toBe(0o600)

      const page1 = mirror.listMessages({ channelId: DEFAULT_GENERAL_CHANNEL_ID, limit: 2 })
      expect(page1.messages.map(m => m.bodyMd)).toEqual([bodies[3], bodies[4]])
      const page2 = mirror.listMessages({ channelId: DEFAULT_GENERAL_CHANNEL_ID, beforeSeq: page1.nextBeforeSeq!, limit: 10 })
      expect(page2.messages.map(m => m.bodyMd)).toEqual(bodies.slice(0, 3))
      expect(page2.nextBeforeSeq).toBeUndefined()

      expect(mirror.searchMessages({ query: '支付退款', limit: 10 }).messages).toHaveLength(1)
      expect(mirror.searchMessages({ query: '@bob-api', limit: 10 }).messages).toHaveLength(1)
      expect(mirror.searchMessages({ query: '"quoted"', limit: 10 }).messages).toHaveLength(1)
      expect(mirror.searchMessages({ query: '0%', limit: 10 }).messages.map(m => m.bodyMd)).toEqual([bodies[2]])

      // Bob's view: unread excludes his own message; mentions count messages naming @bob
      const bobActors = [bob.actor.actorId]
      expect(mirror.countUnread(0, bobActors)).toBe(4)
      expect(mirror.countMentions(0, ['bob' as Handle], bobActors)).toBe(2)
      // After bodies[2]: bodies[3] mentions @bob; bodies[4] is Bob's own and excluded
      expect(mirror.countMentions(page1.nextBeforeSeq! - 1, ['bob' as Handle], bobActors)).toBe(1)
      expect(mirror.countMentions(page1.nextBeforeSeq!, ['bob' as Handle], bobActors)).toBe(0)
    } finally {
      mirror.close()
    }
  })

  it('refuses to open a mirror belonging to another room', () => {
    const path = join(tmp('dshm-m3a-room-'), 'mirror.v1.sqlite')
    MirrorStore.open(path, 'room_aaaa' as RoomId).close()
    expect(() => MirrorStore.open(path, 'room_bbbb' as RoomId)).toThrow(MirrorBaselineError)
  })

  it('persists identity, registry and secrets atomically with 0700/0600 permissions and rejects bad input', () => {
    const base = join(tmp('dshm-m3a-files-'), 'multiplayer')
    const id1 = loadOrCreateIdentity(base)
    const id2 = loadOrCreateIdentity(base)
    expect(id2.nodeId).toBe(id1.nodeId)
    expect(Buffer.from(id2.privateKeyPkcs8).equals(Buffer.from(id1.privateKeyPkcs8))).toBe(true)
    expect(statSync(base).mode & 0o777).toBe(0o700)
    expect(statSync(join(base, 'identity.json')).mode & 0o777).toBe(0o600)

    const reg = new RoomRegistryStore(base)
    const entry = reg.upsert({
      roomId: 'room_pay' as RoomId,
      roomName: '支付专项',
      role: 'member',
      mode: 'direct',
      authority: '192.168.1.8:3091',
      tls: false,
      captainPubKeyB64: id1.publicKeyB64,
      relayDoorToken: 'door-token-0123456789',
      autoConnect: true,
      lastReadSeq: 0,
    })
    expect(reg.markRead(entry.roomId, 40).lastReadSeq).toBe(40)
    expect(reg.markRead(entry.roomId, 12).lastReadSeq).toBe(40) // never moves backwards
    expect(new RoomRegistryStore(base).get(entry.roomId)).toMatchObject({ lastReadSeq: 40, roomName: '支付专项' })
    expect(statSync(reg.path).mode & 0o777).toBe(0o600)
    expect(() => reg.upsert({ ...entry, roomId: '../../etc' as RoomId })).toThrow()
    expect(reg.remove(entry.roomId)).toBe(true)
    expect(new RoomRegistryStore(base).list()).toEqual([])

    const psk = generatePsk()
    writeRoomSecrets(base, { roomId: 'room_pay' as RoomId, psk, relayDoorToken: 'door-token-0123456789' })
    const secrets = readRoomSecrets(base, 'room_pay' as RoomId)
    expect(Buffer.from(secrets!.psk).equals(Buffer.from(psk))).toBe(true)
    expect(statSync(join(roomDir(base, 'room_pay'), 'secrets.json')).mode & 0o777).toBe(0o600)
    expect(statSync(roomDir(base, 'room_pay')).mode & 0o777).toBe(0o700)
    expect(() => writeRoomSecrets(base, { roomId: 'room_pay' as RoomId, psk: new Uint8Array(16), relayDoorToken: 'door-token-0123456789' }))
      .toThrow(LocalFileError)
    atomicWriteJson(join(roomDir(base, 'room_pay'), 'secrets.json'), {
      v: 1, roomId: 'room_pay', pskB64: 'YWJj', relayDoorToken: 'door-token-0123456789',
    })
    expect(() => readRoomSecrets(base, 'room_pay' as RoomId)).toThrow(LocalFileError)
    expect(() => roomDir(base, '../outside')).toThrow(LocalFileError)
    expect(readRoomSecrets(base, 'room_none' as RoomId)).toBeUndefined()

    // No temp files left behind; corrupt files fail loudly instead of being silently reset
    expect(readdirSync(base).filter(f => f.includes('.tmp-'))).toEqual([])
    writeFileSync(join(base, 'rooms_registry.json'), '{ not json')
    expect(() => new RoomRegistryStore(base)).toThrow(LocalFileError)
    atomicWriteJson(join(base, 'rooms_registry.json'), { v: 1, rooms: [{ roomId: 'room_x' }] })
    expect(() => new RoomRegistryStore(base)).toThrow(LocalFileError)
  })
})
