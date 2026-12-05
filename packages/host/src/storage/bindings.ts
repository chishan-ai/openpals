import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, normalize, resolve } from 'node:path'
import {
  ActorIdSchema,
  AgentAvatarSpecSchema,
  AgentSecurityModeSchema,
  AgentWakeStrategySchema,
  HandleSchema,
  RepoKeySchema,
  RoomIdSchema,
  SkillIdSchema,
  type ActorId,
  type AgentAvatarSpec,
  type AgentSecurityMode,
  type AgentWakeStrategy,
  type Handle,
  type LocalAgentBinding,
  type RepoKey,
  type RoomId,
  type SkillId,
} from 'openpals-protocol'
import { z } from 'zod'
import { LocalFileError, atomicWriteJson, readJsonFile } from './local-files.js'

const PersistedBindingEntrySchema = z.object({
  roomId: RoomIdSchema,
  actorId: ActorIdSchema,
  handle: HandleSchema,
  displayName: z.string().min(1).max(80).optional(),
  roleSummary: z.string().max(500),
  sessionId: z.string().min(1).max(200),
  workspacePath: z.string().min(1).max(1024).optional(),
  agentPreset: z.string().min(1).max(120).optional(),
  allowedRepoKeys: z.array(RepoKeySchema).optional(),
  memoryFilePath: z.string().min(1).max(1024).optional(),
  dailyTokenLimit: z.number().int().positive().optional(),
  tokensUsedToday: z.number().int().nonnegative().default(0),
  budgetDayUtc: z.string().max(16).default(''),
  avatar: AgentAvatarSpecSchema.optional(),
  starterPrompts: z.array(z.string().min(1).max(200)).max(6).optional(),
  customInstructions: z.string().max(4_000).optional(),
  securityMode: AgentSecurityModeSchema.optional(),
  wakeStrategy: AgentWakeStrategySchema.optional(),
  enabledSkillIds: z.array(SkillIdSchema).max(64).optional(),
  publishedSkillIds: z.array(SkillIdSchema).max(20).optional(),
  disabledTools: z.array(z.string().min(1).max(120)).max(64).optional(),
})
export type PersistedAgentBinding = z.infer<typeof PersistedBindingEntrySchema>

const BindingsFileSchema = z.object({
  v: z.union([z.literal(1), z.literal(2)]),
  bindings: z.array(PersistedBindingEntrySchema),
})

