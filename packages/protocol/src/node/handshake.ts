import {
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'
import { MAX_WIRE_FRAME_BYTES } from '../events.js'
import {
  AuthRequestFrameSchema,
  AuthResponseFrameSchema,
  ClientHelloFrameSchema,
  ServerHelloFrameSchema,
  type ActorView,
  type AuthErrorCode,
  type ClientHelloFrame,
  type HandshakeMode,
  type NodeId,
  type NodeRole,
  type RoomId,
  type ServerHelloFrame,
} from '../index.js'
import { base64UrlToBytes, bytesToBase64Url } from '../invite.js'
import {
  DIRECTION_CLIENT_TO_HOST,
  DIRECTION_HOST_TO_CLIENT,
  SessionCipherPair,
} from './cipher.js'
import {
  X25519_SPKI_PREFIX,
  deriveEd25519PublicKeyFromPrivate,
  signEd25519,
  verifyEd25519,
  verifyNodeIdMatchesPublicKey,
  verifyPublicKeyFingerprint,
  type NodeIdentity,
} from './identity.js'
import { computeSasCode, constantTimeEqualBytes } from './tokens.js'

const ZERO_32 = Buffer.alloc(32, 0)
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000
/** Must exceed max retained `event_log` catchup burst (`10,000` events, L1 §3.3) before `onFrame` attaches. */
const MAX_EARLY_QUEUE_FRAMES = 16_384
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

export type HandshakeErrorCode =
  | AuthErrorCode
  | 'HANDSHAKE_TIMEOUT'
  | 'CONNECTION_CLOSED'
  | 'MALFORMED_HELLO'
  | 'UNKNOWN_ROOM'
  | 'CAPTAIN_FINGERPRINT_MISMATCH'
  | 'CAPTAIN_KEY_MISMATCH'
  | 'INVALID_HOST_SIGNATURE'
  | 'LOW_ORDER_POINT'
  | 'DECRYPT_FAILED'
  | 'MALFORMED_AUTH'
  | 'NODE_ID_MISMATCH'
  | 'INVALID_CLIENT_SIGNATURE'
  | 'MISSING_TICKET'

export class ProtocolHandshakeError extends Error {
  override readonly name = 'ProtocolHandshakeError'

  constructor(
    public readonly code: HandshakeErrorCode,
    message: string,
  ) {
    super(message)
  }
}

/** Bidirectional byte channel; direct WS, tunnel WS, and blind-relay subchannels all implement this (L2 §2.5). */
export interface FrameDuplex {
  send(data: Uint8Array): void
  onMessage(cb: (data: Uint8Array) => void): () => void
  onClose(cb: (reason: string) => void): () => void
  close(reason: string): void
}

/** Post-handshake encrypted JSON frame channel (L2 §2.5). */
export interface SecureChannel {
  send(frame: object): void
  onFrame(cb: (frame: unknown) => void): () => void
  onClose(cb: (reason: string) => void): () => void
  close(reason: string): void
}

/** Captain's per-room security material held in `hub-worker` (L2 §2.4). */
export interface HostedRoomSecurity {
  readonly roomId: RoomId
  readonly psk: Uint8Array
  readonly captainPrivateKeyPkcs8: Uint8Array
  readonly relay?: {
    readonly url: string
    readonly hostToken: string
    readonly joinTokenHash: string
    readonly doorTokenHash: string
  }
}

/** Cryptographically verified member authentication request passed from `hub-worker` to `RoomHub` (L2 §2.3–§2.4). */
export interface VerifiedAuthRequest {
  readonly mode: HandshakeMode
  readonly nodeId: NodeId
  readonly publicKeyRaw: Uint8Array
  readonly publicKeyB64: string
  readonly displayName: string
  readonly ticketId?: string
}

export type ClientHandshakeParams = (
  | {
      readonly mode: 'join'
      readonly roomId: RoomId
      readonly psk: Uint8Array
      readonly ticketId: string
      readonly expectedCaptainFingerprint: string
    }
  | {
      readonly mode: 'resume'
      readonly roomId: RoomId
      readonly expectedCaptainPublicKey: Uint8Array
    }
) & {
  readonly identity: NodeIdentity
  readonly displayName: string
  readonly handshakeTimeoutMs?: number
  /** Invoked when Host places a `join` connection in `PairingPending`; displays 6-digit `sas` to member. */
  readonly onPairingPending?: (info: { sas: string; expiresInSec: number }) => void
}

export interface ClientHandshakeResult {
  readonly channel: SecureChannel
  readonly sas?: string
  readonly captainPublicKeyRaw: Uint8Array
  readonly captainPublicKeyB64: string
  readonly accepted: {
    readonly roomId: RoomId
    readonly role: NodeRole
    readonly actor: ActorView
    readonly relayDoorToken: string
  }
}

export interface HostHandshakeResult {
  readonly roomId: RoomId
  readonly channel: SecureChannel
  readonly req: VerifiedAuthRequest
  readonly sas?: string
}

function hashLengthPrefixed(parts: ReadonlyArray<string | Uint8Array>): Uint8Array {
  const hash = createHash('sha256')
  const lenBuf = Buffer.allocUnsafe(4)
  for (const part of parts) {
    const bytes = typeof part === 'string' ? Buffer.from(part, 'utf8') : Buffer.from(part)
    lenBuf.writeUInt32BE(bytes.byteLength, 0)
    hash.update(lenBuf)
    hash.update(bytes)
  }
  return new Uint8Array(hash.digest())
}

function computeHandshakeTranscript(params: {
  roomId: RoomId
  mode: HandshakeMode
  ephClientRaw: Uint8Array
  nonceClient: Uint8Array
  ephHostRaw: Uint8Array
  nonceHost: Uint8Array
  captainPubRaw: Uint8Array
}): Uint8Array {
  return hashLengthPrefixed([
    'dshm-hs-v1',
    params.roomId,
    params.mode,
    params.ephClientRaw,
    params.nonceClient,
    params.ephHostRaw,
    params.nonceHost,
    params.captainPubRaw,
  ])
}

function computeAuthSignaturePayload(params: {
  transcript: Uint8Array
  mode: HandshakeMode
  nodeId: NodeId
  clientPubRaw: Uint8Array
  displayName: string
  ticketId?: string
}): Uint8Array {
  return hashLengthPrefixed([
    'dshm-auth-v1',
    params.transcript,
    params.mode,
    params.nodeId,
    params.clientPubRaw,
    params.displayName,
    params.ticketId ?? '',
  ])
}

function generateEphemeralX25519() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  const spki = publicKey.export({ format: 'der', type: 'spki' })
  const spkiBuf = Buffer.isBuffer(spki) ? spki : Buffer.from(spki)
  if (
    spkiBuf.byteLength !== 44
    || !spkiBuf.subarray(0, X25519_SPKI_PREFIX.byteLength).equals(X25519_SPKI_PREFIX)
  ) {
    throw new Error('Unexpected X25519 SPKI DER encoding')
  }
  return {
    privateKey,
    publicKeyRaw: new Uint8Array(spkiBuf.subarray(12)),
  }
}

