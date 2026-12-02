import { existsSync, realpathSync } from 'node:fs'
import { join, normalize, resolve } from 'node:path'
import {
  ActorIdSchema,
  HandleSchema,
  RoomIdSchema,
  type ActorId,
  type Handle,
  type LocalAgentBinding,
  type RoomId,
} from '@dsh-multiplayer/protocol'
import { z } from 'zod'
import { LocalFileError, atomicWriteJson, readJsonFile } from './local-files.js'

const PersistedBindingEntrySchema = z.object({
  roomId: RoomIdSchema,
  actorId: ActorIdSchema,
  handle: HandleSchema,
  displayName: z.string().min(1).max(80).optional(),
  roleSummary: z.string().max(500),
  sessionId: z.string().min(1).max(200),
  workspacePath: z.string().min(1).max(1024),
  agentPreset: z.string().min(1).max(120).optional(),
  dailyTokenLimit: z.number().int().positive().optional(),
  tokensUsedToday: z.number().int().nonnegative().default(0),
  budgetDayUtc: z.string().max(16).default(''),
})
export type PersistedAgentBinding = z.infer<typeof PersistedBindingEntrySchema>

const BindingsFileSchema = z.object({
  v: z.literal(1),
  bindings: z.array(PersistedBindingEntrySchema),
})

function canonicalWorkspacePath(rawPath: string): string {
  const abs = resolve(rawPath)
  if (existsSync(abs)) {
    try {
      return realpathSync(abs)
    } catch {
      return normalize(abs)
    }
  }
  return normalize(abs)
}

function bindingKey(roomId: RoomId, actorId: ActorId): string {
  return `${roomId}::${actorId}`
}

/** Deterministic unique reserved `SessionId` per `(roomId, actorId)` (L1 §2, L2 §2.7). */
export function buildReservedRoomSessionId(roomId: RoomId, actorId: ActorId): string {
  return `room_${roomId}_${actorId}`
}

/**
 * `$DSH_HOME/multiplayer/bindings.json` (`0600`, L1 §2):
 * Keyed by `(roomId, actorId)` with mandatory distinct `SessionId`s across keys and
 * live `sharedWorkspace` overlap detection across active bindings.
 */
export class AgentBindingsStore {
  readonly path: string
  private readonly byKey = new Map<string, PersistedAgentBinding>()
  private readonly bySessionId = new Map<string, PersistedAgentBinding>()

  constructor(baseDir: string) {
    this.path = join(baseDir, 'bindings.json')
    const parsed = readJsonFile(this.path, BindingsFileSchema)
    for (const item of parsed?.bindings ?? []) {
      const key = bindingKey(item.roomId, item.actorId)
      const sessionOwner = this.bySessionId.get(item.sessionId)
      if (sessionOwner && bindingKey(sessionOwner.roomId, sessionOwner.actorId) !== key) {
        throw new LocalFileError(
          `Duplicate sessionId "${item.sessionId}" shared across distinct room bindings in ${this.path}`,
        )
      }
      this.byKey.set(key, item)
      this.bySessionId.set(item.sessionId, item)
    }
  }

  get(roomId: RoomId, actorId: ActorId): LocalAgentBinding | undefined {
    const item = this.byKey.get(bindingKey(roomId, actorId))
    if (!item) return undefined
    return this.toPublicView(item, this.computeSharedCanonicalPaths())
  }

  getPersisted(roomId: RoomId, actorId: ActorId): PersistedAgentBinding | undefined {
    return this.byKey.get(bindingKey(roomId, actorId))
  }

  getBySessionId(sessionId: string): PersistedAgentBinding | undefined {
    return this.bySessionId.get(sessionId)
  }

  list(): LocalAgentBinding[] {
    const sharedSet = this.computeSharedCanonicalPaths()
    return [...this.byKey.values()].map(b => this.toPublicView(b, sharedSet))
  }

  listForRoom(roomId: RoomId): LocalAgentBinding[] {
    return this.list().filter(b => b.roomId === roomId)
  }

