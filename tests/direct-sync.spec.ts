import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_GENERAL_CHANNEL_ID,
  formatInviteUri,
  parseInviteUri,
  type ActorView,
  type Handle,
  type PushFrame,
  type SyncFrame,
  type WakeView,
} from '@dsh-multiplayer/protocol'
import {
  computePublicKeyFingerprint,
  generatePsk,
  type NodeIdentity,
} from '@dsh-multiplayer/protocol/node'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CaptainRoomNode,
  DirectTransport,
  HubSyncCoordinator,
  HubWorkerSupervisor,
  MemberRoomNode,
  MirrorStore,
  RoomHub,
  RoomRegistryStore,
  loadOrCreateIdentity,
  roomDir,
  writeRoomSecrets,
} from '../packages/host/src/index.js'

const NO_LIMITS = { nodePerSec: 10_000, nodeBurst: 10_000, actorPerSec: 10_000, actorBurst: 10_000 }

async function waitFor(predicate: () => boolean, timeoutMs = 8_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(r => setTimeout(r, 15))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`)
}

interface HostedTestRoom {
  readonly hub: RoomHub
  readonly psk: Uint8Array
  readonly coordinator: HubSyncCoordinator
  readonly captainNode: CaptainRoomNode
  readonly captainActor: ActorView
  createInviteUri: (maxUses?: number) => string
}

describe('M3b Single-File hub-worker, DirectTransport & RoomNode Sync Engine (T2)', () => {
  const tempDirs: string[] = []
  const cleanups: Array<() => Promise<void> | void> = []

  function makeTempDir(prefix: string): string {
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

  function hostRoomOnSupervisor(params: {
    captainBaseDir: string
    captainIdentity: NodeIdentity
    captainRegistry: RoomRegistryStore
    supervisor: HubWorkerSupervisor
    name: string
    retentionLimits?: { maxEvents?: number; maxReceipts?: number; ackedWakeRetentionMs?: number }
  }): HostedTestRoom {
    const { captainBaseDir, captainIdentity, captainRegistry, supervisor, name, retentionLimits } = params
    const tempInitHubDir = makeTempDir('dshm-m3b-hub-')
    const hub = RoomHub.open(tempInitHubDir, {
      name,
      captain: {
        nodeId: captainIdentity.nodeId,
        publicKeyB64: captainIdentity.publicKeyB64,
        displayName: 'Alice',
        handle: 'alice' as Handle,
      },
      rateLimits: NO_LIMITS,
      retentionLimits,
    })
    const roomId = hub.roomMeta.roomId
    const psk = generatePsk()
    writeRoomSecrets(captainBaseDir, {
      roomId,
      psk,
      relayDoorToken: hub.relayDoorToken,
    })
    captainRegistry.upsert({
      roomId,
      roomName: name,
      role: 'captain',
      mode: 'direct',
      authority: supervisor.authority,
      tls: false,
      captainPubKeyB64: captainIdentity.publicKeyB64,
      relayDoorToken: hub.relayDoorToken,
      autoConnect: true,
      lastReadSeq: 0,
      lastHostedAt: Date.now(),
    })

    const coordinator = new HubSyncCoordinator(hub, supervisor, {
      roomId,
      psk,
      captainPrivateKeyPkcs8: captainIdentity.privateKeyPkcs8,
    })
    const captainNode = new CaptainRoomNode({
      hub,
      registry: captainRegistry,
      coordinator,
    })

    cleanups.push(() => {
      captainNode.close()
      coordinator.close()
      hub.close()
    })

    const captainActor = captainNode.view.current.actors.find(a => a.kind === 'human')!
    const fp = computePublicKeyFingerprint(captainIdentity.publicKeyRaw)

    return {
      hub,
      psk,
      coordinator,
      captainNode,
      captainActor,
      createInviteUri: (maxUses = 10) => {
        const ticket = hub.createTicket({ maxUses })
        return formatInviteUri({
          authority: supervisor.authority,
          roomId,
          mode: 'direct',
          ticketId: ticket.ticketId,
          captainKeyFp: fp,
          psk,
          tls: false,
        })
      },
    }
  }

  it('keeps lib/hub-worker.js strictly self-contained (node:* imports only) and blocks wildcard bind by default', async () => {
    const workerUrl = new URL('../packages/host/lib/hub-worker.js', import.meta.url)
    const source = readFileSync(workerUrl, 'utf8')
    const staticImports = [...source.matchAll(/^import\s+(?:.+?\s+from\s+)?["']([^"']+)["']/gm)].map(m => m[1])
    const dynamicImports = [...source.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)].map(m => m[1])
    for (const spec of [...staticImports, ...dynamicImports]) {
      expect(spec?.startsWith('node:')).toBe(true)
    }

    const unsafeWildcard = new HubWorkerSupervisor({ listenHost: '0.0.0.0' })
    await expect(unsafeWildcard.start()).rejects.toThrow(/wildcard bind/)
    const unsafeV6 = new HubWorkerSupervisor({ listenHost: '::' })
    await expect(unsafeV6.start()).rejects.toThrow(/wildcard bind/)
  })

  it('multiplexes two hosted rooms on one hub-worker port, verifies matching 6-digit SAS, syncs ephemerals & badges', async () => {
    const aliceDir = makeTempDir('dshm-alice-')
    const aliceId = loadOrCreateIdentity(aliceDir)
    const aliceReg = new RoomRegistryStore(aliceDir)

    const supervisor = new HubWorkerSupervisor({ listenHost: '127.0.0.1', listenPort: 0 })
    cleanups.push(() => supervisor.close())
    await supervisor.start()

    const roomA = hostRoomOnSupervisor({
      captainBaseDir: aliceDir,
      captainIdentity: aliceId,
      captainRegistry: aliceReg,
      supervisor,
      name: '支付核心组-A',
    })
    const roomB = hostRoomOnSupervisor({
      captainBaseDir: aliceDir,
      captainIdentity: aliceId,
      captainRegistry: aliceReg,
      supervisor,
      name: '风控隔离组-B',
    })

    // Seed a message in Room B to verify strict multi-room isolation on the shared port
    await roomB.captainNode.send(roomB.captainActor.actorId, {
      type: 'message.send',
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      bodyMd: '仅限 B 房间的机密讨论',
    })

    // Bob joins Room A via invite URI
    const bobDir = makeTempDir('dshm-bob-')
    const bobId = loadOrCreateIdentity(bobDir)
    const bobReg = new RoomRegistryStore(bobDir)
    const inviteA = parseInviteUri(roomA.createInviteUri())
    const bobMirror = MirrorStore.open(join(roomDir(bobDir, inviteA.roomId), 'mirror.v1.sqlite'), inviteA.roomId)
    cleanups.push(() => bobMirror.close())

    const bobNode = new MemberRoomNode({
      roomId: inviteA.roomId,
      identity: bobId,
      displayName: 'Bob',
      mirror: bobMirror,
      registry: bobReg,
      transport: new DirectTransport(),
      initialInvite: inviteA,
    })
    cleanups.push(() => bobNode.close())

    // Wait for both sides to enter `waiting_pairing` and verify identical 6-digit SAS code!
    await waitFor(
      () => bobNode.connection.current === 'waiting_pairing' && roomA.captainNode.summary.current.pendingPairings.length === 1,
      5_000,
      'SAS pairing pending on both Alice and Bob',
    )
    const alicePending = roomA.captainNode.summary.current.pendingPairings[0]!
    expect(alicePending.nodeId).toBe(bobId.nodeId)
    expect(alicePending.sas).toMatch(/^\d{6}$/)
    expect(bobNode.summary.current.localSas).toBe(alicePending.sas)

    // Captain Alice approves Bob's pairing
    const decision = roomA.coordinator.decidePairing(bobId.nodeId, true)
    expect(decision.kind).toBe('accepted')

    await waitFor(() => bobNode.connection.current === 'connected', 5_000, 'Bob connected')
    expect(bobNode.view.current.room?.name).toBe('支付核心组-A')
    expect(bobReg.get(inviteA.roomId)).toMatchObject({
      roomId: inviteA.roomId,
      roomName: '支付核心组-A',
      role: 'member',
      autoConnect: true,
      captainPubKeyB64: aliceId.publicKeyB64,
    })
    // Room B data never leaked into Bob's Room A mirror!
    expect(bobMirror.searchMessages({ query: '机密讨论', limit: 10 }).messages).toHaveLength(0)

    // Bob registers `@b1-api` and reports `waiting_local_approval` ephemeral activity
    const bobHuman = bobNode.currentHumanActor!
    const bindRes = await bobNode.send(bobHuman.actorId, {
      type: 'actor.upsert_agent',
      handle: 'b1-api' as Handle,
      displayName: 'Bob API Agent',
      roleSummary: '负责退款接口',
    })
    expect(bindRes.kind).toBe('ack')
    const bobAgent = ((bindRes as Extract<typeof bindRes, { kind: 'ack' }>).data as { actor: ActorView }).actor

    bobNode.sendActivity({
      type: 'agent.activity',
      actorId: bobAgent.actorId,
      phase: 'waiting_local_approval',
      detail: 'edit web/checkout.tsx',
    })

    await waitFor(
      () => roomA.captainNode.view.current.agentActivities.some(
        a => a.actorId === bobAgent.actorId && a.phase === 'waiting_local_approval',
      ),
      5_000,
      'Alice receives Bob agent waiting_local_approval ephemeral',
    )

    // Alice @mentions `@b1-api` -> Bob receives wake AND unread/mention badges increment until `markRead`
    const receivedWakes: WakeView[] = []
    bobNode.onWake(w => receivedWakes.push(w))

    const msgRes = await roomA.captainNode.send(roomA.captainActor.actorId, {
      type: 'message.send',
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      bodyMd: '@b1-api 请排查退款流水幂等锁',
    })
    expect(msgRes.kind).toBe('ack')

    await waitFor(() => receivedWakes.length === 1 && bobNode.summary.current.mentionCount === 1, 5_000, 'Bob wake & mention badge')
    expect(bobNode.summary.current.unreadCount).toBe(1)
    bobNode.markRead(bobMirror.lastAppliedSeq)
    expect(bobNode.summary.current.unreadCount).toBe(0)
    expect(bobNode.summary.current.mentionCount).toBe(0)
  })

  it('catches up 50 missed events incrementally on Ed25519 resume, and falls back to SendingBaseline when pruned', async () => {
    const aliceDir = makeTempDir('dshm-alice-catchup-')
    const aliceId = loadOrCreateIdentity(aliceDir)
    const aliceReg = new RoomRegistryStore(aliceDir)

    const supervisor = new HubWorkerSupervisor({ listenHost: '127.0.0.1', listenPort: 0 })
    cleanups.push(() => supervisor.close())
    await supervisor.start()

    // Retention keeps max 10 events when pruned explicitly
    const room = hostRoomOnSupervisor({
      captainBaseDir: aliceDir,
      captainIdentity: aliceId,
      captainRegistry: aliceReg,
      supervisor,
      name: '重连追赶压测房',
      retentionLimits: { maxEvents: 10, maxReceipts: 100 },
    })

    const bobDir = makeTempDir('dshm-bob-catchup-')
    const bobId = loadOrCreateIdentity(bobDir)
    const bobReg = new RoomRegistryStore(bobDir)
    const invite = parseInviteUri(room.createInviteUri())
    const mirrorPath = join(roomDir(bobDir, invite.roomId), 'mirror.v1.sqlite')
    let bobMirror = MirrorStore.open(mirrorPath, invite.roomId)

    let bobNode = new MemberRoomNode({
      roomId: invite.roomId,
      identity: bobId,
      displayName: 'Bob',
      mirror: bobMirror,
      registry: bobReg,
      transport: new DirectTransport(),
      initialInvite: invite,
    })

    await waitFor(() => room.captainNode.summary.current.pendingPairings.length === 1, 5_000, 'pairing')
    room.coordinator.decidePairing(bobId.nodeId, true)
    await waitFor(() => bobNode.connection.current === 'connected', 5_000, 'initial connect')

    // 1. Disconnect Bob; Alice sends 50 messages without pruning (`event_log` retains all 50)
    bobNode.close()
    bobMirror.close()
    await waitFor(() => !room.hub.getOnlineNodeIds().includes(bobId.nodeId), 5_000, 'Bob marked offline')

    for (let i = 1; i <= 50; i++) {
      const r = await room.captainNode.send(room.captainActor.actorId, {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        bodyMd: `离线期间增量消息 #${i}`,
      })
      expect(r.kind).toBe('ack')
    }
    const headAfter50 = room.hub.headSeq()

    // Reopen Bob WITHOUT `initialInvite` -> authenticates via `resume` and runs incremental `CatchingUp`!
    bobMirror = MirrorStore.open(mirrorPath, invite.roomId)
    const seenSyncFrames: SyncFrame[] = []
    bobNode = new MemberRoomNode({
      roomId: invite.roomId,
      identity: bobId,
      displayName: 'Bob',
      mirror: bobMirror,
      registry: bobReg,
      transport: new DirectTransport(),
    })
    bobNode.subscribeFrames((f) => {
      if (f.kind.startsWith('sync.')) seenSyncFrames.push(f as SyncFrame)
    })

    await waitFor(() => bobNode.connection.current === 'connected', 5_000, 'incremental resume connected')
    expect(bobMirror.lastAppliedSeq).toBe(headAfter50)
    // Must have used pure incremental CatchingUp (zero baseline chunks!)
    expect(seenSyncFrames.some(f => f.kind === 'sync.baseline_chunk')).toBe(false)
    expect(seenSyncFrames.some(f => f.kind === 'sync.catchup_done')).toBe(true)
    expect(bobMirror.listMessages({ channelId: DEFAULT_GENERAL_CHANNEL_ID, limit: 60 }).messages).toHaveLength(50)

    // 2. Disconnect Bob again; Alice sends 25 more messages AND prunes `event_log` to 10 rows -> `lastAppliedSeq < minRetainedSeq`!
    bobNode.close()
    bobMirror.close()

    for (let i = 51; i <= 75; i++) {
      await room.captainNode.send(room.captainActor.actorId, {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        bodyMd: `裁剪后消息 #${i}`,
      })
    }
    room.hub.pruneRetention()
    expect(room.hub.minRetainedSeq()).toBeGreaterThan(headAfter50 + 5)

    bobMirror = MirrorStore.open(mirrorPath, invite.roomId)
    cleanups.push(() => bobMirror.close())
    const baselineSyncFrames: SyncFrame[] = []
    bobNode = new MemberRoomNode({
      roomId: invite.roomId,
      identity: bobId,
      displayName: 'Bob',
      mirror: bobMirror,
      registry: bobReg,
      transport: new DirectTransport(),
    })
    cleanups.push(() => bobNode.close())
    bobNode.subscribeFrames((f) => {
      if (f.kind.startsWith('sync.')) baselineSyncFrames.push(f as SyncFrame)
    })

    await waitFor(() => bobNode.connection.current === 'connected', 5_000, 'baseline fallback connected')
    expect(bobMirror.lastAppliedSeq).toBe(room.hub.headSeq())
    expect(baselineSyncFrames.some(f => f.kind === 'sync.baseline_chunk')).toBe(true)
    expect(baselineSyncFrames.some(f => f.kind === 'sync.baseline_end')).toBe(true)
  })

  it('maintains zero event loss/duplication under concurrent writes across CatchingUp -> Live, handles kick isolation & host_offline', async () => {
    const aliceDir = makeTempDir('dshm-alice-race-')
    const aliceId = loadOrCreateIdentity(aliceDir)
    const aliceReg = new RoomRegistryStore(aliceDir)

    const supervisor = new HubWorkerSupervisor({ listenHost: '127.0.0.1', listenPort: 0 })
    await supervisor.start()

    const room = hostRoomOnSupervisor({
      captainBaseDir: aliceDir,
      captainIdentity: aliceId,
      captainRegistry: aliceReg,
      supervisor,
      name: '并发切换与踢人验证房',
    })

    // Join Bob & Charlie
    const joinPeer = async (name: string) => {
      const dir = makeTempDir(`dshm-${name}-`)
      const id = loadOrCreateIdentity(dir)
      const reg = new RoomRegistryStore(dir)
      const inv = parseInviteUri(room.createInviteUri())
      const mirror = MirrorStore.open(join(roomDir(dir, inv.roomId), 'mirror.v1.sqlite'), inv.roomId)
      const node = new MemberRoomNode({
        roomId: inv.roomId,
        identity: id,
        displayName: name,
        mirror,
        registry: reg,
        transport: new DirectTransport(),
        initialInvite: inv,
        reconnectBaseDelayMs: 60,
      })
      await waitFor(() => room.captainNode.summary.current.pendingPairings.some(p => p.nodeId === id.nodeId), 5_000, `${name} pairing`)
      room.coordinator.decidePairing(id.nodeId, true)
      await waitFor(() => node.connection.current === 'connected', 5_000, `${name} connected`)
      return { dir, id, reg, inv, mirror, node }
    }

    const bob = await joinPeer('Bob')
    const charlie = await joinPeer('Charlie')
    cleanups.push(() => {
      bob.node.close()
      bob.mirror.close()
      charlie.node.close()
      charlie.mirror.close()
    })

    // Charlie binds `@c1-worker`, then disconnects while Alice sends 30 queued messages (including a wake for `@c1-worker`)
    // AND fires 30 concurrent messages every 2ms right as Charlie resumes!
    const bindC = await charlie.node.send(charlie.node.currentHumanActor!.actorId, {
      type: 'actor.upsert_agent',
      handle: 'c1-worker' as Handle,
      displayName: 'Charlie Worker',
      roleSummary: 'Worker',
    })
    expect(bindC.kind).toBe('ack')
    charlie.node.close()

    for (let i = 1; i <= 30; i++) {
      await room.captainNode.send(room.captainActor.actorId, {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        bodyMd: i === 15 ? '@c1-worker 离线唤醒测试消息' : `预积压消息 #${i}`,
      })
    }

    const replayedWakes: WakeView[] = []
    const charlieFrames: Array<SyncFrame | PushFrame> = []
    const charlieResumed = new MemberRoomNode({
      roomId: charlie.inv.roomId,
      identity: charlie.id,
      displayName: 'Charlie',
      mirror: charlie.mirror,
      registry: charlie.reg,
      transport: new DirectTransport(),
      reconnectBaseDelayMs: 60,
    })
    cleanups.push(() => charlieResumed.close())
    charlieResumed.onWake(w => replayedWakes.push(w))
    charlieResumed.subscribeFrames(f => charlieFrames.push(f))

    // Concurrently hammer Captain Hub with 30 live writes across Charlie's CatchingUp -> Live transition!
    for (let i = 31; i <= 60; i++) {
      await room.captainNode.send(room.captainActor.actorId, {
        type: 'message.send',
        channelId: DEFAULT_GENERAL_CHANNEL_ID,
        bodyMd: `并发写入消息 #${i}`,
      })
      await new Promise(r => setTimeout(r, 2))
    }

    await waitFor(
      () => charlieResumed.connection.current === 'connected' && charlie.mirror.lastAppliedSeq === room.hub.headSeq(),
      8_000,
      'Charlie zero-gap convergence under concurrent writes',
    )
    expect(replayedWakes.length).toBeGreaterThanOrEqual(1)
    expect(charlie.mirror.listMessages({ channelId: DEFAULT_GENERAL_CHANNEL_ID, limit: 100 }).messages).toHaveLength(60)

    // Kick Charlie while Bob stays online:
    // - Bob receives `door_token.rotated` in `rooms_registry.json`
    // - Kicked Charlie NEVER receives `newRelayDoorToken` and immediately stops retrying (`idle` + `NODE_REVOKED`)!
    const oldDoorToken = bob.reg.get(bob.inv.roomId)!.relayDoorToken!
    const kickResult = room.coordinator.kickNode(charlie.id.nodeId)
    expect(kickResult.ok).toBe(true)
    expect(kickResult.newRelayDoorToken).not.toBe(oldDoorToken)

    await waitFor(
      () => bob.reg.get(bob.inv.roomId)?.relayDoorToken === kickResult.newRelayDoorToken,
      5_000,
      'Bob receives rotated relayDoorToken',
    )
    await waitFor(
      () => charlieResumed.connection.current === 'idle' && Boolean(charlieResumed.summary.current.lastError?.includes('NODE_REVOKED')),
      5_000,
      'Charlie receives NODE_REVOKED and stops retrying permanently',
    )
    expect(charlie.reg.get(charlie.inv.roomId)?.relayDoorToken).toBe(oldDoorToken)
    expect(charlie.reg.get(charlie.inv.roomId)?.autoConnect).toBe(false)
    const leakedDoorFrame = charlieFrames.some(
      f => f.kind === 'ephemeral' && f.state.type === 'door_token.rotated',
    )
    expect(leakedDoorFrame).toBe(false)

    // Shut down Captain's room & worker -> Bob transitions to `host_offline` while local `MirrorStore` remains readable!
    room.captainNode.close()
    room.coordinator.close()
    await supervisor.close()

    await waitFor(() => bob.node.connection.current === 'host_offline', 5_000, 'Bob enters host_offline')
    expect(bob.mirror.listMessages({ channelId: DEFAULT_GENERAL_CHANNEL_ID, limit: 100 }).messages).toHaveLength(60)
    expect(bob.mirror.searchMessages({ query: '离线唤醒测试', limit: 10 }).messages).toHaveLength(1)
  })
})
