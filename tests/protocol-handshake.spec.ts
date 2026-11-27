import { describe, expect, it } from 'vitest'
import {
  MAX_WIRE_FRAME_BYTES,
  createActorId,
  createRoomId,
  type ActorView,
  type NodeId,
  type RoomId,
} from '../packages/protocol/lib/index.js'
import {
  DIRECTION_CLIENT_TO_HOST,
  DIRECTION_HOST_TO_CLIENT,
  ProtocolCipherError,
  ProtocolHandshakeError,
  SessionCipherPair,
  clientHandshake,
  computePublicKeyFingerprint,
  constantTimeHexEqual,
  deriveRelayJoinToken,
  generateNodeIdentity,
  generatePsk,
  generateSecretToken,
  hostHandshake,
  restoreNodeIdentity,
  sha256Hex,
  type FrameDuplex,
  type HostedRoomSecurity,
} from '../packages/protocol/lib/node.js'

interface DuplexInterceptor {
  onClientToHost?: (packet: Uint8Array, index: number) => Uint8Array | null
  onHostToClient?: (packet: Uint8Array, index: number) => Uint8Array | null
}

function createInMemoryDuplexPair(interceptor: DuplexInterceptor = {}): {
  clientDuplex: FrameDuplex
  hostDuplex: FrameDuplex
  isClosed: () => boolean
} {
  const clientMsgListeners = new Set<(d: Uint8Array) => void>()
  const hostMsgListeners = new Set<(d: Uint8Array) => void>()
  const clientCloseListeners = new Set<(r: string) => void>()
  const hostCloseListeners = new Set<(r: string) => void>()
  let closed = false
  let c2hCount = 0
  let h2cCount = 0

  const closeBoth = (reason: string) => {
    if (closed) return
    closed = true
    queueMicrotask(() => {
      for (const cb of [...clientCloseListeners]) cb(reason)
      for (const cb of [...hostCloseListeners]) cb(reason)
    })
  }

  const clientDuplex: FrameDuplex = {
    send(data) {
      if (closed) return
      const idx = c2hCount++
      const copy = new Uint8Array(data)
      const transformed = interceptor.onClientToHost ? interceptor.onClientToHost(copy, idx) : copy
      if (transformed === null) return
      queueMicrotask(() => {
        if (closed) return
        for (const cb of [...hostMsgListeners]) cb(transformed)
      })
    },
    onMessage(cb) {
      clientMsgListeners.add(cb)
      return () => clientMsgListeners.delete(cb)
    },
    onClose(cb) {
      clientCloseListeners.add(cb)
      return () => clientCloseListeners.delete(cb)
    },
    close: closeBoth,
  }

  const hostDuplex: FrameDuplex = {
    send(data) {
      if (closed) return
      const idx = h2cCount++
      const copy = new Uint8Array(data)
      const transformed = interceptor.onHostToClient ? interceptor.onHostToClient(copy, idx) : copy
      if (transformed === null) return
      queueMicrotask(() => {
        if (closed) return
        for (const cb of [...clientMsgListeners]) cb(transformed)
      })
    },
    onMessage(cb) {
      hostMsgListeners.add(cb)
      return () => hostMsgListeners.delete(cb)
    },
    onClose(cb) {
      hostCloseListeners.add(cb)
      return () => hostCloseListeners.delete(cb)
    },
    close: closeBoth,
  }

  return { clientDuplex, hostDuplex, isClosed: () => closed }
}

function makeSampleActor(nodeId: NodeId, displayName: string): ActorView {
  return {
    actorId: createActorId(),
    nodeId,
    kind: 'human',
    handle: 'bob',
    displayName,
    roleSummary: '',
    capabilities: [],
    enabled: true,
    residentTokensToday: 0,
    budgetDayUtc: '',
    createdAt: Date.now(),
  }
}

