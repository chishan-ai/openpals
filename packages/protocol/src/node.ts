import { createHash } from 'node:crypto'
import type { NodeId } from './index.js'

/**
 * Derive deterministic NodeId = 'node_' + sha256(publicKey)[0..16 hex].
 * Kept in `/node` subpath so browser bundles never pull `node:crypto` (L2 v3 H4).
 */
export function deriveNodeId(publicKeyBytes: Uint8Array): NodeId {
  const hex = createHash('sha256').update(publicKeyBytes).digest('hex').slice(0, 16)
  return `node_${hex}` as NodeId
}

/**
 * Compute 6-digit numeric SAS pairing code locally from handshake transcript bytes.
 */
export function computeSasCode(transcript: Uint8Array): string {
  const digest = createHash('sha256').update('dshm-sas-v1').update(transcript).digest()
  const num = digest.readUInt32BE(0) % 1_000_000
  return String(num).padStart(6, '0')
}