  upsert(input: {
    roomId: RoomId
    actorId: ActorId
    handle: Handle
    displayName?: string
    roleSummary: string
    sessionId?: string
    workspacePath: string
    agentPreset?: string
    dailyTokenLimit?: number
  }): LocalAgentBinding {
    const key = bindingKey(input.roomId, input.actorId)
    const prev = this.byKey.get(key)
    const sessionId = input.sessionId ?? prev?.sessionId ?? buildReservedRoomSessionId(input.roomId, input.actorId)

    const existingForSession = this.bySessionId.get(sessionId)
    if (existingForSession && bindingKey(existingForSession.roomId, existingForSession.actorId) !== key) {
      throw new LocalFileError(
        `SessionId "${sessionId}" is already bound to (${existingForSession.roomId}, ${existingForSession.actorId})`,
      )
    }

    const validated = PersistedBindingEntrySchema.parse({
      roomId: input.roomId,
      actorId: input.actorId,
      handle: input.handle,
      ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
      roleSummary: input.roleSummary,
      sessionId,
      workspacePath: resolve(input.workspacePath),
      ...(input.agentPreset === undefined ? {} : { agentPreset: input.agentPreset }),
      ...(input.dailyTokenLimit === undefined ? {} : { dailyTokenLimit: input.dailyTokenLimit }),
      tokensUsedToday: prev?.tokensUsedToday ?? 0,
      budgetDayUtc: prev?.budgetDayUtc ?? '',
    })

    if (prev && prev.sessionId !== validated.sessionId) {
      this.bySessionId.delete(prev.sessionId)
    }
    this.byKey.set(key, validated)
    this.bySessionId.set(validated.sessionId, validated)
    this.persist()
    return this.toPublicView(validated, this.computeSharedCanonicalPaths())
  }

  /**
   * Accumulate UTC-day token usage for `(roomId, actorId)` and return updated daily total.
   */
  recordTokenUsage(roomId: RoomId, actorId: ActorId, deltaTokens: number, utcDay: string): number {
    const key = bindingKey(roomId, actorId)
    const cur = this.byKey.get(key)
    if (!cur) return 0
    const base = cur.budgetDayUtc === utcDay ? cur.tokensUsedToday : 0
    const nextTotal = base + Math.max(0, Math.floor(deltaTokens))
    const updated: PersistedAgentBinding = {
      ...cur,
      tokensUsedToday: nextTotal,
      budgetDayUtc: utcDay,
    }
    this.byKey.set(key, updated)
    this.bySessionId.set(updated.sessionId, updated)
    this.persist()
    return nextTotal
  }

  tokensUsedOnDay(roomId: RoomId, actorId: ActorId, utcDay: string): number {
    const cur = this.byKey.get(bindingKey(roomId, actorId))
    if (!cur || cur.budgetDayUtc !== utcDay) return 0
    return cur.tokensUsedToday
  }

  remove(roomId: RoomId, actorId: ActorId): PersistedAgentBinding | undefined {
    const key = bindingKey(roomId, actorId)
    const cur = this.byKey.get(key)
    if (!cur) return undefined
    this.byKey.delete(key)
    this.bySessionId.delete(cur.sessionId)
    this.persist()
    return cur
  }

  removeAllForRoom(roomId: RoomId): PersistedAgentBinding[] {
    const removed: PersistedAgentBinding[] = []
    for (const [key, item] of [...this.byKey.entries()]) {
      if (item.roomId === roomId) {
        this.byKey.delete(key)
        this.bySessionId.delete(item.sessionId)
        removed.push(item)
      }
    }
    if (removed.length > 0) this.persist()
    return removed
  }

  private computeSharedCanonicalPaths(): Set<string> {
    const counts = new Map<string, number>()
    for (const b of this.byKey.values()) {
      const canon = canonicalWorkspacePath(b.workspacePath)
      counts.set(canon, (counts.get(canon) ?? 0) + 1)
    }
    const shared = new Set<string>()
    for (const [canon, cnt] of counts) {
      if (cnt > 1) shared.add(canon)
    }
    return shared
  }

  private toPublicView(
    item: PersistedAgentBinding,
    sharedCanonicalPaths: ReadonlySet<string>,
    nowMs = Date.now(),
  ): LocalAgentBinding {
    const todayUtc = new Date(nowMs).toISOString().slice(0, 10)
    const tokensUsedToday = item.budgetDayUtc === todayUtc ? item.tokensUsedToday : 0
    return {
      roomId: item.roomId,
      actorId: item.actorId,
      handle: item.handle,
      ...(item.displayName === undefined ? {} : { displayName: item.displayName }),
      roleSummary: item.roleSummary,
      sessionId: item.sessionId,
      workspacePath: item.workspacePath,
      ...(item.agentPreset === undefined ? {} : { agentPreset: item.agentPreset }),
      ...(item.dailyTokenLimit === undefined ? {} : { dailyTokenLimit: item.dailyTokenLimit }),
      tokensUsedToday,
      sharedWorkspace: sharedCanonicalPaths.has(canonicalWorkspacePath(item.workspacePath)),
    }
  }

  private persist(): void {
    atomicWriteJson(this.path, {
      v: 1,
      bindings: [...this.byKey.values()],
    })
  }
}