describe('M1 Protocol: Node Identity, SessionCipherPair, and E2EE Handshake', () => {
  it('restores valid NodeIdentity, detects key tampering, and derives deterministic HKDF relayJoinToken', () => {
    const id = generateNodeIdentity()
    const restored = restoreNodeIdentity({
      nodeId: id.nodeId,
      publicKeyB64: id.publicKeyB64,
      privateKeyPkcs8B64: id.privateKeyPkcs8B64,
    })
    expect(restored.nodeId).toBe(id.nodeId)
    expect(restored.publicKeyRaw).toEqual(id.publicKeyRaw)

    const other = generateNodeIdentity()
    expect(() =>
      restoreNodeIdentity({
        nodeId: other.nodeId,
        publicKeyB64: id.publicKeyB64,
        privateKeyPkcs8B64: id.privateKeyPkcs8B64,
      }),
    ).toThrow(/nodeId/)
    expect(() =>
      restoreNodeIdentity({
        nodeId: other.nodeId,
        publicKeyB64: other.publicKeyB64,
        privateKeyPkcs8B64: id.privateKeyPkcs8B64,
      }),
    ).toThrow(/privateKey/)

    const roomId = createRoomId()
    const psk = generatePsk()
    const jt1 = deriveRelayJoinToken(psk, roomId)
    const jt2 = deriveRelayJoinToken(psk, roomId)
    const jtOtherRoom = deriveRelayJoinToken(psk, createRoomId())
    expect(jt1).toBe(jt2)
    expect(jt1).not.toBe(jtOtherRoom)
    expect(constantTimeHexEqual(sha256Hex(jt1), sha256Hex(jt2))).toBe(true)
    expect(constantTimeHexEqual(sha256Hex(jt1), sha256Hex(jtOtherRoom))).toBe(false)
  })

  it('enforces strict monotonic counters, direction separation, 256 KiB cap, and key zeroization in SessionCipherPair', () => {
    const k1 = generatePsk()
    const k2 = generatePsk()
    const clientCipher = new SessionCipherPair({
      sendKey: k1,
      recvKey: k2,
      sendDirection: DIRECTION_CLIENT_TO_HOST,
      recvDirection: DIRECTION_HOST_TO_CLIENT,
    })
    const hostCipher = new SessionCipherPair({
      sendKey: k2,
      recvKey: k1,
      sendDirection: DIRECTION_HOST_TO_CLIENT,
      recvDirection: DIRECTION_CLIENT_TO_HOST,
    })

    const p0 = clientCipher.seal(new TextEncoder().encode('frame-0'))
    const p1 = clientCipher.seal(new TextEncoder().encode('frame-1'))
    expect(new TextDecoder().decode(hostCipher.open(p0))).toBe('frame-0')

    // Replay of `p0` must fail with SEQUENCE_MISMATCH and permanently destroy `hostCipher`!
    expect(() => hostCipher.open(p0)).toThrowError(
      expect.objectContaining({ code: 'SEQUENCE_MISMATCH' }),
    )
    expect(hostCipher.isDestroyed).toBe(true)
    expect(() => hostCipher.open(p1)).toThrowError(
      expect.objectContaining({ code: 'CIPHER_DESTROYED' }),
    )

    // Bit-flip tampering must fail with AUTH_TAG_INVALID and destroy cipher
    const hostCipher2 = new SessionCipherPair({
      sendKey: k2,
      recvKey: k1,
      sendDirection: DIRECTION_HOST_TO_CLIENT,
      recvDirection: DIRECTION_CLIENT_TO_HOST,
    })
    const clientCipher2 = new SessionCipherPair({
      sendKey: k1,
      recvKey: k2,
      sendDirection: DIRECTION_CLIENT_TO_HOST,
      recvDirection: DIRECTION_HOST_TO_CLIENT,
    })
    const tampered = clientCipher2.seal(new TextEncoder().encode('secret'))
    tampered[tampered.length - 1] ^= 0xff
    expect(() => hostCipher2.open(tampered)).toThrowError(
      expect.objectContaining({ code: 'AUTH_TAG_INVALID' }),
    )
    expect(hostCipher2.isDestroyed).toBe(true)

    // Oversized plaintext (> 256 KiB - 24B) must throw FRAME_TOO_LARGE
    expect(() => clientCipher2.seal(new Uint8Array(MAX_WIRE_FRAME_BYTES))).toThrowError(
      expect.objectContaining({ code: 'FRAME_TOO_LARGE' }),
    )
  })

  it('completes join handshake with PairingPending + ping/pong + identical 6-digit SAS and streams 1,000 bidirectional frames', async () => {
    const captain = generateNodeIdentity()
    const member = generateNodeIdentity()
    const roomId = createRoomId()
    const psk = generatePsk()
    const captainFp = computePublicKeyFingerprint(captain.publicKeyRaw)
    const doorToken = generateSecretToken()

    const roomSec: HostedRoomSecurity = {
      roomId,
      psk,
      captainPrivateKeyPkcs8: captain.privateKeyPkcs8,
    }

    const { clientDuplex, hostDuplex } = createInMemoryDuplexPair()
    let memberObservedPairingSas: string | undefined
    const hostPongs: number[] = []

    const clientTask = clientHandshake(clientDuplex, {
      mode: 'join',
      roomId,
      psk,
      ticketId: 'tk_valid_01',
      expectedCaptainFingerprint: captainFp,
      identity: member,
      displayName: 'Bob',
      onPairingPending: ({ sas }) => {
        memberObservedPairingSas = sas
      },
    })

    const hostSide = await hostHandshake(hostDuplex, id => (id === roomId ? roomSec : undefined))
    expect(hostSide.roomId).toBe(roomId)
    expect(hostSide.req.mode).toBe('join')
    expect(hostSide.req.nodeId).toBe(member.nodeId)
    expect(hostSide.req.displayName).toBe('Bob')
    expect(hostSide.req.ticketId).toBe('tk_valid_01')
    expect(hostSide.sas).toMatch(/^\d{6}$/)

    // Simulate `PairingPending` + encrypted heartbeat while captain visually checks the 6-digit SAS!
    const offPong = hostSide.channel.onFrame((f) => {
      if (typeof f === 'object' && f !== null && (f as { kind?: unknown }).kind === 'pong') {
        hostPongs.push((f as { ts: number }).ts)
      }
    })
    hostSide.channel.send({ kind: 'auth.pairing', expiresInSec: 180 })
    hostSide.channel.send({ kind: 'ping', ts: 12345 })
    await new Promise(r => setTimeout(r, 15))
    expect(memberObservedPairingSas).toBe(hostSide.sas)
    expect(hostPongs).toEqual([12345])
    offPong()

    // Approve pairing AND immediately send a 200-frame post-auth catchup burst BEFORE client attaches `onFrame`!
    const memberActor = makeSampleActor(member.nodeId, 'Bob')
    hostSide.channel.send({
      kind: 'auth.accepted',
      roomId,
      role: 'member',
      actor: memberActor,
      relayDoorToken: doorToken,
    })
    for (let b = 0; b < 200; b++) {
      hostSide.channel.send({ kind: 'sync.catchup_burst', idx: b })
    }

    const clientSide = await clientTask
    expect(clientSide.sas).toBe(hostSide.sas)
    expect(clientSide.accepted.relayDoorToken).toBe(doorToken)
    expect(clientSide.captainPublicKeyRaw).toEqual(captain.publicKeyRaw)

    // Verify 1,000 frames in each direction (plus all 200 early-queued burst frames!) arrive intact and ordered
    const hostReceived: number[] = []
    const clientReceived: unknown[] = []
    const allDone = Promise.withResolvers<void>()

    hostSide.channel.onFrame((f) => {
      hostReceived.push((f as { seq: number }).seq)
      if (hostReceived.length === 1000 && clientReceived.length === 1200) allDone.resolve()
    })
    clientSide.channel.onFrame((f) => {
      clientReceived.push(f)
      if (hostReceived.length === 1000 && clientReceived.length === 1200) allDone.resolve()
    })

    for (let i = 0; i < 1000; i++) {
      clientSide.channel.send({ kind: 'c2h', seq: i })
      hostSide.channel.send({ kind: 'h2c', seq: i })
    }
    await allDone.promise

    expect(clientReceived[0]).toEqual({ kind: 'sync.catchup_burst', idx: 0 })
    expect(clientReceived[199]).toEqual({ kind: 'sync.catchup_burst', idx: 199 })
    expect(hostReceived[0]).toBe(0)
    expect(hostReceived[999]).toBe(999)
    expect((clientReceived[1199] as { seq: number }).seq).toBe(999)
  })

  it('completes resume handshake using pinned captain Ed25519 public key without PSK', async () => {
    const captain = generateNodeIdentity()
    const member = generateNodeIdentity()
    const roomId = createRoomId()
    const roomSec: HostedRoomSecurity = {
      roomId,
      psk: generatePsk(), // even if rotated later, resume does not mix PSK!
      captainPrivateKeyPkcs8: captain.privateKeyPkcs8,
    }

    const { clientDuplex, hostDuplex } = createInMemoryDuplexPair()
    const clientTask = clientHandshake(clientDuplex, {
      mode: 'resume',
      roomId,
      expectedCaptainPublicKey: captain.publicKeyRaw,
      identity: member,
      displayName: 'Bob',
    })

    const hostSide = await hostHandshake(hostDuplex, id => (id === roomId ? roomSec : undefined))
    expect(hostSide.req.mode).toBe('resume')
    expect(hostSide.sas).toBeUndefined()

    hostSide.channel.send({
      kind: 'auth.accepted',
      roomId,
      role: 'member',
      actor: makeSampleActor(member.nodeId, 'Bob'),
      relayDoorToken: 'door_resumed',
    })

    const clientSide = await clientTask
    expect(clientSide.sas).toBeUndefined()
    expect(clientSide.accepted.relayDoorToken).toBe('door_resumed')
  })

  it('deterministically rejects wrong PSK, MITM captain key, spoofed nodeId, forged signatures, unknown room, AuthRejected, and timeouts', async () => {
    const captain = generateNodeIdentity()
    const imposterCaptain = generateNodeIdentity()
    const member = generateNodeIdentity()
    const victim = generateNodeIdentity()
    const roomId = createRoomId()
    const rightPsk = generatePsk()
    const captainFp = computePublicKeyFingerprint(captain.publicKeyRaw)
    const roomSec: HostedRoomSecurity = {
      roomId,
      psk: rightPsk,
      captainPrivateKeyPkcs8: captain.privateKeyPkcs8,
    }

    // 1. Wrong PSK -> Host decryption fails with DECRYPT_FAILED
    {
      const { clientDuplex, hostDuplex, isClosed } = createInMemoryDuplexPair()
      const cPromise = clientHandshake(clientDuplex, {
        mode: 'join',
        roomId,
        psk: generatePsk(),
        ticketId: 'tk_1',
        expectedCaptainFingerprint: captainFp,
        identity: member,
        displayName: 'Bob',
      })
      const hPromise = hostHandshake(hostDuplex, () => roomSec)
      await expect(hPromise).rejects.toMatchObject({ code: 'DECRYPT_FAILED' })
      await expect(cPromise).rejects.toBeInstanceOf(ProtocolHandshakeError)
      expect(isClosed()).toBe(true)
    }

    // 2. MITM captain in `join` (wrong fingerprint `h`) -> Client rejects BEFORE sending AuthRequest
    {
      const { clientDuplex, hostDuplex } = createInMemoryDuplexPair()
      const mitmSec: HostedRoomSecurity = {
        roomId,
        psk: rightPsk,
        captainPrivateKeyPkcs8: imposterCaptain.privateKeyPkcs8,
      }
      const cPromise = clientHandshake(clientDuplex, {
        mode: 'join',
        roomId,
        psk: rightPsk,
        ticketId: 'tk_1',
        expectedCaptainFingerprint: captainFp,
        identity: member,
        displayName: 'Bob',
      })
      const hPromise = hostHandshake(hostDuplex, () => mitmSec)
      await expect(cPromise).rejects.toMatchObject({ code: 'CAPTAIN_FINGERPRINT_MISMATCH' })
      await expect(hPromise).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' })
    }

    // 3. MITM captain in `resume` (wrong pinned public key)
    {
      const { clientDuplex, hostDuplex } = createInMemoryDuplexPair()
      const mitmSec: HostedRoomSecurity = {
        roomId,
        psk: rightPsk,
        captainPrivateKeyPkcs8: imposterCaptain.privateKeyPkcs8,
      }
      const cPromise = clientHandshake(clientDuplex, {
        mode: 'resume',
        roomId,
        expectedCaptainPublicKey: captain.publicKeyRaw,
        identity: member,
        displayName: 'Bob',
      })
      const hPromise = hostHandshake(hostDuplex, () => mitmSec)
      await expect(cPromise).rejects.toMatchObject({ code: 'CAPTAIN_KEY_MISMATCH' })
      await expect(hPromise).rejects.toMatchObject({ code: 'CONNECTION_CLOSED' })
    }

    // 4. Tampered `ServerHello.hostSigB64` on wire -> Client rejects with INVALID_HOST_SIGNATURE
    {
      const { clientDuplex, hostDuplex } = createInMemoryDuplexPair({
        onHostToClient(pkt, idx) {
          if (idx === 0) {
            const obj = JSON.parse(new TextDecoder().decode(pkt)) as { hostSigB64: string }
            const firstChar = obj.hostSigB64[0] === 'A' ? 'B' : 'A'
            obj.hostSigB64 = firstChar + obj.hostSigB64.slice(1)
            return new TextEncoder().encode(JSON.stringify(obj))
          }
          return pkt
        },
      })
      const cPromise = clientHandshake(clientDuplex, {
        mode: 'join',
        roomId,
        psk: rightPsk,
        ticketId: 'tk_1',
        expectedCaptainFingerprint: captainFp,
        identity: member,
        displayName: 'Bob',
      })
      const hPromise = hostHandshake(hostDuplex, () => roomSec)
      await expect(cPromise).rejects.toMatchObject({ code: 'INVALID_HOST_SIGNATURE' })
      await expect(hPromise).rejects.toBeInstanceOf(ProtocolHandshakeError)
    }

    // 5. Spoofed `nodeId` (valid signature for `member`, claiming `victim.nodeId`) -> Host rejects with NODE_ID_MISMATCH
    {
      const { clientDuplex, hostDuplex } = createInMemoryDuplexPair()
      const forgedIdentity = {
        ...member,
        nodeId: victim.nodeId,
      }
      const cPromise = clientHandshake(clientDuplex, {
        mode: 'join',
        roomId,
        psk: rightPsk,
        ticketId: 'tk_1',
        expectedCaptainFingerprint: captainFp,
        identity: forgedIdentity,
        displayName: 'Mallory',
      })
      const hPromise = hostHandshake(hostDuplex, () => roomSec)
      await expect(hPromise).rejects.toMatchObject({ code: 'NODE_ID_MISMATCH' })
      await expect(cPromise).rejects.toBeInstanceOf(ProtocolHandshakeError)
    }

    // 5b. Valid `nodeId` + `pubKeyB64`, but `AuthRequest.sigB64` signed with a different private key -> INVALID_CLIENT_SIGNATURE
    {
      const { clientDuplex, hostDuplex } = createInMemoryDuplexPair()
      const mismatchedPrivIdentity = {
        ...member,
        privateKeyPkcs8: victim.privateKeyPkcs8,
      }
      const cPromise = clientHandshake(clientDuplex, {
        mode: 'join',
        roomId,
        psk: rightPsk,
        ticketId: 'tk_1',
        expectedCaptainFingerprint: captainFp,
        identity: mismatchedPrivIdentity,
        displayName: 'Bob',
      })
      const hPromise = hostHandshake(hostDuplex, () => roomSec)
      await expect(hPromise).rejects.toMatchObject({ code: 'INVALID_CLIENT_SIGNATURE' })
      await expect(cPromise).rejects.toBeInstanceOf(ProtocolHandshakeError)
    }

    // 6. Unknown `roomId` -> Host closes immediately with UNKNOWN_ROOM
    {
      const { clientDuplex, hostDuplex } = createInMemoryDuplexPair()
      const cPromise = clientHandshake(clientDuplex, {
        mode: 'join',
        roomId: 'room_nonexistent99' as RoomId,
        psk: rightPsk,
        ticketId: 'tk_1',
        expectedCaptainFingerprint: captainFp,
        identity: member,
        displayName: 'Bob',
      })
      const hPromise = hostHandshake(hostDuplex, id => (id === roomId ? roomSec : undefined))
      await expect(hPromise).rejects.toMatchObject({ code: 'UNKNOWN_ROOM' })
      await expect(cPromise).rejects.toBeInstanceOf(ProtocolHandshakeError)
    }

    // 7. Explicit `auth.rejected` (`PAIRING_DENIED`) surfaces exact code to client
    {
      const { clientDuplex, hostDuplex } = createInMemoryDuplexPair()
      const cPromise = clientHandshake(clientDuplex, {
        mode: 'join',
        roomId,
        psk: rightPsk,
        ticketId: 'tk_1',
        expectedCaptainFingerprint: captainFp,
        identity: member,
        displayName: 'Bob',
      })
      const hostSide = await hostHandshake(hostDuplex, () => roomSec)
      hostSide.channel.send({ kind: 'auth.rejected', code: 'PAIRING_DENIED', message: 'SAS mismatch' })
      await expect(cPromise).rejects.toMatchObject({ code: 'PAIRING_DENIED' })
    }

    // 8. Half-open connection timeout on both Host and Client
    {
      const { hostDuplex, isClosed } = createInMemoryDuplexPair()
      await expect(hostHandshake(hostDuplex, () => roomSec, { handshakeTimeoutMs: 60 })).rejects.toMatchObject({
        code: 'HANDSHAKE_TIMEOUT',
      })
      expect(isClosed()).toBe(true)
    }
    {
      const { clientDuplex, isClosed } = createInMemoryDuplexPair({
        onClientToHost: () => null, // drop ClientHello
      })
      await expect(
        clientHandshake(clientDuplex, {
          mode: 'join',
          roomId,
          psk: rightPsk,
          ticketId: 'tk_1',
          expectedCaptainFingerprint: captainFp,
          identity: member,
          displayName: 'Bob',
          handshakeTimeoutMs: 60,
        }),
      ).rejects.toMatchObject({ code: 'HANDSHAKE_TIMEOUT' })
      expect(isClosed()).toBe(true)
    }
  })
})
