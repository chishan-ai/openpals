import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  timingSafeEqual,
  verify,
  type KeyObject,
} from 'node:crypto'
import type { NodeId } from '../ids.js'
import { base64UrlToBytes, bytesToBase64Url } from '../invite.js'

/** RFC 8410 ASN.1 SPKI header for a 32-byte raw Ed25519 public key (OID 1.3.101.112). */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

/** RFC 8410 ASN.1 SPKI header for a 32-byte raw X25519 public key (OID 1.3.101.110). */
export const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')

export interface NodeIdentity {
  readonly nodeId: NodeId
  /** Raw 32-byte Ed25519 public key. */
  readonly publicKeyRaw: Uint8Array
  /** Base64URL-encoded raw 32-byte Ed25519 public key. */
  readonly publicKeyB64: string
  /** PKCS#8 DER-encoded Ed25519 private key. */
  readonly privateKeyPkcs8: Uint8Array
  /** Base64URL-encoded PKCS#8 DER private key (for 0600 local `identity.json` storage). */
  readonly privateKeyPkcs8B64: string
}

/**
 * Derive deterministic `NodeId = 'node_' + sha256(publicKeyRaw)[0..16 hex]` (L1 §1.2).
 */
export function deriveNodeId(publicKeyRaw: Uint8Array): NodeId {
  if (publicKeyRaw.byteLength !== 32) {
    throw new RangeError(`Ed25519 raw public key must be 32 bytes, got ${publicKeyRaw.byteLength}`)
  }
  const hex = createHash('sha256').update(publicKeyRaw).digest('hex').slice(0, 16)
  return `node_${hex}` as NodeId
}

/** Constant-time verification that `nodeId` matches `deriveNodeId(publicKeyRaw)`. */
export function verifyNodeIdMatchesPublicKey(nodeId: string, publicKeyRaw: Uint8Array): boolean {
  if (publicKeyRaw.byteLength !== 32) return false
  const expected = Buffer.from(deriveNodeId(publicKeyRaw), 'utf8')
  const actual = Buffer.from(nodeId, 'utf8')
  if (expected.byteLength !== actual.byteLength) return false
  return timingSafeEqual(expected, actual)
}

/**
 * Compute 128-bit (32 hex chars) fingerprint `h` of captain's Ed25519 public key for `dshm://` invite URIs.
 */
export function computePublicKeyFingerprint(publicKeyRaw: Uint8Array): string {
  if (publicKeyRaw.byteLength !== 32) {
    throw new RangeError(`Ed25519 raw public key must be 32 bytes, got ${publicKeyRaw.byteLength}`)
  }
  return createHash('sha256').update(publicKeyRaw).digest('hex').slice(0, 32)
}

/** Constant-time check of `publicKeyRaw` against an expected hex fingerprint (`16..64` even hex chars). */
export function verifyPublicKeyFingerprint(publicKeyRaw: Uint8Array, expectedFpHex: string): boolean {
  if (publicKeyRaw.byteLength !== 32) return false
  const normalized = expectedFpHex.toLowerCase()
  if (!/^[0-9a-f]{16,64}$/.test(normalized) || normalized.length % 2 !== 0) return false
  const fullHex = createHash('sha256').update(publicKeyRaw).digest('hex')
  const expectedSlice = Buffer.from(fullHex.slice(0, normalized.length), 'utf8')
  const candidate = Buffer.from(normalized, 'utf8')
  return timingSafeEqual(expectedSlice, candidate)
}

export function extractRawEd25519PublicKey(spkiDer: Buffer): Uint8Array {
  if (
    spkiDer.byteLength !== 44
    || !spkiDer.subarray(0, ED25519_SPKI_PREFIX.byteLength).equals(ED25519_SPKI_PREFIX)
  ) {
    throw new Error('Unexpected Ed25519 SPKI DER encoding')
  }
  return new Uint8Array(spkiDer.subarray(12))
}

