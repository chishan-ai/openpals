import { useState } from 'react'
import { Button, Input, StateDot, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ActorView, TaskDepView, TaskId, TaskStatus, TaskTransition, TaskView } from '@dsh-multiplayer/protocol'
import type { MultiplayerLocaleKey } from '../i18n.js'

function scopesOverlap(aRaw: string, bRaw: string): boolean {
  const a = aRaw.replace(/^\/+|\/+$/g, '')
  const b = bRaw.replace(/^\/+|\/+$/g, '')
  if (!a || !b) return false
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

function computeOverlapWarnings(task: TaskView, allTasks: readonly TaskView[], actorMap: ReadonlyMap<string, ActorView>): string[] {
  if (task.status !== 'in_progress' || task.writeScopes.length === 0) return []
  const warnings: string[] = []
  for (const other of allTasks) {
    if (other.taskId === task.taskId || other.status !== 'in_progress') continue
    for (const s1 of task.writeScopes) {
      for (const s2 of other.writeScopes) {
        if (scopesOverlap(s1, s2)) {
          const otherOwner = other.ownerActorId ? actorMap.get(other.ownerActorId)?.handle : undefined
          warnings.push(`${other.taskId}${otherOwner ? ` (@${otherOwner})` : ''}: ${s2}`)
        }
      }
    }
  }
  return [...new Set(warnings)]
}

function statusLabelKey(st: Exclude<TaskStatus, 'deleted'>, ready: boolean, hasDeps: boolean): MultiplayerLocaleKey {
  switch (st) {
    case 'pending':
      return !ready && hasDeps ? 'statusPendingBlocked' : 'statusPending'
    case 'in_progress':
      return 'statusInProgress'
    case 'in_review':
      return 'statusInReview'
    case 'completed':
      return 'statusCompleted'
    case 'cancelled':
      return 'statusCancelled'
  }
}

function taskDotState(st: Exclude<TaskStatus, 'deleted'>) {
  switch (st) {
    case 'in_progress':
      return 'ongoing' as const
    case 'in_review':
    case 'completed':
      return 'done' as const
    case 'pending':
    case 'cancelled':
      return 'idle' as const
  }
}

export function TaskBoard(props: {
  readonly tasks: readonly TaskView[]
  readonly taskDeps: readonly TaskDepView[]
  readonly actors: readonly ActorView[]
  readonly online: boolean
  readonly creatingOpen: boolean
  readonly highlightedTaskId?: TaskId | null
  readonly onSetCreatingOpen: (open: boolean) => void
  readonly onCreateTask: (input: {
    subject: string
    description: string
    writeScopes?: string[]
    blockedBy?: TaskId[]
  }) => Promise<unknown>
  readonly onTransitionTask: (taskId: TaskId, expectedRevision: number, transition: TaskTransition) => Promise<void>
  readonly t: (k: MultiplayerLocaleKey) => string
}) {
  const [doneExpanded, setDoneExpanded] = useState(false)
  const [subject, setSubject] = useState('')
  const [description, setDescription] = useState('')
  const [scopesText, setScopesText] = useState('')
  const [depsText, setDepsText] = useState('')
  const [noteByTask, setNoteByTask] = useState<Record<string, string>>({})
  const [handoffByTask, setHandoffByTask] = useState<Record<string, string>>({})

  const actorMap = new Map(props.actors.map(a => [a.actorId, a]))
  const taskById = new Map(props.tasks.map(t => [t.taskId, t]))
  const depsByTask = new Map<TaskId, TaskId[]>()
  for (const d of props.taskDeps) {
    const arr = depsByTask.get(d.taskId) ?? []
    arr.push(d.dependsOnTaskId)
    depsByTask.set(d.taskId, arr)
  }

  const nonDeleted = props.tasks.filter(t => t.status !== 'deleted')
  const inProgressTasks = nonDeleted.filter(t => t.status === 'in_progress')
  const reviewAndPendingTasks = nonDeleted.filter(t => t.status === 'in_review' || t.status === 'pending')
  const doneAndCancelledTasks = nonDeleted.filter(t => t.status === 'completed' || t.status === 'cancelled')

  const handleCreate = async () => {
    if (!subject.trim()) return
    const writeScopes = scopesText
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
    const blockedBy = depsText
      .split(',')
      .map(s => s.trim() as TaskId)
      .filter(Boolean)
    await props.onCreateTask({
      subject: subject.trim(),
      description: description.trim() || subject.trim(),
      ...(writeScopes.length > 0 ? { writeScopes } : {}),
      ...(blockedBy.length > 0 ? { blockedBy } : {}),
    })
    setSubject('')
    setDescription('')
    setScopesText('')
    setDepsText('')
    props.onSetCreatingOpen(false)
  }

  const renderTaskCard = (task: TaskView) => {
    if (task.status === 'deleted') return null
    const owner = task.ownerActorId ? actorMap.get(task.ownerActorId) : undefined
    const reviewer = task.reviewerActorId ? actorMap.get(task.reviewerActorId) : undefined
    const deps = depsByTask.get(task.taskId) ?? []
    const unfinishedDeps = deps.filter(d => taskById.get(d)?.status !== 'completed')
    const ready = task.status === 'pending' && unfinishedDeps.length === 0
    const overlaps = computeOverlapWarnings(task, props.tasks, actorMap)
    const noteVal = noteByTask[task.taskId] ?? ''
    const handoffHandle = handoffByTask[task.taskId] ?? ''
    const isHighlighted = props.highlightedTaskId === task.taskId

    const resolveHandleActorId = (rawHandle: string) => {
      const clean = rawHandle.trim().replace(/^@+/, '').toLowerCase()
      return props.actors.find(a => a.enabled && a.handle === clean)?.actorId
    }

    const ownerMeta = owner
      ? `@${owner.handle}${reviewer ? ` → @${reviewer.handle}` : ''} · rev ${task.revision}`
      : `${props.t('taskUnassigned')} · rev ${task.revision}`

    return (
      <div
        key={task.taskId}
        data-testid={`task-card-${task.taskId}`}
        style={{
          padding: '12px',
          borderRadius: 'var(--dsw-radius-lg, 16px)',
          background: 'var(--dsw-alias-bg-layer-1)',
          border: isHighlighted
            ? '1px solid var(--dsw-alias-state-business-primary)'
            : 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
          display: 'flex',
          flexDirection: 'column',
          gap: '7px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
          <StateDot state={taskDotState(task.status)} size={8} />
          <span
            className="mp-mono"
            style={{ fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' }}
          >
            {task.taskId}
          </span>
          <Tag
            tone={
              task.status === 'completed'
                ? 'success'
                : task.status === 'in_progress'
                  ? 'info'
                  : task.status === 'in_review'
                    ? 'warning'
                    : 'neutral'
            }
          >
            {props.t(statusLabelKey(task.status, ready, deps.length > 0))}
          </Tag>
          {ready && <Tag tone="success">{props.t('taskReadyBadge')}</Tag>}
          <div style={{ flex: 1 }} />
          <span
            className="mp-mono"
            style={{
              fontSize: '11px',
              color: 'var(--dsw-alias-label-tertiary)',
              whiteSpace: 'nowrap',
            }}
          >
            {ownerMeta}
          </span>
        </div>

        <div
          style={{
            fontSize: '13px',
            fontWeight: 500,
            lineHeight: '20px',
            color: 'var(--dsw-alias-label-primary)',
          }}
        >
          {task.subject}
        </div>

        {task.description && task.description !== task.subject && (
          <div
            style={{
              fontSize: '12px',
              lineHeight: '18px',
              color: 'var(--dsw-alias-label-secondary)',
              whiteSpace: 'pre-wrap',
            }}
          >
            {task.description}
          </div>
        )}

        {(task.writeScopes.length > 0 || task.gitRef.branch || task.gitRef.prUrl || unfinishedDeps.length > 0) && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
            {task.writeScopes.length > 0 && (
              <span className="mp-scope-chip">
                writeScopes: {task.writeScopes.join(', ')}
              </span>
            )}
            {task.gitRef.branch && (
              <span className="mp-scope-chip" style={{ color: 'var(--dsw-alias-state-business-primary)' }}>
                {task.gitRef.branch}
              </span>
            )}
            {task.gitRef.prUrl && (
              <span className="mp-scope-chip" style={{ color: 'var(--dsw-alias-state-business-primary)' }}>
                {task.gitRef.prUrl}
              </span>
            )}
            {unfinishedDeps.length > 0 && (
              <span className="mp-scope-chip">
                Blocked by {unfinishedDeps.join(', ')}
              </span>
            )}
          </div>
        )}

        {overlaps.length > 0 && (
          <div
            style={{
              padding: '4px 8px',
              borderRadius: 'var(--dsw-radius-sm, 8px)',
              border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-state-warn-primary)',
              background: 'var(--dsw-alias-state-warn-tertiary)',
              color: 'var(--dsw-alias-state-warn-label)',
              fontSize: '11px',
              fontWeight: 500,
              lineHeight: '16px',
            }}
          >
            {props.t('taskScopeOverlapPrefix')}{overlaps.join(' · ')}
          </div>
        )}

        {task.resultSummary && (
          <div
            style={{
              padding: '6px 8px',
              borderRadius: 'var(--dsw-radius-sm, 8px)',
              background: 'var(--dsw-alias-bg-module-platform)',
              color: 'var(--dsw-alias-label-secondary)',
              fontSize: '11.5px',
              lineHeight: '17px',
            }}
          >
            {task.resultSummary}
          </div>
        )}

        {props.online && task.status !== 'completed' && task.status !== 'cancelled' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '2px' }}>
            {(task.status === 'in_progress' || task.status === 'in_review') && (
              <Input
                data-testid={`task-note-${task.taskId}`}
                value={noteVal}
                placeholder={props.t('taskNotePlaceholder')}
                onChange={e => setNoteByTask(prev => ({ ...prev, [task.taskId]: e.target.value }))}
              />
            )}

            {task.status === 'in_progress' && (
              <div style={{ display: 'flex', gap: '4px' }}>
                <Input
                  data-testid={`task-handoff-target-${task.taskId}`}
                  value={handoffHandle}
                  placeholder={props.t('taskHandoffTargetPlaceholder')}
                  onChange={e => setHandoffByTask(prev => ({ ...prev, [task.taskId]: e.target.value }))}
                />
                <Button
                  size="sm"
                  variant="outline"
                  data-testid={`task-handoff-btn-${task.taskId}`}
                  disabled={!resolveHandleActorId(handoffHandle)}
                  onClick={() => {
                    const targetId = resolveHandleActorId(handoffHandle)
                    if (!targetId) return
                    void props.onTransitionTask(task.taskId, task.revision, {
                      action: 'handoff',
                      ownerActorId: targetId,
                      handoffNote: noteVal.trim() || `Handed off to @${handoffHandle.replace(/^@+/, '')}`,
                    })
                  }}
                >
                  {props.t('taskActionHandoff')}
                </Button>
              </div>
            )}

            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
              {task.status === 'pending' && (
                <Button
                  size="sm"
                  variant="primary"
                  data-testid={`task-claim-btn-${task.taskId}`}
                  disabled={!ready}
                  onClick={() => void props.onTransitionTask(task.taskId, task.revision, { action: 'claim' })}
                >
                  {props.t('taskActionClaim')}
                </Button>
              )}

              {task.status === 'in_progress' && (
                <>
                  <Button
                    size="sm"
                    variant="primary"
                    data-testid={`task-complete-btn-${task.taskId}`}
                    onClick={() =>
                      void props.onTransitionTask(task.taskId, task.revision, {
                        action: 'complete',
                        resultSummary: noteVal.trim() || 'Completed',
                      })
                    }
                  >
                    {props.t('taskActionComplete')}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid={`task-review-btn-${task.taskId}`}
                    onClick={() => void props.onTransitionTask(task.taskId, task.revision, { action: 'submit_review' })}
                  >
                    {props.t('taskActionSubmitReview')}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => void props.onTransitionTask(task.taskId, task.revision, { action: 'release' })}
                  >
                    {props.t('taskActionRelease')}
                  </Button>
                </>
              )}

              {task.status === 'in_review' && (
                <>
                  <Button
                    size="sm"
                    variant="primary"
                    data-testid={`task-approve-btn-${task.taskId}`}
                    onClick={() =>
                      void props.onTransitionTask(task.taskId, task.revision, {
                        action: 'approve',
                        resultSummary: noteVal.trim() || 'Approved',
                      })
                    }
                  >
                    {props.t('taskActionApprove')}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      void props.onTransitionTask(task.taskId, task.revision, {
                        action: 'request_changes',
                        note: noteVal.trim() || 'Please revise',
                      })
                    }
                  >
                    {props.t('taskActionRequestChanges')}
                  </Button>
                </>
              )}

              <Button
                size="sm"
                variant="ghost"
                onClick={() => void props.onTransitionTask(task.taskId, task.revision, { action: 'cancel' })}
              >
                {props.t('taskActionCancel')}
              </Button>
            </div>
          </div>
        )}
      </div>
    )
  }

  return (
    <div
      data-testid="task-board-pane"
      className="mp-scroll"
      style={{
        flex: 1,
        padding: '12px 16px',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
      }}
    >
      {/* Inline New Task Form */}
      {props.creatingOpen && props.online && (
        <div
          data-testid="task-create-form"
          style={{
            padding: '12px',
            borderRadius: 'var(--dsw-radius-lg, 16px)',
            border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)',
            background: 'var(--dsw-alias-bg-layer-1)',
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
          }}
        >
          <Input
            data-testid="task-subject-input"
            value={subject}
            placeholder={props.t('taskSubjectPlaceholder')}
            onChange={e => setSubject(e.target.value)}
          />
          <Input
            data-testid="task-desc-input"
            value={description}
            placeholder={props.t('taskDescPlaceholder')}
            onChange={e => setDescription(e.target.value)}
          />
          <Input
            data-testid="task-scopes-input"
            value={scopesText}
            placeholder={props.t('taskWriteScopesPlaceholder')}
            onChange={e => setScopesText(e.target.value)}
          />
          <Input
            data-testid="task-deps-input"
            value={depsText}
            placeholder={props.t('taskBlockedByPlaceholder')}
            onChange={e => setDepsText(e.target.value)}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '6px' }}>
            <Button size="sm" variant="ghost" onClick={() => props.onSetCreatingOpen(false)}>
              {props.t('cancelBtn')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              data-testid="task-create-confirm-btn"
              disabled={!subject.trim()}
              onClick={() => void handleCreate()}
            >
              {props.t('createTaskConfirmBtn')}
            </Button>
          </div>
        </div>
      )}

      {nonDeleted.length === 0 ? (
        <div style={{ fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)', padding: '16px 0' }}>
          {props.t('noTasksYet')}
        </div>
      ) : (
        <>
          {/* Group 1: IN PROGRESS */}
          {inProgressTasks.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <div
                style={{
                  fontSize: '11px',
                  fontWeight: 500,
                  lineHeight: '16px',
                  color: 'var(--dsw-alias-label-tertiary)',
                }}
              >
                {props.t('taskGroupInProgress')} ({inProgressTasks.length})
              </div>
              {inProgressTasks.map(renderTaskCard)}
            </div>
          )}

          {/* Group 2: REVIEW & PENDING */}
          {reviewAndPendingTasks.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <div
                style={{
                  fontSize: '11px',
                  fontWeight: 500,
                  lineHeight: '16px',
                  color: 'var(--dsw-alias-label-tertiary)',
                }}
              >
                {props.t('taskGroupReviewAndPending')} ({reviewAndPendingTasks.length})
              </div>
              {reviewAndPendingTasks.map(renderTaskCard)}
            </div>
          )}

          {/* Group 3: COMPLETED / CANCELLED Collapsible Summary */}
          {doneAndCancelledTasks.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <button
                type="button"
                data-testid="task-done-group-toggle"
                onClick={() => setDoneExpanded(v => !v)}
                style={{
                  width: '100%',
                  padding: '8px 12px',
                  borderRadius: 'var(--dsw-radius-md, 12px)',
                  border: 'none',
                  background: 'var(--dsw-alias-bg-module-platform)',
                  color: 'var(--dsw-alias-label-secondary)',
                  fontFamily: 'var(--dsw-font-family)',
                  fontSize: '12px',
                  lineHeight: '18px',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '8px',
                  textAlign: 'left',
                }}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {props.t('taskGroupDoneSummaryPrefix')} ({doneAndCancelledTasks.length}) ·{' '}
                  {props.t('taskGroupRecentPrefix')}{' '}
                  {doneAndCancelledTasks.slice(-2).map(tk => tk.taskId).join(', ')}
                </span>
                <span style={{ fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)', flexShrink: 0 }}>
                  {doneExpanded ? props.t('taskCollapseBtn') : props.t('taskExpandBtn')}
                </span>
              </button>

              {doneExpanded && doneAndCancelledTasks.map(renderTaskCard)}
            </div>
          )}
        </>
      )}
    </div>
  )
}
