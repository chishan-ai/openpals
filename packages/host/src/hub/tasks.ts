import type { DatabaseSync } from 'node:sqlite'
import {
  formatTaskId,
  type ActorId,
  type ActorView,
  type CommandErrorCode,
  type GitRef,
  type NodeRole,
  type TaskDepView,
  type TaskId,
  type TaskStatus,
  type TaskTransition,
  type TaskView,
  type TaskViewForModel,
  type ThreadId,
  type WakeReason,
} from '@dsh-multiplayer/protocol'

export interface TaskRow {
  task_id: string
  revision: number
  subject: string
  description: string
  status: TaskStatus
  owner_actor_id: string | null
  reviewer_actor_id: string | null
  creator_actor_id: string
  source_thread_id: string | null
  write_scopes_json: string
  git_ref_json: string
  result_summary: string
  last_hop: number
  updated_at: number
  created_at: number
}

export interface TaskDepRow {
  task_id: string
  depends_on_task_id: string
}

export class HubCommandFailure extends Error {
  override readonly name = 'HubCommandFailure'

  constructor(
    public readonly code: CommandErrorCode,
    message: string,
    public readonly latest?: unknown,
  ) {
    super(message)
  }
}

export function mapTaskRow(row: TaskRow): TaskView {
  return {
    taskId: row.task_id as TaskId,
    revision: row.revision,
    subject: row.subject,
    description: row.description,
    status: row.status,
    ...(row.owner_actor_id === null ? {} : { ownerActorId: row.owner_actor_id as ActorId }),
    ...(row.reviewer_actor_id === null ? {} : { reviewerActorId: row.reviewer_actor_id as ActorId }),
    creatorActorId: row.creator_actor_id as ActorId,
    ...(row.source_thread_id === null ? {} : { sourceThreadId: row.source_thread_id as ThreadId }),
    writeScopes: JSON.parse(row.write_scopes_json) as string[],
    gitRef: JSON.parse(row.git_ref_json) as GitRef,
    resultSummary: row.result_summary,
    lastHop: row.last_hop,
    updatedAt: row.updated_at,
    createdAt: row.created_at,
  }
}

export function getTaskDeps(db: DatabaseSync, taskId: TaskId): TaskDepView[] {
  const rows = db
    .prepare('SELECT task_id, depends_on_task_id FROM task_deps WHERE task_id = ? ORDER BY depends_on_task_id ASC')
    .all(taskId) as unknown as TaskDepRow[]
  return rows.map(r => ({
    taskId: r.task_id as TaskId,
    dependsOnTaskId: r.depends_on_task_id as TaskId,
  }))
}

export function nextTaskId(db: DatabaseSync): TaskId {
  const rows = db.prepare('SELECT task_id FROM tasks').all() as unknown as Array<{ task_id: string }>
  let maxNum = 0
  for (const r of rows) {
    const n = Number(r.task_id.slice('task-'.length))
    if (Number.isSafeInteger(n) && n > maxNum) maxNum = n
  }
  return formatTaskId(maxNum + 1)
}

function scopesOverlap(scopeA: string, scopeB: string): string | null {
  const a = scopeA.replace(/^\/+|\/+$/g, '')
  const b = scopeB.replace(/^\/+|\/+$/g, '')
  if (a === '' || b === '') return null
  if (a === b) return a
  if (a.startsWith(`${b}/`)) return a
  if (b.startsWith(`${a}/`)) return b
  return null
}

/**
 * Compute derived `ready` flag and advisory `writeScopeWarnings` for a task (L2 §3.3).
 */