function deriveDirectionalSessionKeys(opts: {
  ephPrivateKey: ReturnType<typeof generateEphemeralX25519>['privateKey']
  peerEphPublicRaw: Uint8Array
  mode: HandshakeMode
  psk?: Uint8Array
  transcript: Uint8Array
}): { kClientToHost: Uint8Array; kHostToClient: Uint8Array } {
  if (opts.peerEphPublicRaw.byteLength !== 32) {
    throw new ProtocolHandshakeError('MALFORMED_HELLO', 'Ephemeral X25519 public key must be 32 bytes')
  }
  let peerKeyObj
  try {
    peerKeyObj = createPublicKey({
      key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(opts.peerEphPublicRaw)]),
      format: 'der',
      type: 'spki',
    })
  } catch {
    throw new ProtocolHandshakeError('MALFORMED_HELLO', 'Invalid X25519 public key encoding')
  }

  const shared = diffieHellman({ privateKey: opts.ephPrivateKey, publicKey: peerKeyObj })
  if (shared.byteLength !== 32 || timingSafeEqual(shared, ZERO_32)) {
    shared.fill(0)
    throw new ProtocolHandshakeError('LOW_ORDER_POINT', 'Rejected low-order X25519 public key')
  }

  let ikm: Buffer
  if (opts.mode === 'join') {
    if (opts.psk === undefined || opts.psk.byteLength !== 32) {
      shared.fill(0)
      throw new ProtocolHandshakeError('MALFORMED_HELLO', 'join mode requires 32-byte PSK')
    }
    ikm = Buffer.concat([shared, Buffer.from(opts.psk)])
  } else {
    ikm = Buffer.from(shared)
  }
  shared.fill(0)

  try {
    const salt = Buffer.from(opts.transcript)
    const c2s = hkdfSync('sha256', ikm, salt, Buffer.from('dshm-c2s-v1', 'utf8'), 32)
    const s2c = hkdfSync('sha256', ikm, salt, Buffer.from('dshm-s2c-v1', 'utf8'), 32)
    return {
      kClientToHost: new Uint8Array(c2s),
      kHostToClient: new Uint8Array(s2c),
    }
  } finally {
    ikm.fill(0)
  }
}