export function canonicalWorkspacePath(rawPath: string): string {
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
 * `$DSH_HOME/openpals/bindings.json` (`0600`, L1 §2):
 * Keyed by `(roomId, actorId)` with mandatory distinct `SessionId`s across keys and
 * live `sharedWorkspace` overlap detection across active bindings.
 */
export class AgentBindingsStore {
  readonly path: string
  readonly baseDir: string
  private readonly byKey = new Map<string, PersistedAgentBinding>()
  private readonly bySessionId = new Map<string, PersistedAgentBinding>()
  private autoWorktreeChecker?: (roomId: RoomId, canonicalPath: string) => boolean

  setAutoWorktreeChecker(fn: (roomId: RoomId, canonicalPath: string) => boolean): void {
    this.autoWorktreeChecker = fn
  }

  ensureAgentDir(roomId: RoomId, actorId: ActorId): string {
    const dir = join(this.baseDir, 'agents', roomId, actorId)
    if (!existsSync(dir)) {
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
      } catch {
        // ignore fs error
      }
    }
    return dir
  }

  constructor(baseDir: string) {
    this.baseDir = baseDir
    this.path = join(baseDir, 'bindings.json')
    const parsed = readJsonFile(this.path, BindingsFileSchema)
    let migrated = parsed?.v === 1
    for (const rawItem of parsed?.bindings ?? []) {
      const item: PersistedAgentBinding = rawItem.memoryFilePath
        ? rawItem
        : { ...rawItem, memoryFilePath: this.defaultMemoryFilePath(rawItem.roomId, rawItem.actorId) }
      if (!rawItem.memoryFilePath) migrated = true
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
    if (migrated && this.byKey.size > 0) {
      this.persist()
    }
  }

  defaultMemoryFilePath(roomId: RoomId, actorId: ActorId): string {
    return join(this.baseDir, 'agents', roomId, actorId, 'MEMORY.md')
  }

  readMemory(roomId: RoomId, actorId: ActorId): string {
    const item = this.byKey.get(bindingKey(roomId, actorId))
    const filePath = item?.memoryFilePath ?? this.defaultMemoryFilePath(roomId, actorId)
    if (!existsSync(filePath)) return ''
    try {
      return readFileSync(filePath, 'utf8').slice(0, 16_384).trim()
    } catch {
      return ''
    }
  }

  writeMemory(roomId: RoomId, actorId: ActorId, contentMd: string): { memoryContent: string; memoryBytes: number } {
    const item = this.byKey.get(bindingKey(roomId, actorId))
    const filePath = item?.memoryFilePath ?? this.defaultMemoryFilePath(roomId, actorId)
    const trimmed = contentMd.slice(0, 16_384)
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
    writeFileSync(filePath, trimmed, { encoding: 'utf8', mode: 0o600 })
    return {
      memoryContent: trimmed,
      memoryBytes: Buffer.byteLength(trimmed, 'utf8'),
    }
  }

  ensureMemoryFile(roomId: RoomId, actorId: ActorId, handle?: string): string {
    const item = this.byKey.get(bindingKey(roomId, actorId))
    const filePath = item?.memoryFilePath ?? this.defaultMemoryFilePath(roomId, actorId)
    if (!existsSync(filePath)) {
      try {
        mkdirSync(dirname(filePath), { recursive: true })
        writeFileSync(
          filePath,
          `# Local Agent Memory (@${handle ?? item?.handle ?? actorId})\n\n<!-- Persistent notes preserved across session resets -->\n`,
          { encoding: 'utf8', mode: 0o600 },
        )
      } catch {
        // ignore fs error
      }
    }
    return filePath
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
    workspacePath?: string
    allowedRepoKeys?: RepoKey[]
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

    const trimmedWorkspace = input.workspacePath?.trim()
    const resolvedWorkspace = trimmedWorkspace ? resolve(trimmedWorkspace) : undefined
    const validated = PersistedBindingEntrySchema.parse({
      roomId: input.roomId,
      actorId: input.actorId,
      handle: input.handle,
      ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
      roleSummary: input.roleSummary,
      sessionId,
      ...(resolvedWorkspace === undefined ? {} : { workspacePath: resolvedWorkspace }),
      ...(input.allowedRepoKeys === undefined ? {} : { allowedRepoKeys: input.allowedRepoKeys }),
      memoryFilePath: prev?.memoryFilePath ?? this.defaultMemoryFilePath(input.roomId, input.actorId),
      ...(input.agentPreset === undefined ? {} : { agentPreset: input.agentPreset }),
      ...(input.dailyTokenLimit === undefined ? {} : { dailyTokenLimit: input.dailyTokenLimit }),
      tokensUsedToday: prev?.tokensUsedToday ?? 0,
      budgetDayUtc: prev?.budgetDayUtc ?? '',
      ...(prev?.avatar === undefined ? {} : { avatar: prev.avatar }),
      ...(prev?.starterPrompts === undefined ? {} : { starterPrompts: prev.starterPrompts }),
      ...(prev?.customInstructions === undefined ? {} : { customInstructions: prev.customInstructions }),
      ...(prev?.securityMode === undefined ? {} : { securityMode: prev.securityMode }),
      ...(prev?.wakeStrategy === undefined ? {} : { wakeStrategy: prev.wakeStrategy }),
      ...(prev?.enabledSkillIds === undefined ? {} : { enabledSkillIds: prev.enabledSkillIds }),
      ...(prev?.publishedSkillIds === undefined ? {} : { publishedSkillIds: prev.publishedSkillIds }),
      ...(prev?.disabledTools === undefined ? {} : { disabledTools: prev.disabledTools }),
    })

    if (prev && prev.sessionId !== validated.sessionId) {
      this.bySessionId.delete(prev.sessionId)
    }
    this.byKey.set(key, validated)
    this.bySessionId.set(validated.sessionId, validated)
    this.ensureMemoryFile(validated.roomId, validated.actorId, validated.handle)
    this.persist()
    return this.toPublicView(validated, this.computeSharedCanonicalPaths())
  }

  /** Apply partial detail-page config updates atomically to an existing local binding. */
  updateConfig(
    roomId: RoomId,
    actorId: ActorId,
    patch: {
      displayName?: string
      roleSummary?: string
      avatar?: AgentAvatarSpec | null
      starterPrompts?: string[]
      customInstructions?: string
      agentPreset?: string | null
      allowedRepoKeys?: RepoKey[] | null
      securityMode?: AgentSecurityMode
      wakeStrategy?: AgentWakeStrategy
      dailyTokenLimit?: number | null
      enabledSkillIds?: SkillId[]
      publishedSkillIds?: SkillId[]
      disabledTools?: string[]
    },
  ): LocalAgentBinding | undefined {
    const key = bindingKey(roomId, actorId)
    const cur = this.byKey.get(key)
    if (!cur) return undefined

    const next: PersistedAgentBinding = {
      ...cur,
      ...(patch.displayName === undefined ? {} : { displayName: patch.displayName }),
      ...(patch.roleSummary === undefined ? {} : { roleSummary: patch.roleSummary }),
      ...(patch.starterPrompts === undefined ? {} : { starterPrompts: patch.starterPrompts }),
      ...(patch.customInstructions === undefined ? {} : { customInstructions: patch.customInstructions }),
      ...(patch.securityMode === undefined ? {} : { securityMode: patch.securityMode }),
      ...(patch.wakeStrategy === undefined ? {} : { wakeStrategy: patch.wakeStrategy }),
      ...(patch.enabledSkillIds === undefined ? {} : { enabledSkillIds: patch.enabledSkillIds }),
      ...(patch.publishedSkillIds === undefined ? {} : { publishedSkillIds: patch.publishedSkillIds }),
      ...(patch.disabledTools === undefined ? {} : { disabledTools: patch.disabledTools }),
    }
    if (patch.avatar === null) delete next.avatar
    else if (patch.avatar !== undefined) next.avatar = patch.avatar

    if (patch.agentPreset === null) delete next.agentPreset
    else if (patch.agentPreset !== undefined) next.agentPreset = patch.agentPreset

    if (patch.allowedRepoKeys === null) delete next.allowedRepoKeys
    else if (patch.allowedRepoKeys !== undefined) next.allowedRepoKeys = patch.allowedRepoKeys

    if (patch.dailyTokenLimit === null) delete next.dailyTokenLimit
    else if (patch.dailyTokenLimit !== undefined) next.dailyTokenLimit = patch.dailyTokenLimit

    const validated = PersistedBindingEntrySchema.parse(next)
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
      if (!b.workspacePath) continue
      const canon = canonicalWorkspacePath(b.workspacePath)
      if (this.autoWorktreeChecker?.(b.roomId, canon)) continue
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
    const canon = item.workspacePath ? canonicalWorkspacePath(item.workspacePath) : undefined
    const sharedWorkspace = Boolean(
      canon
      && !this.autoWorktreeChecker?.(item.roomId, canon)
      && sharedCanonicalPaths.has(canon),
    )
    return {
      roomId: item.roomId,
      actorId: item.actorId,
      handle: item.handle,
      ...(item.displayName === undefined ? {} : { displayName: item.displayName }),
      roleSummary: item.roleSummary,
      sessionId: item.sessionId,
      ...(item.workspacePath === undefined ? {} : { workspacePath: item.workspacePath }),
      ...(item.allowedRepoKeys === undefined ? {} : { allowedRepoKeys: item.allowedRepoKeys }),
      ...(item.agentPreset === undefined ? {} : { agentPreset: item.agentPreset }),
      ...(item.dailyTokenLimit === undefined ? {} : { dailyTokenLimit: item.dailyTokenLimit }),
      tokensUsedToday,
      sharedWorkspace,
      ...(item.avatar === undefined ? {} : { avatar: item.avatar }),
      ...(item.starterPrompts === undefined ? {} : { starterPrompts: item.starterPrompts }),
      ...(item.customInstructions === undefined ? {} : { customInstructions: item.customInstructions }),
      ...(item.securityMode === undefined ? {} : { securityMode: item.securityMode }),
      ...(item.wakeStrategy === undefined ? {} : { wakeStrategy: item.wakeStrategy }),
      ...(item.enabledSkillIds === undefined ? {} : { enabledSkillIds: item.enabledSkillIds }),
      ...(item.publishedSkillIds === undefined ? {} : { publishedSkillIds: item.publishedSkillIds }),
      ...(item.disabledTools === undefined ? {} : { disabledTools: item.disabledTools }),
    }
  }

  private persist(): void {
    atomicWriteJson(this.path, {
      v: 2,
      bindings: [...this.byKey.values()],
    })
  }
}
