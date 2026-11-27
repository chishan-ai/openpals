import { createCipheriv, createDecipheriv } from 'node:crypto'
import { MAX_WIRE_FRAME_BYTES } from '../events.js'

export const DIRECTION_CLIENT_TO_HOST = 0x0000_0001
export const DIRECTION_HOST_TO_CLIENT = 0x0000_0002

/** 8-byte uint64BE sequence prefix + 16-byte GCM authentication tag. */
export const CIPHER_OVERHEAD_BYTES = 24
const GCM_TAG_BYTES = 16
const MAX_COUNTER = 0xffff_ffff_ffff_fffen

export type CipherErrorCode =
  | 'CIPHER_DESTROYED'
  | 'FRAME_TOO_LARGE'
  | 'MALFORMED_PACKET'
  | 'SEQUENCE_MISMATCH'
  | 'AUTH_TAG_INVALID'
  | 'COUNTER_EXHAUSTED'

export class ProtocolCipherError extends Error {
  override readonly name = 'ProtocolCipherError'

  constructor(
    public readonly code: CipherErrorCode,
    message: string,
  ) {
    super(message)
  }
}

function buildDirectionalNonce(direction: number, seq: bigint): Buffer {
  const nonce = Buffer.allocUnsafe(12)
  nonce.writeUInt32BE(direction >>> 0, 0)
  nonce.writeBigUInt64BE(seq, 4)
  return nonce
}

/**
 * Bidirectional AES-256-GCM session cipher with strictly monotonic 64-bit counters (L1 §4.2):
 * - Wire packet: `[seq: uint64BE (8B)][ciphertext][authTag (16B)]`
 * - 12-byte GCM IV + AAD: `[direction: uint32BE (4B)][seq: uint64BE (8B)]`
 * - Any out-of-order, replayed, oversized, or tampered packet immediately zeroes key material
 *   and permanently poisons the cipher instance.
 */
export class SessionCipherPair {
  private readonly sendKey: Buffer
  private readonly recvKey: Buffer
  private readonly sendDirection: number
  private readonly recvDirection: number
  private sendSeq = 0n
  private recvSeq = 0n
  private destroyed = false

  constructor(opts: {
    sendKey: Uint8Array
    recvKey: Uint8Array
    sendDirection: number
    recvDirection: number
  }) {
    if (opts.sendKey.byteLength !== 32 || opts.recvKey.byteLength !== 32) {
      throw new RangeError('AES-256-GCM session keys must be exactly 32 bytes')
    }
    if (opts.sendDirection === opts.recvDirection) {
      throw new Error('sendDirection and recvDirection must be distinct')
    }
    this.sendKey = Buffer.from(opts.sendKey)
    this.recvKey = Buffer.from(opts.recvKey)
    this.sendDirection = opts.sendDirection
    this.recvDirection = opts.recvDirection
  }

  get isDestroyed(): boolean {
    return this.destroyed
  }

  get nextSendSeq(): bigint {
    return this.sendSeq
  }

  get expectedRecvSeq(): bigint {
    return this.recvSeq
  }

  seal(plaintext: Uint8Array): Uint8Array {
    if (this.destroyed) {
      throw new ProtocolCipherError('CIPHER_DESTROYED', 'Session cipher has been destroyed')
    }
    if (plaintext.byteLength + CIPHER_OVERHEAD_BYTES > MAX_WIRE_FRAME_BYTES) {
      throw new ProtocolCipherError(
        'FRAME_TOO_LARGE',
        `Plaintext + cipher overhead exceeds ${MAX_WIRE_FRAME_BYTES} bytes (${plaintext.byteLength + CIPHER_OVERHEAD_BYTES})`,
      )
    }
    if (this.sendSeq >= MAX_COUNTER) {
      this.destroy()
      throw new ProtocolCipherError('COUNTER_EXHAUSTED', 'AES-GCM 64-bit send counter exhausted')
    }

    const seq = this.sendSeq
    this.sendSeq = seq + 1n
    const nonce = buildDirectionalNonce(this.sendDirection, seq)
    const cipher = createCipheriv('aes-256-gcm', this.sendKey, nonce, { authTagLength: GCM_TAG_BYTES })
    cipher.setAAD(nonce)

    const enc1 = cipher.update(Buffer.from(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength))
    const enc2 = cipher.final()
    const tag = cipher.getAuthTag()

    const out = Buffer.allocUnsafe(8 + enc1.byteLength + enc2.byteLength + GCM_TAG_BYTES)
    out.writeBigUInt64BE(seq, 0)
    enc1.copy(out, 8)
    enc2.copy(out, 8 + enc1.byteLength)
    tag.copy(out, 8 + enc1.byteLength + enc2.byteLength)
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength)
  }

  open(packet: Uint8Array): Uint8Array {
    if (this.destroyed) {
      throw new ProtocolCipherError('CIPHER_DESTROYED', 'Session cipher has been destroyed')
    }
    if (packet.byteLength > MAX_WIRE_FRAME_BYTES) {
      this.destroy()
      throw new ProtocolCipherError(
        'FRAME_TOO_LARGE',
        `Encrypted frame exceeds ${MAX_WIRE_FRAME_BYTES} bytes (${packet.byteLength})`,
      )
    }
    if (packet.byteLength < CIPHER_OVERHEAD_BYTES) {
      this.destroy()
      throw new ProtocolCipherError(
        'MALFORMED_PACKET',
        `Encrypted frame shorter than ${CIPHER_OVERHEAD_BYTES} bytes (${packet.byteLength})`,
      )
    }

    const buf = Buffer.from(packet.buffer, packet.byteOffset, packet.byteLength)
    const wireSeq = buf.readBigUInt64BE(0)
    if (wireSeq !== this.recvSeq) {
      const expected = this.recvSeq
      this.destroy()
      throw new ProtocolCipherError(
        'SEQUENCE_MISMATCH',
        `Out-of-sequence frame: expected seq ${expected}, received ${wireSeq}`,
      )
    }

    const nonce = buildDirectionalNonce(this.recvDirection, wireSeq)
    const ciphertext = buf.subarray(8, buf.byteLength - GCM_TAG_BYTES)
    const authTag = buf.subarray(buf.byteLength - GCM_TAG_BYTES)

    try {
      const decipher = createDecipheriv('aes-256-gcm', this.recvKey, nonce, { authTagLength: GCM_TAG_BYTES })
      decipher.setAAD(nonce)
      decipher.setAuthTag(authTag)
      const dec1 = decipher.update(ciphertext)
      const dec2 = decipher.final()
      this.recvSeq = wireSeq + 1n
      const plain = Buffer.concat([dec1, dec2])
      return new Uint8Array(plain.buffer, plain.byteOffset, plain.byteLength)
    } catch {
      this.destroy()
      throw new ProtocolCipherError('AUTH_TAG_INVALID', 'AES-256-GCM authentication tag verification failed')
    }
  }

  /** Zeroize in-memory symmetric keys immediately. */
  destroy(): void {
    this.sendKey.fill(0)
    this.recvKey.fill(0)
    this.destroyed = true
  }
}
