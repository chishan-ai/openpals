import { createHash, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto'
import type { RoomId } from '../ids.js'
import { bytesToBase64Url } from '../invite.js'

/** Generate a 256-bit (32-byte) room pre-shared key (`#psk`). */
export function generatePsk(): Uint8Array {
  return new Uint8Array(randomBytes(32))
}

/** Generate a 256-bit Base64URL secret token (`hostToken` or `relayDoorToken`, L1 §1.3). */
export function generateSecretToken(): string {
  return bytesToBase64Url(randomBytes(32))
}

/** Compute lowercase 64-char hex SHA-256 digest of a UTF-8 string or byte array. */
export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256')
    .update(typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input))
    .digest('hex')
}

/** Constant-time byte comparison (`false` on length mismatch). */
export function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  return timingSafeEqual(Buffer.from(a.buffer, a.byteOffset, a.byteLength), Buffer.from(b.buffer, b.byteOffset, b.byteLength))
}

/** Constant-time comparison of two hex strings (e.g. SHA-256 token hashes on blind relay). */
export function constantTimeHexEqual(aHex: string, bHex: string): boolean {
  if (aHex.length !== bHex.length || aHex.length === 0 || aHex.length % 2 !== 0) return false
  if (!/^[0-9a-f]+$/i.test(aHex) || !/^[0-9a-f]+$/i.test(bHex)) return false
  const bufA = Buffer.from(aHex.toLowerCase(), 'hex')
  const bufB = Buffer.from(bHex.toLowerCase(), 'hex')
  return timingSafeEqual(bufA, bufB)
}

/**
 * Derive newcomer blind-relay admission token (L1 §1.3):
 * `relayJoinToken = Base64URL(HKDF-SHA256(ikm = psk, salt = roomId, info = "dshm-relay-join-v1", 32))`
 */
export function deriveRelayJoinToken(psk: Uint8Array, roomId: RoomId): string {
  if (psk.byteLength !== 32) {
    throw new RangeError(`PSK must be 32 bytes, got ${psk.byteLength}`)
  }
  const derived = hkdfSync(
    'sha256',
    Buffer.from(psk),
    Buffer.from(roomId, 'utf8'),
    Buffer.from('dshm-relay-join-v1', 'utf8'),
    32,
  )
  return bytesToBase64Url(new Uint8Array(derived))
}

/**
 * Compute 6-digit numeric SAS pairing code locally from 32-byte handshake transcript hash (L1 §4.2).
 */
export function computeSasCode(transcript: Uint8Array): string {
  const digest = createHash('sha256').update('dshm-sas-v1').update(Buffer.from(transcript)).digest()
  const num = digest.readUInt32BE(0) % 1_000_000
  return String(num).padStart(6, '0')
}
