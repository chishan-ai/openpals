import { useState } from 'react'
import { Button, Input, Pill, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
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

function statusLabelKey(st: Exclude<TaskStatus, 'deleted'>): MultiplayerLocaleKey {
  switch (st) {
    case 'pending':
      return 'statusPending'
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

export function TaskBoard(props: {
  readonly tasks: readonly TaskView[]
  readonly taskDeps: readonly TaskDepView[]
  readonly actors: readonly ActorView[]
  readonly online: boolean
  readonly onCreateTask: (input: {
    subject: string
    description: string
    writeScopes?: string[]
    blockedBy?: TaskId[]
  }) => Promise<unknown>
  readonly onTransitionTask: (taskId: TaskId, expectedRevision: number, transition: TaskTransition) => Promise<void>
  readonly onClose: () => void
  readonly t: (k: MultiplayerLocaleKey) => string
}) {
  const [filter, setFilter] = useState<'all' | Exclude<TaskStatus, 'deleted'>>('all')
  const [creatingOpen, setCreatingOpen] = useState(false)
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

  const visibleTasks = props.tasks.filter(t => t.status !== 'deleted' && (filter === 'all' || t.status === filter))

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
    setCreatingOpen(false)
  }

  return (
    <aside
      data-testid="task-board-pane"
      style={{
        width: '360px',
        flexShrink: 0,
        borderLeft: '1px solid var(--dsw-color-border-subtle)',
        background: 'var(--dsw-color-bg-secondary)',
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
      }}
    >
      <div
        style={{
          padding: '10px 12px',
          borderBottom: '1px solid var(--dsw-color-border-subtle)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
        }}
      >
        <strong style={{ fontSize: '13px' }}>{props.t('inspectorToggleTasks')} ({props.tasks.length})</strong>
        <div style={{ display: 'flex', gap: '4px' }}>
          {props.online && (
            <Button size="sm" variant="primary" data-testid="task-new-toggle-btn" onClick={() => setCreatingOpen(v => !v)}>
              + {props.t('newTaskBtn')}
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={props.onClose}>✕</Button>
        </div>
      </div>

      {/* Status filter pills */}
      <div style={{ padding: '8px 12px', display: 'flex', gap: '4px', flexWrap: 'wrap', borderBottom: '1px solid var(--dsw-color-border-subtle)' }}>
        {(['all', 'pending', 'in_progress', 'in_review', 'completed'] as const).map(st => (
          <Pill key={st} active={filter === st} onClick={() => setFilter(st)}>
            {st === 'all' ? 'All' : props.t(statusLabelKey(st))}
          </Pill>
        ))}
      </div>

      {/* Inline New Task Form */}
      {creatingOpen && props.online && (
        <div
          data-testid="task-create-form"
          style={{
            padding: '10px 12px',
            borderBottom: '1px solid var(--dsw-color-border-subtle)',
            background: 'var(--dsw-color-bg-primary)',
            display: 'flex',
            flexDirection: 'column',
            gap: '6px',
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
            <Button size="sm" variant="ghost" onClick={() => setCreatingOpen(false)}>{props.t('cancelBtn')}</Button>
            <Button size="sm" variant="primary" data-testid="task-create-confirm-btn" disabled={!subject.trim()} onClick={() => void handleCreate()}>
              {props.t('createTaskConfirmBtn')}
            </Button>
          </div>
        </div>
      )}

      {/* Task Cards */}
      <div style={{ flex: 1, overflowY: 'auto', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
        {visibleTasks.length === 0 ? (
          <div style={{ fontSize: '12px', color: 'var(--dsw-color-text-secondary)', padding: '16px 0' }}>
            {props.t('noTasksYet')}
          </div>
        ) : (
          visibleTasks.map((task) => {
            if (task.status === 'deleted') return null
            const owner = task.ownerActorId ? actorMap.get(task.ownerActorId) : undefined
            const reviewer = task.reviewerActorId ? actorMap.get(task.reviewerActorId) : undefined
            const deps = depsByTask.get(task.taskId) ?? []
            const ready = task.status === 'pending' && deps.every(d => taskById.get(d)?.status === 'completed')
            const overlaps = computeOverlapWarnings(task, props.tasks, actorMap)
            const noteVal = noteByTask[task.taskId] ?? ''
            const handoffHandle = handoffByTask[task.taskId] ?? ''

            const resolveHandleActorId = (rawHandle: string) => {
              const clean = rawHandle.trim().replace(/^@+/, '').toLowerCase()
              return props.actors.find(a => a.enabled && a.handle === clean)?.actorId
            }

            return (
              <div
                key={task.taskId}
                data-testid={`task-card-${task.taskId}`}
                style={{
                  padding: '10px',
                  borderRadius: '10px',
                  background: 'var(--dsw-color-bg-primary)',
                  border: '1px solid var(--dsw-color-border-subtle)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '6px',
                  fontSize: '12px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <code>{task.taskId}</code>
                    <Tag tone={task.status === 'completed' ? 'success' : task.status === 'in_progress' ? 'info' : task.status === 'in_review' ? 'warning' : 'outline'}>
                      {props.t(statusLabelKey(task.status))}
                    </Tag>
                    {ready && <Tag tone="success">{props.t('taskReadyBadge')}</Tag>}
                  </div>
                  <span style={{ color: 'var(--dsw-color-text-secondary)', fontSize: '11px' }}>v{task.revision}</span>
                </div>

                <strong style={{ fontSize: '13px' }}>{task.subject}</strong>
                {task.description && (
                  <div style={{ color: 'var(--dsw-color-text-secondary)', whiteSpace: 'pre-wrap' }}>{task.description}</div>
                )}

                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
                  {owner && <Tag tone="info">@{owner.handle}</Tag>}
                  {reviewer && <Tag tone="neutral">rev: @{reviewer.handle}</Tag>}
                  {task.writeScopes.map(sc => <Tag key={sc} tone="quiet">{sc}</Tag>)}
                  {deps.map(dep => <Tag key={dep} tone="outline">← {dep}</Tag>)}
                </div>

                {overlaps.map(warn => (
                  <Tag key={warn} tone="warning">
                    {props.t('taskScopeOverlapPrefix')}{warn}
                  </Tag>
                ))}

                {(task.gitRef.branch || task.gitRef.commit || task.gitRef.prUrl) && (
                  <div style={{ fontSize: '11px', color: 'var(--dsw-color-text-secondary)' }}>
                    {[task.gitRef.branch, task.gitRef.commit?.slice(0, 8), task.gitRef.prUrl].filter(Boolean).join(' · ')}
                  </div>
                )}
                {task.resultSummary && (
                  <div style={{ padding: '6px 8px', borderRadius: '6px', background: 'var(--dsw-color-bg-secondary)', fontSize: '11px' }}>
                    {task.resultSummary}
                  </div>
                )}

                {props.online && task.status !== 'completed' && task.status !== 'cancelled' && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '4px' }}>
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

                    <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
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
          })
        )}
      </div>
    </aside>
  )
}
