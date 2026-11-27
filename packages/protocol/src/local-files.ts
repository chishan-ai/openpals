import { z } from 'zod'
import { NodeIdSchema, RoomIdSchema } from './ids.js'
import { InviteModeSchema, NodeRoleSchema } from './views.js'

const Base64UrlSchema = z.string().regex(/^[A-Za-z0-9_-]+$/).max(4096)

/** `$DSH_HOME/multiplayer/identity.json` (0600, L1 §2). */
export const IdentityFileSchema = z.object({
  v: z.literal(1),
  nodeId: NodeIdSchema,
  publicKeyB64: Base64UrlSchema,
  privateKeyPkcs8B64: Base64UrlSchema,
  createdAt: z.number().int().nonnegative(),
})
export type IdentityFile = z.infer<typeof IdentityFileSchema>

/** One hosted or joined room in `rooms_registry.json` (L1 v6.4 §2). */
export const RoomRegistryEntrySchema = z.object({
  roomId: RoomIdSchema,
  roomName: z.string().min(1).max(120),
  role: NodeRoleSchema,
  mode: InviteModeSchema,
  /** `host[:port]` of the hub-worker (direct/tunnel) or blind relay (relay). */
  authority: z.string().min(1).max(300),
  tls: z.boolean().default(false),
  captainPubKeyB64: Base64UrlSchema,
  relayDoorToken: z.string().min(1).max(128).optional(),
  autoConnect: z.boolean(),
  lastReadSeq: z.number().int().nonnegative(),
  lastHostedAt: z.number().int().nonnegative().optional(),
})
export type RoomRegistryEntry = z.infer<typeof RoomRegistryEntrySchema>

export const RoomRegistryFileSchema = z.object({
  v: z.literal(1),
  rooms: z.array(RoomRegistryEntrySchema),
})
export type RoomRegistryFile = z.infer<typeof RoomRegistryFileSchema>

/** Captain-only `rooms/<roomId>/secrets.json` (0600, L1 §2). */
export const RoomSecretsFileSchema = z.object({
  v: z.literal(1),
  roomId: RoomIdSchema,
  pskB64: Base64UrlSchema,
  relayDoorToken: z.string().min(1).max(128),
  relayHostToken: z.string().min(16).max(128).optional(),
})
export type RoomSecretsFile = z.infer<typeof RoomSecretsFileSchema>
