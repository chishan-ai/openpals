import { join } from 'node:path'
import {
  ExecutionRunViewSchema,
  type ActorId,
  type ExecutionRunView,
  type ExecutionScope,
  type ExecutionStatus,
  type Handle,
  type RepoIsolationMode,
  type RepoKey,
  type RoomId,
  type TaskId,
} from 'openpals-protocol'
import { z } from 'zod'
import { atomicWriteJson, readJsonFile } from './local-files.js'

const ExecutionsFileSchema = z.object({
  v: z.literal(1),
  runs: z.array(ExecutionRunViewSchema),
})

export function buildExecutionRunId(roomId: RoomId, actorId: ActorId, scope: ExecutionScope, taskId?: TaskId): string {
  return scope === 'task' && taskId ? `${roomId}:${actorId}:${taskId}` : `${roomId}:${actorId}:lobby`
}

export function buildExecutionSessionId(
  roomId: RoomId,
  actorId: ActorId,
  scope: ExecutionScope,
  epoch: number,
  taskId?: TaskId,
): string {
  if (scope === 'lobby' && epoch === 1) {
    // Preserve backward-compatible sessionId for epoch-1 lobby runs
    return `room_${roomId}_${actorId}`
  }
  const suffix = scope === 'task' && taskId ? `${taskId}_e${epoch}` : `lobby_e${epoch}`
  return `op_${roomId}_${actorId}_${suffix}`
}

/**
 * `$DSH_HOME/openpals/executions.json` (`0600`):
 * Machine-local registry of active & archived ExecutionRuns (Lobby & Task Worktree runs).
 */
export class ExecutionsStore {
  readonly path: string
  private readonly byRunId = new Map<string, ExecutionRunView>()
  private readonly bySessionId = new Map<string, ExecutionRunView>()

  constructor(baseDir: string) {
    this.path = join(baseDir, 'executions.json')
    const parsed = readJsonFile(this.path, ExecutionsFileSchema)
    for (const run of parsed?.runs ?? []) {
      this.byRunId.set(run.runId, run)
      this.bySessionId.set(run.sessionId, run)
    }
  }

  get(runId: string): ExecutionRunView | undefined {
    return this.byRunId.get(runId)
  }

  getBySessionId(sessionId: string): ExecutionRunView | undefined {
    return this.bySessionId.get(sessionId)
  }

  list(): ExecutionRunView[] {
    return [...this.byRunId.values()]
  }

  listForRoom(roomId: RoomId): ExecutionRunView[] {
    return this.list().filter(r => r.roomId === roomId)
  }

  listForActor(roomId: RoomId, actorId: ActorId): ExecutionRunView[] {
    return this.list().filter(r => r.roomId === roomId && r.actorId === actorId)
  }

  upsert(input: {
    roomId: RoomId
    actorId: ActorId
    handle: Handle
    scope: ExecutionScope
    taskId?: TaskId
    repoKey?: RepoKey
    sessionId?: string
    epoch?: number
    cwd?: string
    worktreePath?: string
    branchName?: string
    isolationMode?: RepoIsolationMode
    readOnly?: boolean
    status?: ExecutionStatus
    now?: number
  }): ExecutionRunView {
    const runId = buildExecutionRunId(input.roomId, input.actorId, input.scope, input.taskId)
    const prev = this.byRunId.get(runId)
    const now = input.now ?? Date.now()
    const epoch = input.epoch ?? prev?.epoch ?? 1
    const sessionId = input.sessionId ?? prev?.sessionId ?? buildExecutionSessionId(input.roomId, input.actorId, input.scope, epoch, input.taskId)

    const validated = ExecutionRunViewSchema.parse({
      runId,
      roomId: input.roomId,
      actorId: input.actorId,
      handle: input.handle,
      scope: input.scope,
      ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
      ...(input.repoKey !== undefined ? { repoKey: input.repoKey } : prev?.repoKey !== undefined ? { repoKey: prev.repoKey } : {}),
      sessionId,
      epoch,
      ...(input.cwd !== undefined ? { cwd: input.cwd } : prev?.cwd !== undefined ? { cwd: prev.cwd } : {}),
      ...(input.worktreePath !== undefined ? { worktreePath: input.worktreePath } : prev?.worktreePath !== undefined ? { worktreePath: prev.worktreePath } : {}),
      ...(input.branchName !== undefined ? { branchName: input.branchName } : prev?.branchName !== undefined ? { branchName: prev.branchName } : {}),
      ...(input.isolationMode !== undefined ? { isolationMode: input.isolationMode } : prev?.isolationMode !== undefined ? { isolationMode: prev.isolationMode } : {}),
      ...(input.readOnly !== undefined ? { readOnly: input.readOnly } : prev?.readOnly !== undefined ? { readOnly: prev.readOnly } : {}),
      status: input.status ?? prev?.status ?? 'idle',
      createdAt: prev?.createdAt ?? now,
      lastActiveAt: now,
    })

    if (prev && prev.sessionId !== validated.sessionId) {
      this.bySessionId.delete(prev.sessionId)
    }
    this.byRunId.set(runId, validated)
    this.bySessionId.set(validated.sessionId, validated)
    this.persist()
    return validated
  }

  updateStatus(runId: string, status: ExecutionStatus, now = Date.now()): ExecutionRunView | undefined {
    const cur = this.byRunId.get(runId)
    if (!cur) return undefined
    const next: ExecutionRunView = { ...cur, status, lastActiveAt: now }
    this.byRunId.set(runId, next)
    this.bySessionId.set(next.sessionId, next)
    this.persist()
    return next
  }

  /** Rotate a run to a fresh `sessionId` by incrementing `epoch`, preserving worktree & metadata. */
  rotateSession(runId: string, now = Date.now()): ExecutionRunView | undefined {
    const cur = this.byRunId.get(runId)
    if (!cur) return undefined
    const nextEpoch = cur.epoch + 1
    const nextSessionId = buildExecutionSessionId(cur.roomId, cur.actorId, cur.scope, nextEpoch, cur.taskId)
    this.bySessionId.delete(cur.sessionId)
    const next: ExecutionRunView = {
      ...cur,
      epoch: nextEpoch,
      sessionId: nextSessionId,
      status: 'idle',
      lastActiveAt: now,
    }
    this.byRunId.set(runId, next)
    this.bySessionId.set(next.sessionId, next)
    this.persist()
    return next
  }

  remove(runId: string): ExecutionRunView | undefined {
    const cur = this.byRunId.get(runId)
    if (!cur) return undefined
    this.byRunId.delete(runId)
    this.bySessionId.delete(cur.sessionId)
    this.persist()
    return cur
  }

  removeAllForActor(roomId: RoomId, actorId: ActorId): ExecutionRunView[] {
    const removed: ExecutionRunView[] = []
    for (const [k, v] of [...this.byRunId.entries()]) {
      if (v.roomId === roomId && v.actorId === actorId) {
        this.byRunId.delete(k)
        this.bySessionId.delete(v.sessionId)
        removed.push(v)
      }
    }
    if (removed.length > 0) this.persist()
    return removed
  }

  removeAllForRoom(roomId: RoomId): ExecutionRunView[] {
    const removed: ExecutionRunView[] = []
    for (const [k, v] of [...this.byRunId.entries()]) {
      if (v.roomId === roomId) {
        this.byRunId.delete(k)
        this.bySessionId.delete(v.sessionId)
        removed.push(v)
      }
    }
    if (removed.length > 0) this.persist()
    return removed
  }

  private persist(): void {
    atomicWriteJson(this.path, {
      v: 1,
      runs: [...this.byRunId.values()],
    })
  }
}