/**
 * Encrypted JSON `SecureChannel` that immediately attaches to `duplex` and buffers early decrypted frames
 * until the first `onFrame` subscriber attaches, preventing handshake-to-sync transition races.
 */
class DuplexSecureChannel implements SecureChannel {
  private readonly frameListeners = new Set<(frame: unknown) => void>()
  private readonly closeListeners = new Set<(reason: string) => void>()
  private readonly earlyQueue: unknown[] = []
  private readonly offDuplexMsg: () => void
  private readonly offDuplexClose: () => void
  private closedReason: string | null = null

  constructor(
    private readonly duplex: FrameDuplex,
    private readonly cipher: SessionCipherPair,
  ) {
    this.offDuplexMsg = duplex.onMessage((packet) => {
      if (this.closedReason !== null) return
      let plainBytes: Uint8Array
      try {
        plainBytes = this.cipher.open(packet)
      } catch (err) {
        this.close(`decrypt_error:${err instanceof Error ? err.message : String(err)}`)
        return
      }
      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(decoder.decode(plainBytes))
      } catch {
        this.close('malformed_json_frame')
        return
      }
      if (this.frameListeners.size === 0) {
        if (this.earlyQueue.length >= MAX_EARLY_QUEUE_FRAMES) {
          this.close('early_queue_overflow')
          return
        }
        this.earlyQueue.push(parsedJson)
        return
      }
      for (const listener of [...this.frameListeners]) {
        listener(parsedJson)
      }
    })

    this.offDuplexClose = duplex.onClose((reason) => {
      this.finalizeClose(reason)
    })
  }

  send(frame: object): void {
    if (this.closedReason !== null) {
      throw new ProtocolHandshakeError('CONNECTION_CLOSED', `SecureChannel closed: ${this.closedReason}`)
    }
    const jsonBytes = encoder.encode(JSON.stringify(frame))
    const encrypted = this.cipher.seal(jsonBytes)
    this.duplex.send(encrypted)
  }

  onFrame(cb: (frame: unknown) => void): () => void {
    this.frameListeners.add(cb)
    if (this.earlyQueue.length > 0) {
      const pending = this.earlyQueue.splice(0)
      for (const item of pending) {
        if (this.closedReason !== null) break
        cb(item)
      }
    }
    return () => {
      this.frameListeners.delete(cb)
    }
  }

  onClose(cb: (reason: string) => void): () => void {
    if (this.closedReason !== null) {
      cb(this.closedReason)
      return () => {}
    }
    this.closeListeners.add(cb)
    return () => {
      this.closeListeners.delete(cb)
    }
  }

  close(reason: string): void {
    if (this.closedReason !== null) return
    this.finalizeClose(reason)
    this.duplex.close(reason)
  }

  private finalizeClose(reason: string): void {
    if (this.closedReason !== null) return
    this.closedReason = reason
    this.earlyQueue.length = 0
    this.cipher.destroy()
    this.offDuplexMsg()
    this.offDuplexClose()
    for (const cb of [...this.closeListeners]) {
      cb(reason)
    }
    this.closeListeners.clear()
  }
}