export function projectTaskForModel(
  task: TaskView,
  allTasksById: ReadonlyMap<TaskId, TaskView>,
  depsByTaskId: ReadonlyMap<TaskId, readonly TaskId[]>,
  actorsById: ReadonlyMap<ActorId, ActorView>,
): TaskViewForModel | null {
  if (task.status === 'deleted') return null
  const depIds = depsByTaskId.get(task.taskId) ?? []
  const allDepsCompleted = depIds.every(depId => allTasksById.get(depId)?.status === 'completed')
  const ready = task.status === 'pending' && allDepsCompleted

  const warnings: string[] = []
  if (
    task.writeScopes.length > 0
    && (task.status === 'pending' || task.status === 'in_progress' || task.status === 'in_review')
  ) {
    for (const other of allTasksById.values()) {
      if (other.taskId === task.taskId || other.status !== 'in_progress') continue
      for (const myScope of task.writeScopes) {
        for (const theirScope of other.writeScopes) {
          const hit = scopesOverlap(myScope, theirScope)
          if (hit !== null) {
            const ownerHandle = other.ownerActorId ? actorsById.get(other.ownerActorId)?.handle : undefined
            const ownerTag = ownerHandle ? ` (@${ownerHandle})` : ''
            warnings.push(`overlaps with in_progress ${other.taskId}${ownerTag} on "${hit}"`)
          }
        }
      }
    }
  }

  const owner = task.ownerActorId ? actorsById.get(task.ownerActorId)?.handle : undefined
  const reviewer = task.reviewerActorId ? actorsById.get(task.reviewerActorId)?.handle : undefined
  const creator = actorsById.get(task.creatorActorId)?.handle ?? task.creatorActorId
  const hasGitRef = Object.keys(task.gitRef).length > 0

  return {
    id: task.taskId,
    revision: task.revision,
    subject: task.subject,
    description: task.description,
    status: task.status,
    ...(owner === undefined ? {} : { owner }),
    ...(reviewer === undefined ? {} : { reviewer }),
    creator,
    blockedBy: [...depIds],
    writeScopes: [...task.writeScopes],
    ready,
    writeScopeWarnings: [...new Set(warnings)],
    ...(hasGitRef ? { gitRef: task.gitRef } : {}),
    ...(task.resultSummary === '' ? {} : { resultSummary: task.resultSummary }),
  }
}

/**
 * Validate `blockedBy` targets exist (non-deleted) and introduce no cycle in `task_deps` (DFS).
 */
export function validateDependenciesDag(
  db: DatabaseSync,
  taskId: TaskId,
  newBlockedBy: readonly TaskId[],
): TaskId[] {
  const deduped = [...new Set(newBlockedBy)]
  for (const depId of deduped) {
    if (depId === taskId) {
      throw new HubCommandFailure('CYCLE_DETECTED', `Task ${taskId} cannot depend on itself`)
    }
    const depRow = db
      .prepare('SELECT status FROM tasks WHERE task_id = ?')
      .get(depId) as { status: TaskStatus } | undefined
    if (!depRow || depRow.status === 'deleted') {
      throw new HubCommandFailure('NOT_FOUND', `Dependency task ${depId} does not exist`)
    }
  }

  // Check if `taskId` is reachable starting from any `depId` via existing `task_deps` edges!
  const allEdges = db
    .prepare('SELECT task_id, depends_on_task_id FROM task_deps')
    .all() as unknown as TaskDepRow[]
  const adj = new Map<string, string[]>()
  for (const edge of allEdges) {
    if (edge.task_id === taskId) continue // replaced by `deduped`
    const list = adj.get(edge.task_id)
    if (list) list.push(edge.depends_on_task_id)
    else adj.set(edge.task_id, [edge.depends_on_task_id])
  }
  adj.set(taskId, [...deduped])

  const visited = new Set<string>()
  const stack: string[] = [...deduped]
  while (stack.length > 0) {
    const cur = stack.pop()!
    if (cur === taskId) {
      throw new HubCommandFailure('CYCLE_DETECTED', `Adding dependencies creates a cycle involving ${taskId}`)
    }
    if (visited.has(cur)) continue
    visited.add(cur)
    for (const next of adj.get(cur) ?? []) {
      stack.push(next)
    }
  }

  return deduped
}

function requireEnabledActor(db: DatabaseSync, actorId: ActorId, label: string): { actorId: ActorId; kind: ActorView['kind'] } {
  const row = db
    .prepare('SELECT actor_id, kind, enabled FROM actors WHERE actor_id = ?')
    .get(actorId) as { actor_id: string; kind: ActorView['kind']; enabled: number } | undefined
  if (!row) {
    throw new HubCommandFailure('NOT_FOUND', `${label} actor ${actorId} does not exist`)
  }
  if (row.enabled === 0) {
    throw new HubCommandFailure('VALIDATION_FAILED', `${label} actor ${actorId} is disabled`)
  }
  return { actorId: row.actor_id as ActorId, kind: row.kind }
}

