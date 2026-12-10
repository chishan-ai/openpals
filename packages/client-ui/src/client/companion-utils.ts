import type { LocalAgentBinding, TaskView, ThreadId, ThreadView } from 'openpals-protocol'

/**
 * Resolve which room binding a coding Session belongs to (P2.4).
 *
 * The registry snapshot is the only source: every local Agent bound to a room
 * carries the reserved `sessionId` it runs in, which is also the id the DSH
 * session header and the right-sidebar tab receive.
 */
export function resolveBindingForSession(
  bindings: readonly LocalAgentBinding[],
  sessionId: string | undefined,
): LocalAgentBinding | undefined {
  if (!sessionId) return undefined
  return bindings.find(b => b.sessionId === sessionId)
}

/**
 * Pick the Thread the companion tab shows, in the order the design doc fixes:
 * an explicit navigation parameter, then the thread that derived the Agent's
 * in-progress task, then the room's most recently active thread.
 *
 * Returns `undefined` when the room genuinely has no thread yet — callers show
 * an empty state instead of inventing one.
 */
export function pickCompanionThread(params: {
  readonly threads: readonly ThreadView[]
  readonly tasks: readonly TaskView[]
  readonly ownerActorId: string
  readonly requestedThreadId?: ThreadId | null
}): ThreadView | undefined {
  const { threads, tasks, ownerActorId, requestedThreadId } = params
  if (threads.length === 0) return undefined

  if (requestedThreadId) {
    const requested = threads.find(t => t.threadId === requestedThreadId)
    if (requested) return requested
  }

  const activeTaskThreadIds = new Set(
    tasks
      .filter(t => t.status === 'in_progress' && t.ownerActorId === ownerActorId)
      .map(t => t.sourceThreadId)
      .filter((id): id is ThreadId => typeof id === 'string' && id.length > 0),
  )
  if (activeTaskThreadIds.size > 0) {
    const byTask = threads
      .filter(t => activeTaskThreadIds.has(t.threadId))
      .sort((a, b) => b.lastMessageAt - a.lastMessageAt)[0]
    if (byTask) return byTask
  }

  return [...threads].sort((a, b) => b.lastMessageAt - a.lastMessageAt)[0]
}