function readSingleRawPacket(duplex: FrameDuplex, timeoutMs: number): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      offMsg()
      offClose()
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      duplex.close('handshake_timeout')
      reject(new ProtocolHandshakeError('HANDSHAKE_TIMEOUT', `Handshake step timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    const offMsg = duplex.onMessage((data) => {
      if (settled) return
      settled = true
      cleanup()
      if (data.byteLength > MAX_WIRE_FRAME_BYTES) {
        duplex.close('frame_too_large')
        reject(new ProtocolHandshakeError('MALFORMED_HELLO', 'Handshake packet exceeds 256 KiB'))
        return
      }
      resolve(data)
    })

    const offClose = duplex.onClose((reason) => {
      if (settled) return
      settled = true
      cleanup()
      reject(new ProtocolHandshakeError('CONNECTION_CLOSED', `Connection closed during handshake: ${reason}`))
    })
  })
}

/**
 * Execute member-side E2EE handshake (`join` with PSK + SAS or `resume` with pinned captain key, L1 §4.2, L2 §2.5).
 */
export async function clientHandshake(
  duplex: FrameDuplex,
  params: ClientHandshakeParams,
): Promise<ClientHandshakeResult> {
  const timeoutMs = params.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
  const ephClient = generateEphemeralX25519()
  const nonceClient = new Uint8Array(randomBytes(32))

  // Subscribe for `ServerHello` BEFORE sending `ClientHello` so synchronous loopbacks never miss a reply!
  const serverHelloPromise = readSingleRawPacket(duplex, timeoutMs)

  const clientHello: ClientHelloFrame = {
    v: 1,
    roomId: params.roomId,
    mode: params.mode,
    ephPubB64: bytesToBase64Url(ephClient.publicKeyRaw),
    nonceB64: bytesToBase64Url(nonceClient),
  }
  duplex.send(encoder.encode(JSON.stringify(clientHello)))

  const serverHelloBytes = await serverHelloPromise
  let serverHello: ServerHelloFrame
  try {
    serverHello = ServerHelloFrameSchema.parse(JSON.parse(decoder.decode(serverHelloBytes)))
  } catch (err) {
    duplex.close('malformed_server_hello')
    throw new ProtocolHandshakeError('MALFORMED_HELLO', `Invalid ServerHello: ${String(err)}`)
  }

  let ephHostRaw: Uint8Array
  let nonceHost: Uint8Array
  let captainPubRaw: Uint8Array
  let hostSig: Uint8Array
  try {
    ephHostRaw = base64UrlToBytes(serverHello.ephPubB64)
    nonceHost = base64UrlToBytes(serverHello.nonceB64)
    captainPubRaw = base64UrlToBytes(serverHello.captainPubKeyB64)
    hostSig = base64UrlToBytes(serverHello.hostSigB64)
  } catch {
    duplex.close('malformed_server_hello_b64')
    throw new ProtocolHandshakeError('MALFORMED_HELLO', 'Invalid Base64URL field in ServerHello')
  }

  if (ephHostRaw.byteLength !== 32 || nonceHost.byteLength !== 32 || captainPubRaw.byteLength !== 32) {
    duplex.close('invalid_server_hello_lengths')
    throw new ProtocolHandshakeError('MALFORMED_HELLO', 'Invalid key or nonce byte length in ServerHello')
  }

  // Verify captain identity BEFORE deriving session keys!
  if (params.mode === 'join') {
    if (!verifyPublicKeyFingerprint(captainPubRaw, params.expectedCaptainFingerprint)) {
      duplex.close('captain_fp_mismatch')
      throw new ProtocolHandshakeError(
        'CAPTAIN_FINGERPRINT_MISMATCH',
        'Captain Ed25519 public key does not match invite fingerprint h',
      )
    }
  } else {
    if (!constantTimeEqualBytes(captainPubRaw, params.expectedCaptainPublicKey)) {
      duplex.close('captain_key_mismatch')
      throw new ProtocolHandshakeError(
        'CAPTAIN_KEY_MISMATCH',
        'Captain Ed25519 public key does not match pinned room registry key',
      )
    }
  }

  const transcript = computeHandshakeTranscript({
    roomId: params.roomId,
    mode: params.mode,
    ephClientRaw: ephClient.publicKeyRaw,
    nonceClient,
    ephHostRaw,
    nonceHost,
    captainPubRaw,
  })

  if (!verifyEd25519(captainPubRaw, transcript, hostSig)) {
    duplex.close('invalid_host_sig')
    throw new ProtocolHandshakeError('INVALID_HOST_SIGNATURE', 'ServerHello hostSig signature verification failed')
  }

  let keys: { kClientToHost: Uint8Array; kHostToClient: Uint8Array }
  try {
    keys = deriveDirectionalSessionKeys({
      ephPrivateKey: ephClient.privateKey,
      peerEphPublicRaw: ephHostRaw,
      mode: params.mode,
      psk: params.mode === 'join' ? params.psk : undefined,
      transcript,
    })
  } catch (err) {
    duplex.close('key_derivation_failed')
    throw err
  }

  const cipher = new SessionCipherPair({
    sendKey: keys.kClientToHost,
    recvKey: keys.kHostToClient,
    sendDirection: DIRECTION_CLIENT_TO_HOST,
    recvDirection: DIRECTION_HOST_TO_CLIENT,
  })
  keys.kClientToHost.fill(0)
  keys.kHostToClient.fill(0)

  const channel = new DuplexSecureChannel(duplex, cipher)
  const sas = params.mode === 'join' ? computeSasCode(transcript) : undefined

  const displayName = params.displayName.trim()
  if (displayName.length === 0 || displayName.length > 80) {
    duplex.close('invalid_display_name')
    throw new ProtocolHandshakeError('MALFORMED_AUTH', 'displayName must be 1..80 non-whitespace characters')
  }
  const ticketId = params.mode === 'join' ? params.ticketId : undefined
  const authSigPayload = computeAuthSignaturePayload({
    transcript,
    mode: params.mode,
    nodeId: params.identity.nodeId,
    clientPubRaw: params.identity.publicKeyRaw,
    displayName,
    ticketId,
  })
  const authSig = signEd25519(params.identity.privateKeyPkcs8, authSigPayload)

  const accepted = await new Promise<ClientHandshakeResult['accepted']>((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const resetDeadline = (ms: number) => {
      if (timer !== undefined) clearTimeout(timer)
      timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        channel.close('auth_timeout')
        reject(new ProtocolHandshakeError('HANDSHAKE_TIMEOUT', `Timed out waiting for AuthResponse (${ms}ms)`))
      }, ms)
    }

    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer)
      offFrame()
      offClose()
    }

    let pairingPings = 0
    const offFrame = channel.onFrame((rawFrame) => {
      if (settled) return
      // Respond to encrypted keepalive pings while waiting in `PairingPending` (capped at 60, L1 §4.2)!
      if (
        typeof rawFrame === 'object'
        && rawFrame !== null
        && (rawFrame as { kind?: unknown }).kind === 'ping'
        && typeof (rawFrame as { ts?: unknown }).ts === 'number'
      ) {
        if (++pairingPings > 60) {
          settled = true
          cleanup()
          channel.close('excessive_pairing_pings')
          reject(new ProtocolHandshakeError('MALFORMED_AUTH', 'Excessive keepalive pings during pairing'))
          return
        }
        channel.send({ kind: 'pong', ts: (rawFrame as { ts: number }).ts })
        return
      }

      const parsed = AuthResponseFrameSchema.safeParse(rawFrame)
      if (!parsed.success) {
        settled = true
        cleanup()
        channel.close('malformed_auth_response')
        reject(new ProtocolHandshakeError('MALFORMED_AUTH', 'Received invalid AuthResponse frame'))
        return
      }

      const frame = parsed.data
      if (frame.kind === 'auth.pairing') {
        if (sas !== undefined) {
          params.onPairingPending?.({ sas, expiresInSec: frame.expiresInSec })
        }
        resetDeadline((frame.expiresInSec + 10) * 1000)
        return
      }
      if (frame.kind === 'auth.rejected') {
        settled = true
        cleanup()
        channel.close(`auth_rejected:${frame.code}`)
        reject(new ProtocolHandshakeError(frame.code, frame.message ?? `Authentication rejected: ${frame.code}`))
        return
      }
      if (frame.roomId !== params.roomId) {
        settled = true
        cleanup()
        channel.close('room_id_mismatch')
        reject(new ProtocolHandshakeError('MALFORMED_AUTH', 'AuthAccepted roomId does not match requested roomId'))
        return
      }

      settled = true
      cleanup()
      resolve({
        roomId: frame.roomId,
        role: frame.role,
        actor: frame.actor,
        relayDoorToken: frame.relayDoorToken,
      })
    })

    const offClose = channel.onClose((reason) => {
      if (settled) return
      settled = true
      cleanup()
      const isDecryptErr = reason.startsWith('decrypt_error:')
      reject(
        new ProtocolHandshakeError(
          isDecryptErr ? 'DECRYPT_FAILED' : 'CONNECTION_CLOSED',
          `Connection closed before AuthAccepted: ${reason}`,
        ),
      )
    })

    resetDeadline(timeoutMs)
    channel.send({
      kind: 'auth.request',
      nodeId: params.identity.nodeId,
      pubKeyB64: params.identity.publicKeyB64,
      displayName,
      sigB64: bytesToBase64Url(authSig),
      ...(ticketId === undefined ? {} : { ticketId }),
    })
  })

  return {
    channel,
    ...(sas === undefined ? {} : { sas }),
    captainPublicKeyRaw: captainPubRaw,
    captainPublicKeyB64: bytesToBase64Url(captainPubRaw),
    accepted,
  }
}

/**
 * Execute captain-side (`hub-worker`) E2EE handshake, routing by `ClientHello.roomId` and verifying
 * member Ed25519 identity before waking the main thread (L1 §4.2, L2 §2.4–§2.5).
 */
export async function hostHandshake(
  duplex: FrameDuplex,
  rooms: (id: RoomId) => HostedRoomSecurity | undefined,
  opts?: { handshakeTimeoutMs?: number },
): Promise<HostHandshakeResult> {
  const timeoutMs = opts?.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
  const clientHelloBytes = await readSingleRawPacket(duplex, timeoutMs)

  let clientHello: ClientHelloFrame
  try {
    clientHello = ClientHelloFrameSchema.parse(JSON.parse(decoder.decode(clientHelloBytes)))
  } catch (err) {
    duplex.close('malformed_client_hello')
    throw new ProtocolHandshakeError('MALFORMED_HELLO', `Invalid ClientHello: ${String(err)}`)
  }

  const roomSec = rooms(clientHello.roomId)
  if (roomSec === undefined) {
    duplex.close('unknown_room')
    throw new ProtocolHandshakeError('UNKNOWN_ROOM', `Room ${clientHello.roomId} is not hosted on this node`)
  }

  let ephClientRaw: Uint8Array
  let nonceClient: Uint8Array
  try {
    ephClientRaw = base64UrlToBytes(clientHello.ephPubB64)
    nonceClient = base64UrlToBytes(clientHello.nonceB64)
  } catch {
    duplex.close('malformed_client_hello_b64')
    throw new ProtocolHandshakeError('MALFORMED_HELLO', 'Invalid Base64URL field in ClientHello')
  }
  if (ephClientRaw.byteLength !== 32 || nonceClient.byteLength !== 32) {
    duplex.close('invalid_client_hello_lengths')
    throw new ProtocolHandshakeError('MALFORMED_HELLO', 'Invalid key or nonce byte length in ClientHello')
  }

  const captainPubRaw = deriveEd25519PublicKeyFromPrivate(roomSec.captainPrivateKeyPkcs8)
  const ephHost = generateEphemeralX25519()
  const nonceHost = new Uint8Array(randomBytes(32))

  const transcript = computeHandshakeTranscript({
    roomId: clientHello.roomId,
    mode: clientHello.mode,
    ephClientRaw,
    nonceClient,
    ephHostRaw: ephHost.publicKeyRaw,
    nonceHost,
    captainPubRaw,
  })
  const hostSig = signEd25519(roomSec.captainPrivateKeyPkcs8, transcript)

  let keys: { kClientToHost: Uint8Array; kHostToClient: Uint8Array }
  try {
    keys = deriveDirectionalSessionKeys({
      ephPrivateKey: ephHost.privateKey,
      peerEphPublicRaw: ephClientRaw,
      mode: clientHello.mode,
      psk: clientHello.mode === 'join' ? roomSec.psk : undefined,
      transcript,
    })
  } catch (err) {
    duplex.close('key_derivation_failed')
    throw err
  }

  const cipher = new SessionCipherPair({
    sendKey: keys.kHostToClient,
    recvKey: keys.kClientToHost,
    sendDirection: DIRECTION_HOST_TO_CLIENT,
    recvDirection: DIRECTION_CLIENT_TO_HOST,
  })
  keys.kClientToHost.fill(0)
  keys.kHostToClient.fill(0)

  // Install `DuplexSecureChannel` BEFORE sending `ServerHello` so synchronous loopback `AuthRequest` is captured!
  const channel = new DuplexSecureChannel(duplex, cipher)

  const serverHello: ServerHelloFrame = {
    v: 1,
    ephPubB64: bytesToBase64Url(ephHost.publicKeyRaw),
    nonceB64: bytesToBase64Url(nonceHost),
    captainPubKeyB64: bytesToBase64Url(captainPubRaw),
    hostSigB64: bytesToBase64Url(hostSig),
  }
  duplex.send(encoder.encode(JSON.stringify(serverHello)))

  const rawAuthFrame = await new Promise<unknown>((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      offFrame()
      offClose()
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      channel.close('auth_request_timeout')
      reject(new ProtocolHandshakeError('HANDSHAKE_TIMEOUT', `Timed out waiting for AuthRequest (${timeoutMs}ms)`))
    }, timeoutMs)

    const offFrame = channel.onFrame((frame) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(frame)
    })

    const offClose = channel.onClose((reason) => {
      if (settled) return
      settled = true
      cleanup()
      const isDecryptErr = reason.startsWith('decrypt_error:')
      reject(
        new ProtocolHandshakeError(
          isDecryptErr ? 'DECRYPT_FAILED' : 'CONNECTION_CLOSED',
          `Closed waiting for AuthRequest: ${reason}`,
        ),
      )
    })
  })

  const authParsed = AuthRequestFrameSchema.safeParse(rawAuthFrame)
  if (!authParsed.success) {
    channel.close('malformed_auth_request')
    throw new ProtocolHandshakeError('MALFORMED_AUTH', 'Encrypted AuthRequest failed schema validation')
  }
  const auth = authParsed.data

  if (clientHello.mode === 'join' && (auth.ticketId === undefined || auth.ticketId === '')) {
    channel.close('missing_ticket')
    throw new ProtocolHandshakeError('MISSING_TICKET', 'join AuthRequest is missing ticketId')
  }
  if (clientHello.mode === 'resume' && auth.ticketId !== undefined) {
    channel.close('unexpected_ticket_in_resume')
    throw new ProtocolHandshakeError('MALFORMED_AUTH', 'resume AuthRequest must not carry ticketId')
  }

  let clientPubRaw: Uint8Array
  let clientSig: Uint8Array
  try {
    clientPubRaw = base64UrlToBytes(auth.pubKeyB64)
    clientSig = base64UrlToBytes(auth.sigB64)
  } catch {
    channel.close('malformed_auth_b64')
    throw new ProtocolHandshakeError('MALFORMED_AUTH', 'Invalid Base64URL in AuthRequest')
  }
  if (clientPubRaw.byteLength !== 32 || clientSig.byteLength !== 64) {
    channel.close('invalid_auth_key_lengths')
    throw new ProtocolHandshakeError('MALFORMED_AUTH', 'Invalid key or signature length in AuthRequest')
  }

  if (!verifyNodeIdMatchesPublicKey(auth.nodeId, clientPubRaw)) {
    channel.close('node_id_mismatch')
    throw new ProtocolHandshakeError('NODE_ID_MISMATCH', 'AuthRequest nodeId does not match publicKey SHA-256 prefix')
  }

  const expectedSigPayload = computeAuthSignaturePayload({
    transcript,
    mode: clientHello.mode,
    nodeId: auth.nodeId,
    clientPubRaw,
    displayName: auth.displayName,
    ticketId: auth.ticketId,
  })
  if (!verifyEd25519(clientPubRaw, expectedSigPayload, clientSig)) {
    channel.close('invalid_client_sig')
    throw new ProtocolHandshakeError('INVALID_CLIENT_SIGNATURE', 'AuthRequest Ed25519 signature verification failed')
  }

  const sas = clientHello.mode === 'join' ? computeSasCode(transcript) : undefined
  return {
    roomId: clientHello.roomId,
    channel,
    ...(sas === undefined ? {} : { sas }),
    req: {
      mode: clientHello.mode,
      nodeId: auth.nodeId,
      publicKeyRaw: clientPubRaw,
      publicKeyB64: bytesToBase64Url(clientPubRaw),
      displayName: auth.displayName,
      ...(auth.ticketId === undefined ? {} : { ticketId: auth.ticketId }),
    },
  }
}