export interface TaskMutationOutcome {
  readonly task: TaskView
  readonly deps: TaskDepView[]
  readonly wake?: {
    readonly targetActorId: ActorId
    readonly reason: WakeReason
  }
}

/**
 * Execute one of the 12 L1 §6 task transitions inside an active Hub SQLite transaction.
 */
export function applyTaskTransitionInTx(
  db: DatabaseSync,
  params: {
    caller: ActorView
    callerNodeRole: NodeRole
    taskId: TaskId
    expectedRevision: number
    transition: TaskTransition
    hop: number
    nowMs: number
  },
): TaskMutationOutcome {
  const { caller, callerNodeRole, taskId, expectedRevision, transition, hop, nowMs } = params
  const existingRow = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId) as TaskRow | undefined
  if (!existingRow || (existingRow.status === 'deleted' && transition.action !== 'delete')) {
    throw new HubCommandFailure('NOT_FOUND', `Task ${taskId} does not exist`)
  }

  const currentView = mapTaskRow(existingRow)
  if (existingRow.revision !== expectedRevision) {
    throw new HubCommandFailure(
      'CAS_CONFLICT',
      `Task ${taskId} is at revision ${existingRow.revision}, expected ${expectedRevision}`,
      currentView,
    )
  }

  const isHuman = caller.kind === 'human'
  const isOwner = existingRow.owner_actor_id === caller.actorId
  const isCreator = existingRow.creator_actor_id === caller.actorId
  const isReviewer = existingRow.reviewer_actor_id === caller.actorId
  const isCaptain = callerNodeRole === 'captain' && isHuman

  let nextStatus: TaskStatus = existingRow.status
  let nextOwner: string | null = existingRow.owner_actor_id
  let nextReviewer: string | null = existingRow.reviewer_actor_id
  let nextSubject = existingRow.subject
  let nextDescription = existingRow.description
  let nextWriteScopesJson = existingRow.write_scopes_json
  let nextGitRefJson = existingRow.git_ref_json
  let nextResultSummary = existingRow.result_summary
  let wake: TaskMutationOutcome['wake']

  switch (transition.action) {
    case 'claim': {
      if (existingRow.status !== 'pending') {
        throw new HubCommandFailure('INVALID_TRANSITION', `Cannot claim ${taskId} from status "${existingRow.status}"`)
      }
      const incompleteDep = db
        .prepare(`
          SELECT d.depends_on_task_id
          FROM task_deps d
          JOIN tasks t ON t.task_id = d.depends_on_task_id
          WHERE d.task_id = ? AND t.status != 'completed'
          LIMIT 1
        `)
        .get(taskId) as { depends_on_task_id: string } | undefined
      if (incompleteDep) {
        throw new HubCommandFailure(
          'INVALID_TRANSITION',
          `Cannot claim ${taskId}: blocked by incomplete dependency ${incompleteDep.depends_on_task_id}`,
        )
      }
      nextStatus = 'in_progress'
      nextOwner = caller.actorId
      break
    }

    case 'assign': {
      if (existingRow.status !== 'pending' && existingRow.status !== 'in_progress') {
        throw new HubCommandFailure('INVALID_TRANSITION', `Cannot assign ${taskId} in status "${existingRow.status}"`)
      }
      if (!isCreator && !isOwner && !isHuman) {
        throw new HubCommandFailure('FORBIDDEN', `Not authorized to assign ${taskId}`)
      }
      const target = requireEnabledActor(db, transition.ownerActorId, 'Assignee')
      nextStatus = 'in_progress'
      nextOwner = target.actorId
      if (target.kind !== 'human' && target.actorId !== caller.actorId) {
        wake = { targetActorId: target.actorId, reason: 'task_assigned' }
      }
      break
    }

    case 'handoff': {
      if (existingRow.status !== 'in_progress') {
        throw new HubCommandFailure('INVALID_TRANSITION', `Cannot hand off ${taskId} in status "${existingRow.status}"`)
      }
      if (!isOwner) {
        throw new HubCommandFailure('FORBIDDEN', `only the current owner can hand off ${taskId}`)
      }
      const target = requireEnabledActor(db, transition.ownerActorId, 'Handoff target')
      nextStatus = 'in_progress'
      nextOwner = target.actorId
      nextResultSummary = transition.handoffNote
      if (target.kind !== 'human' && target.actorId !== caller.actorId) {
        wake = { targetActorId: target.actorId, reason: 'handoff' }
      }
      break
    }

    case 'release': {
      if (existingRow.status !== 'in_progress') {
        throw new HubCommandFailure('INVALID_TRANSITION', `Cannot release ${taskId} in status "${existingRow.status}"`)
      }
      if (!isOwner && !isHuman) {
        throw new HubCommandFailure('FORBIDDEN', `only the current owner or a human can release ${taskId}`)
      }
      nextStatus = 'pending'
      nextOwner = null
      break
    }

    case 'submit_review': {
      if (existingRow.status !== 'in_progress') {
        throw new HubCommandFailure('INVALID_TRANSITION', `Cannot submit ${taskId} for review from "${existingRow.status}"`)
      }
      if (!isOwner) {
        throw new HubCommandFailure('FORBIDDEN', `only the current owner can submit ${taskId} for review`)
      }
      if (transition.reviewerActorId !== undefined) {
        const rev = requireEnabledActor(db, transition.reviewerActorId, 'Reviewer')
        nextReviewer = rev.actorId
      }
      if (transition.gitRef !== undefined) {
        const prevRef = JSON.parse(existingRow.git_ref_json) as GitRef
        nextGitRefJson = JSON.stringify({ ...prevRef, ...transition.gitRef })
      }
      nextStatus = 'in_review'
      if (nextReviewer !== null) {
        const revTarget = requireEnabledActor(db, nextReviewer as ActorId, 'Reviewer')
        if (revTarget.kind !== 'human' && revTarget.actorId !== caller.actorId) {
          wake = { targetActorId: revTarget.actorId, reason: 'review_requested' }
        }
      }
      break
    }

    case 'approve': {
      if (existingRow.status !== 'in_review') {
        throw new HubCommandFailure('INVALID_TRANSITION', `Cannot approve ${taskId} in status "${existingRow.status}"`)
      }
      if (!isReviewer && !isHuman) {
        throw new HubCommandFailure('FORBIDDEN', `only the reviewer or a human can approve ${taskId}`)
      }
      nextStatus = 'completed'
      nextResultSummary = transition.resultSummary
      // L1 v6.3 §6: `approve` never generates wakes (downstream tasks simply become `ready: true`).
      break
    }

    case 'request_changes': {
      if (existingRow.status !== 'in_review') {
        throw new HubCommandFailure('INVALID_TRANSITION', `Cannot request changes on ${taskId} in status "${existingRow.status}"`)
      }
      if (!isReviewer && !isHuman) {
        throw new HubCommandFailure('FORBIDDEN', `only the reviewer or a human can request changes on ${taskId}`)
      }
      nextStatus = 'in_progress'
      nextResultSummary = transition.note
      if (nextOwner !== null) {
        const ownerRow = db
          .prepare('SELECT actor_id, kind, enabled FROM actors WHERE actor_id = ?')
          .get(nextOwner) as { actor_id: string; kind: ActorView['kind']; enabled: number } | undefined
        if (ownerRow && ownerRow.enabled === 1 && ownerRow.kind !== 'human' && ownerRow.actor_id !== caller.actorId) {
          wake = { targetActorId: ownerRow.actor_id as ActorId, reason: 'changes_requested' }
        }
      }
      break
    }

    case 'complete': {
      if (existingRow.status !== 'in_progress') {
        throw new HubCommandFailure('INVALID_TRANSITION', `Cannot complete ${taskId} from status "${existingRow.status}"`)
      }
      if (!isOwner) {
        throw new HubCommandFailure('FORBIDDEN', `only the current owner can complete ${taskId}`)
      }
      if (existingRow.reviewer_actor_id !== null) {
        throw new HubCommandFailure(
          'INVALID_TRANSITION',
          `Task ${taskId} has an assigned reviewer; call submit_review instead of complete`,
        )
      }
      nextStatus = 'completed'
      nextResultSummary = transition.resultSummary
      if (transition.gitRef !== undefined) {
        const prevRef = JSON.parse(existingRow.git_ref_json) as GitRef
        nextGitRefJson = JSON.stringify({ ...prevRef, ...transition.gitRef })
      }
      break
    }

    case 'edit': {
      if (existingRow.status === 'completed' || existingRow.status === 'deleted') {
        throw new HubCommandFailure('INVALID_TRANSITION', `Cannot edit ${taskId} in status "${existingRow.status}"`)
      }
      if (!isCreator && !isOwner && !isHuman) {
        throw new HubCommandFailure('FORBIDDEN', `Not authorized to edit ${taskId}`)
      }
      if (transition.subject !== undefined) nextSubject = transition.subject
      if (transition.description !== undefined) nextDescription = transition.description
      if (transition.writeScopes !== undefined) nextWriteScopesJson = JSON.stringify(transition.writeScopes)
      break
    }

    case 'set_dependencies': {
      if (existingRow.status === 'completed' || existingRow.status === 'deleted') {
        throw new HubCommandFailure('INVALID_TRANSITION', `Cannot update dependencies of ${taskId} in status "${existingRow.status}"`)
      }
      if (!isCreator && !isOwner && !isHuman) {
        throw new HubCommandFailure('FORBIDDEN', `Not authorized to modify dependencies of ${taskId}`)
      }
      const validDeps = validateDependenciesDag(db, taskId, transition.blockedBy)
      db.prepare('DELETE FROM task_deps WHERE task_id = ?').run(taskId)
      const insDep = db.prepare('INSERT INTO task_deps (task_id, depends_on_task_id) VALUES (?, ?)')
      for (const depId of validDeps) {
        insDep.run(taskId, depId)
      }
      break
    }

    case 'cancel': {
      if (existingRow.status === 'completed' || existingRow.status === 'deleted') {
        throw new HubCommandFailure('INVALID_TRANSITION', `Cannot cancel ${taskId} in status "${existingRow.status}"`)
      }
      if (!isCreator && !isHuman) {
        throw new HubCommandFailure('FORBIDDEN', `only the creator or a human can cancel ${taskId}`)
      }
      nextStatus = 'cancelled'
      break
    }

    case 'delete': {
      if (!isCreator && !isCaptain) {
        throw new HubCommandFailure('FORBIDDEN', `only the creator or room captain can delete ${taskId}`)
      }
      const dependent = db
        .prepare(`
          SELECT d.task_id
          FROM task_deps d
          JOIN tasks t ON t.task_id = d.task_id
          WHERE d.depends_on_task_id = ? AND t.status != 'deleted'
          LIMIT 1
        `)
        .get(taskId) as { task_id: string } | undefined
      if (dependent) {
        throw new HubCommandFailure(
          'INVALID_TRANSITION',
          `Cannot delete ${taskId}: non-deleted task ${dependent.task_id} still depends on it`,
        )
      }
      db.prepare('DELETE FROM task_deps WHERE task_id = ?').run(taskId)
      nextStatus = 'deleted'
      break
    }
  }

  const nextRev = existingRow.revision + 1
  db.prepare(`
    UPDATE tasks
    SET revision = ?, subject = ?, description = ?, status = ?, owner_actor_id = ?,
        reviewer_actor_id = ?, write_scopes_json = ?, git_ref_json = ?, result_summary = ?,
        last_hop = ?, updated_at = ?
    WHERE task_id = ?
  `).run(
    nextRev,
    nextSubject,
    nextDescription,
    nextStatus,
    nextOwner,
    nextReviewer,
    nextWriteScopesJson,
    nextGitRefJson,
    nextResultSummary,
    hop,
    nowMs,
    taskId,
  )

  const updatedRow = db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId) as unknown as TaskRow
  return {
    task: mapTaskRow(updatedRow),
    deps: getTaskDeps(db, taskId),
    ...(wake === undefined ? {} : { wake }),
  }
}
