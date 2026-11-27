import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  IdentityFileSchema,
  RoomIdSchema,
  RoomRegistryEntrySchema,
  RoomRegistryFileSchema,
  RoomSecretsFileSchema,
  base64UrlToBytes,
  bytesToBase64Url,
  type RoomId,
  type RoomRegistryEntry,
  type RoomSecretsFile,
} from '@dsh-multiplayer/protocol'
import { generateNodeIdentity, restoreNodeIdentity, type NodeIdentity } from '@dsh-multiplayer/protocol/node'

interface SafeParser<T> {
  safeParse(input: unknown): { success: true; data: T } | { success: false; error: { message: string } }
}

export class LocalFileError extends Error {
  override readonly name = 'LocalFileError'
}

/** Create `dir` (and parents) with `0700`. */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
}

/**
 * Crash-safe JSON write: temp file (`0600`) in the same directory → `fsync` → atomic `rename`.
 * A crash mid-write leaves the previous file intact.
 */
export function atomicWriteJson(path: string, data: unknown): void {
  ensurePrivateDir(dirname(path))
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  const fd = openSync(tmp, 'w', 0o600)
  try {
    writeSync(fd, `${JSON.stringify(data, null, 2)}\n`)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try {
    renameSync(tmp, path)
  } catch (err) {
    rmSync(tmp, { force: true })
    throw err
  }
}

/** Read and validate a JSON file; `undefined` when missing. Corrupt content throws `LocalFileError`. */
export function readJsonFile<T>(path: string, schema: SafeParser<T>): T | undefined {
  if (!existsSync(path)) return undefined
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (err) {
    throw new LocalFileError(`Corrupted JSON in ${path}: ${err instanceof Error ? err.message : String(err)}`)
  }
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    throw new LocalFileError(`Invalid content in ${path}: ${parsed.error.message}`)
  }
  return parsed.data
}

/** Resolve `rooms/<roomId>/` after validating `roomId` (blocks path traversal). */
export function roomDir(baseDir: string, roomId: string): string {
  if (!RoomIdSchema.safeParse(roomId).success) {
    throw new LocalFileError(`Invalid roomId for filesystem path: ${JSON.stringify(roomId)}`)
  }
  return join(baseDir, 'rooms', roomId)
}

/** Load `identity.json`, creating a fresh Ed25519 identity on first run. */
export function loadOrCreateIdentity(baseDir: string, nowMs = Date.now()): NodeIdentity {
  const path = join(baseDir, 'identity.json')
  const existing = readJsonFile(path, IdentityFileSchema)
  if (existing) {
    return restoreNodeIdentity(existing)
  }
  const identity = generateNodeIdentity()
  atomicWriteJson(path, {
    v: 1,
    nodeId: identity.nodeId,
    publicKeyB64: identity.publicKeyB64,
    privateKeyPkcs8B64: identity.privateKeyPkcs8B64,
    createdAt: nowMs,
  })
  return identity
}

/** `rooms_registry.json`: every hosted or joined room on this machine (L1 v6.4 §2). */
export class RoomRegistryStore {
  readonly path: string
  private entries = new Map<RoomId, RoomRegistryEntry>()

  constructor(baseDir: string) {
    this.path = join(baseDir, 'rooms_registry.json')
    const file = readJsonFile(this.path, RoomRegistryFileSchema)
    for (const entry of file?.rooms ?? []) {
      this.entries.set(entry.roomId, entry)
    }
  }

  list(): RoomRegistryEntry[] {
    return [...this.entries.values()]
  }

  get(roomId: RoomId): RoomRegistryEntry | undefined {
    return this.entries.get(roomId)
  }

  upsert(entry: RoomRegistryEntry): RoomRegistryEntry {
    const parsed = RoomRegistryEntrySchema.parse(entry)
    this.entries.set(parsed.roomId, parsed)
    this.persist()
    return parsed
  }

  update(roomId: RoomId, patch: Partial<Omit<RoomRegistryEntry, 'roomId'>>): RoomRegistryEntry {
    const current = this.entries.get(roomId)
    if (!current) throw new LocalFileError(`Room ${roomId} is not in the registry`)
    return this.upsert({ ...current, ...patch, roomId })
  }

  /** Advance the local read cursor monotonically (stale UI acks never move it backwards). */
  markRead(roomId: RoomId, upToSeq: number): RoomRegistryEntry {
    const current = this.entries.get(roomId)
    if (!current) throw new LocalFileError(`Room ${roomId} is not in the registry`)
    if (upToSeq <= current.lastReadSeq) return current
    return this.update(roomId, { lastReadSeq: upToSeq })
  }

  remove(roomId: RoomId): boolean {
    const removed = this.entries.delete(roomId)
    if (removed) this.persist()
    return removed
  }

  private persist(): void {
    atomicWriteJson(this.path, { v: 1, rooms: this.list() })
  }
}

export interface RoomSecrets {
  readonly roomId: RoomId
  readonly psk: Uint8Array
  readonly relayDoorToken: string
  readonly relayHostToken?: string
}

export function writeRoomSecrets(baseDir: string, secrets: RoomSecrets): void {
  const file: RoomSecretsFile = {
    v: 1,
    roomId: secrets.roomId,
    pskB64: bytesToBase64Url(secrets.psk),
    relayDoorToken: secrets.relayDoorToken,
    ...(secrets.relayHostToken === undefined ? {} : { relayHostToken: secrets.relayHostToken }),
  }
  atomicWriteJson(join(roomDir(baseDir, secrets.roomId), 'secrets.json'), RoomSecretsFileSchema.parse(file))
}

export function readRoomSecrets(baseDir: string, roomId: RoomId): RoomSecrets | undefined {
  const file = readJsonFile(join(roomDir(baseDir, roomId), 'secrets.json'), RoomSecretsFileSchema)
  if (!file) return undefined
  if (file.roomId !== roomId) {
    throw new LocalFileError(`secrets.json roomId ${file.roomId} does not match directory ${roomId}`)
  }
  return {
    roomId: file.roomId,
    psk: base64UrlToBytes(file.pskB64),
    relayDoorToken: file.relayDoorToken,
    ...(file.relayHostToken === undefined ? {} : { relayHostToken: file.relayHostToken }),
  }
}