export function ed25519PublicKeyObjectFromRaw(publicKeyRaw: Uint8Array): KeyObject {
  if (publicKeyRaw.byteLength !== 32) {
    throw new RangeError(`Ed25519 raw public key must be 32 bytes, got ${publicKeyRaw.byteLength}`)
  }
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyRaw)]),
    format: 'der',
    type: 'spki',
  })
}

export function ed25519PrivateKeyObjectFromPkcs8(privateKeyPkcs8: Uint8Array): KeyObject {
  return createPrivateKey({
    key: Buffer.from(privateKeyPkcs8),
    format: 'der',
    type: 'pkcs8',
  })
}

/** Derive raw 32-byte Ed25519 public key from a PKCS#8 DER private key. */
export function deriveEd25519PublicKeyFromPrivate(privateKeyPkcs8: Uint8Array): Uint8Array {
  const privObj = ed25519PrivateKeyObjectFromPkcs8(privateKeyPkcs8)
  const pubObj = createPublicKey(privObj)
  const spki = pubObj.export({ format: 'der', type: 'spki' })
  return extractRawEd25519PublicKey(Buffer.isBuffer(spki) ? spki : Buffer.from(spki))
}

/** Generate a fresh Ed25519 `NodeIdentity`. */
export function generateNodeIdentity(): NodeIdentity {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const spki = publicKey.export({ format: 'der', type: 'spki' })
  const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' })
  const publicKeyRaw = extractRawEd25519PublicKey(Buffer.isBuffer(spki) ? spki : Buffer.from(spki))
  const privateKeyPkcs8 = new Uint8Array(pkcs8)
  return {
    nodeId: deriveNodeId(publicKeyRaw),
    publicKeyRaw,
    publicKeyB64: bytesToBase64Url(publicKeyRaw),
    privateKeyPkcs8,
    privateKeyPkcs8B64: bytesToBase64Url(privateKeyPkcs8),
  }
}

/** Rehydrate a `NodeIdentity` from persisted Base64URL strings and verify keypair consistency. */
export function restoreNodeIdentity(persisted: {
  nodeId: string
  publicKeyB64: string
  privateKeyPkcs8B64: string
}): NodeIdentity {
  const publicKeyRaw = base64UrlToBytes(persisted.publicKeyB64)
  const privateKeyPkcs8 = base64UrlToBytes(persisted.privateKeyPkcs8B64)
  const derivedPub = deriveEd25519PublicKeyFromPrivate(privateKeyPkcs8)
  if (
    derivedPub.byteLength !== publicKeyRaw.byteLength
    || !timingSafeEqual(Buffer.from(derivedPub), Buffer.from(publicKeyRaw))
  ) {
    throw new Error('Corrupted identity: privateKey does not match publicKey')
  }
  if (!verifyNodeIdMatchesPublicKey(persisted.nodeId, publicKeyRaw)) {
    throw new Error('Corrupted identity: nodeId does not match publicKey SHA-256 prefix')
  }
  return {
    nodeId: persisted.nodeId as NodeId,
    publicKeyRaw,
    publicKeyB64: bytesToBase64Url(publicKeyRaw),
    privateKeyPkcs8,
    privateKeyPkcs8B64: bytesToBase64Url(privateKeyPkcs8),
  }
}

/** Produce a 64-byte Ed25519 signature over `payload`. */
export function signEd25519(privateKeyPkcs8: Uint8Array, payload: Uint8Array): Uint8Array {
  const keyObj = ed25519PrivateKeyObjectFromPkcs8(privateKeyPkcs8)
  return new Uint8Array(sign(null, Buffer.from(payload), keyObj))
}

/** Verify a 64-byte Ed25519 signature against raw 32-byte `publicKeyRaw`. */
export function verifyEd25519(
  publicKeyRaw: Uint8Array,
  payload: Uint8Array,
  signature: Uint8Array,
): boolean {
  if (publicKeyRaw.byteLength !== 32 || signature.byteLength !== 64) return false
  try {
    const keyObj = ed25519PublicKeyObjectFromRaw(publicKeyRaw)
    return verify(null, Buffer.from(payload), keyObj, Buffer.from(signature))
  } catch {
    return false
  }
}
