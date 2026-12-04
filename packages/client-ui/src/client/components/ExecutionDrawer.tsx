import { useState } from 'react'
import { Button, StateDot, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ActorId,
  ApprovalDecision,
  ExecutionDiffSummary,
  ExecutionRunView,
  ExecutionStreamEvent,
  LocalRepoMount,
  PendingApprovalView,
  RepoKey,
} from 'openpals-protocol'
import type { OpenPalsLocaleKey } from '../i18n.js'

function runDotState(status: ExecutionRunView['status']) {
  switch (status) {
    case 'running':
    case 'provisioning':
      return 'ongoing' as const
    case 'waiting_approval':
    case 'paused':
      return 'idle' as const
    case 'archived':
      return 'done' as const
    case 'idle':
      return 'idle' as const
  }
}

export function ExecutionDrawer(props: {
  readonly runs: readonly ExecutionRunView[]
  readonly mounts: readonly LocalRepoMount[]
  readonly approvals: readonly PendingApprovalView[]
  readonly selectedRunId: string | null
  readonly streamByRunId: Readonly<Record<string, readonly ExecutionStreamEvent[]>>
  readonly onSelectRun: (runId: string) => void
  readonly onDecideApproval: (approvalId: string, decision: ApprovalDecision) => Promise<void>
  readonly onStopTurn: (runId: string) => Promise<boolean>
  readonly onResetSession: (runId: string) => Promise<unknown>
  readonly onCleanupWorktree: (runId: string, force?: boolean) => Promise<{ cleaned: boolean; dirty: boolean; reason?: string }>
  readonly onGetDiff: (runId: string) => Promise<ExecutionDiffSummary>
  readonly onAddMount?: () => void
  readonly onEditMount?: (mount: LocalRepoMount) => void
  readonly onRemoveMount?: (repoKey: RepoKey) => Promise<boolean>
  readonly onOpenLegacySession?: (actorId: ActorId) => void
  readonly t: (k: OpenPalsLocaleKey) => string
}) {
  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null)
  const [diffOpen, setDiffOpen] = useState(false)
  const [diffData, setDiffData] = useState<ExecutionDiffSummary | null>(null)
  const [dirtyConfirmRunId, setDirtyConfirmRunId] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const activeRun =
    props.runs.find(r => r.runId === props.selectedRunId) ??
    props.runs.find(r => r.status === 'waiting_approval' || r.status === 'running') ??
    props.runs[0]

  const streamEvents = activeRun ? (props.streamByRunId[activeRun.runId] ?? []) : []

  const handleApprove = async (approvalId: string, decision: ApprovalDecision) => {
    setBusyApprovalId(approvalId)
    try {
      await props.onDecideApproval(approvalId, decision)
    } finally {
      setBusyApprovalId(null)
    }
  }

  const handleToggleDiff = async () => {
    if (!activeRun) return
    if (diffOpen) {
      setDiffOpen(false)
      return
    }
    const res = await props.onGetDiff(activeRun.runId)
    setDiffData(res)
    setDiffOpen(true)
  }

  const handleCleanup = async (force = false) => {
    if (!activeRun) return
    setNotice(null)
    const res = await props.onCleanupWorktree(activeRun.runId, force)
    if (res.cleaned) {
      setDirtyConfirmRunId(null)
      setDiffOpen(false)
      setNotice(props.t('executionCleanedMsg'))
    } else if (res.dirty) {
      setDirtyConfirmRunId(activeRun.runId)
      setNotice(props.t('executionDiffDirtyWarn'))
    } else if (res.reason) {
      setNotice(res.reason)
    }
  }

  const handleReset = async () => {
    if (!activeRun) return
    setNotice(null)
    await props.onResetSession(activeRun.runId)
    setNotice(props.t('executionSessionResetMsg'))
  }

  return (
    <div
      data-testid="execution-drawer"
      className="mp-scroll"
      style={{
        flex: 1,
        minHeight: 0,
        padding: '12px 14px',
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
      }}
    >
      {/* 1. Pending Local Approvals (Inline, Zero Workspace Jump) */}
      {props.approvals.length > 0 && (
        <section style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <div style={{ fontSize: '11px', fontWeight: 600, color: 'var(--dsw-alias-state-warn-primary, #d97706)' }}>
            {props.t('inlineApprovalTitle')} ({props.approvals.length})
          </div>
          {props.approvals.map(apr => (
            <div
              key={apr.approvalId}
              data-testid={`inline-approval-card-${apr.approvalId}`}
              style={{
                padding: '10px 12px',
                borderRadius: 'var(--dsw-radius-md, 12px)',
                border: '1px solid var(--dsw-alias-state-warn-primary, #d97706)',
                background: 'var(--dsw-alias-state-warn-tertiary, rgba(245, 158, 11, 0.08))',
                display: 'flex',
                flexDirection: 'column',
                gap: '6px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                <span className="mp-mono" style={{ fontSize: '12px', fontWeight: 600 }}>
                  @{apr.handle}
                </span>
                {apr.taskId && <Tag tone="info">{apr.taskId}</Tag>}
                <Tag tone="warning">{apr.toolName}</Tag>
              </div>
              {apr.argsSummary && (
                <pre
                  className="mp-mono"
                  style={{
                    margin: 0,
                    padding: '6px 8px',
                    borderRadius: '6px',
                    background: 'var(--dsw-alias-bg-layer-1)',
                    fontSize: '11px',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-all',
                    maxHeight: '100px',
                    overflow: 'auto',
                  }}
                >
                  {apr.argsSummary}
                </pre>
              )}
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                <Button
                  size="sm"
                  data-testid={`approve-once-${apr.approvalId}`}
                  disabled={busyApprovalId === apr.approvalId}
                  onClick={() => void handleApprove(apr.approvalId, 'allow_once')}
                >
                  {props.t('approveOnceBtn')}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  data-testid={`approve-task-${apr.approvalId}`}
                  disabled={busyApprovalId === apr.approvalId}
                  onClick={() => void handleApprove(apr.approvalId, 'allow_task')}
                >
                  {props.t('approveTaskBtn')}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  data-testid={`deny-approval-${apr.approvalId}`}
                  disabled={busyApprovalId === apr.approvalId}
                  onClick={() => void handleApprove(apr.approvalId, 'deny')}
                >
                  {props.t('denyBtn')}
                </Button>
              </div>
            </div>
          ))}
        </section>
      )}

      {/* 2. Local Repo Mounts Management */}
      <section data-testid="execution-repo-mounts" style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
          <span style={{ fontSize: '11.5px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' }}>
            {props.t('executionRepoMountTitle')}
          </span>
          {props.onAddMount && (
            <Button size="sm" variant="outline" data-testid="execution-add-mount-btn" onClick={props.onAddMount}>
              {props.t('mountAddBtn')}
            </Button>
          )}
        </div>
        {props.mounts.length === 0 ? (
          <div style={{ fontSize: '11.5px', color: 'var(--dsw-alias-label-tertiary)', padding: '6px 8px', borderRadius: '8px', background: 'var(--dsw-alias-bg-layer-1)', border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)' }}>
            {props.t('executionRepoMountEmpty')}
          </div>
        ) : (
          props.mounts.map(m => (
            <div
              key={`${m.roomId}:${m.repoKey}`}
              data-testid={`execution-mount-${m.repoKey}`}
              style={{
                padding: '8px 10px',
                borderRadius: '10px',
                background: 'var(--dsw-alias-bg-layer-1)',
                border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                display: 'flex',
                flexDirection: 'column',
                gap: '4px',
                fontSize: '11.5px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <span className="mp-mono" style={{ fontWeight: 500 }}>{m.repoKey}</span>
                <Tag tone={m.isolationMode === 'auto_worktree' ? 'success' : 'neutral'}>
                  {m.isolationMode === 'auto_worktree' ? props.t('executionWorktreeBadge') : m.vcsKind}
                </Tag>
                <span style={{ flex: 1 }} />
                {props.onEditMount && (
                  <button
                    type="button"
                    data-testid={`execution-edit-mount-${m.repoKey}`}
                    onClick={() => props.onEditMount?.(m)}
                    style={{
                      border: 'none',
                      background: 'transparent',
                      padding: '0 2px',
                      fontSize: '11px',
                      fontWeight: 500,
                      color: 'var(--dsw-alias-state-business-primary)',
                      cursor: 'pointer',
                    }}
                  >
                    {props.t('mountEditBtn')}
                  </button>
                )}
                {props.onRemoveMount && (
                  <button
                    type="button"
                    data-testid={`execution-remove-mount-${m.repoKey}`}
                    onClick={() => void props.onRemoveMount?.(m.repoKey)}
                    style={{
                      border: 'none',
                      background: 'transparent',
                      padding: '0 2px',
                      fontSize: '11px',
                      color: 'var(--dsw-alias-label-tertiary)',
                      cursor: 'pointer',
                    }}
                  >
                    {props.t('mountRemoveBtn')}
                  </button>
                )}
              </div>
              <span
                className="mp-mono"
                title={m.localPath}
                style={{
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  fontSize: '11px',
                  color: 'var(--dsw-alias-label-secondary)',
                }}
              >
                {m.localPath}
              </span>
            </div>
          ))
        )}
      </section>

      {/* 3. Execution Runs Selector */}
      {props.runs.length === 0 ? (
        <div style={{ fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)', lineHeight: 1.6 }}>
          {props.t('executionNoRuns')}
        </div>
      ) : (
        <>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {props.runs.map((run) => {
              const selected = activeRun?.runId === run.runId
              return (
                <button
                  key={run.runId}
                  type="button"
                  data-testid={`execution-run-${run.runId}`}
                  onClick={() => {
                    setDiffOpen(false)
                    setNotice(null)
                    props.onSelectRun(run.runId)
                  }}
                  style={{
                    textAlign: 'left',
                    padding: '8px 10px',
                    borderRadius: '10px',
                    cursor: 'pointer',
                    background: selected ? 'var(--dsw-alias-state-business-tertiary)' : 'var(--dsw-alias-bg-layer-1)',
                    border: selected
                      ? '1px solid var(--dsw-alias-state-business-primary)'
                      : 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '4px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <StateDot state={runDotState(run.status)} size={8} />
                    <span className="mp-mono" style={{ fontSize: '12px', fontWeight: 500 }}>
                      @{run.handle}
                    </span>
                    <Tag tone={run.scope === 'task' ? 'info' : 'neutral'}>
                      {run.scope === 'task' ? (run.taskId ?? props.t('executionScopeTask')) : props.t('executionScopeLobby')}
                    </Tag>
                    {run.readOnly && <Tag tone="neutral">{props.t('executionReadOnlyBadge')}</Tag>}
                    {run.worktreePath && <Tag tone="success">{props.t('executionWorktreeBadge')}</Tag>}
                  </div>
                  {(run.branchName || run.cwd) && (
                    <div
                      className="mp-mono"
                      style={{
                        fontSize: '11px',
                        color: 'var(--dsw-alias-label-tertiary)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {run.branchName ? `${run.branchName} · ` : ''}
                      {run.worktreePath ?? run.cwd}
                    </div>
                  )}
                </button>
              )
            })}
          </div>

          {/* 4. Lifecycle Controls for Active Run */}
          {activeRun && (
            <section
              style={{
                padding: '10px',
                borderRadius: '10px',
                background: 'var(--dsw-alias-bg-layer-1)',
                border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
              }}
            >
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="execution-stop-turn-btn"
                  onClick={() => void props.onStopTurn(activeRun.runId)}
                >
                  {props.t('executionStopTurnBtn')}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="execution-reset-session-btn"
                  onClick={() => void handleReset()}
                >
                  {props.t('executionResetSessionBtn')}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="execution-diff-btn"
                  onClick={() => void handleToggleDiff()}
                >
                  {diffOpen ? props.t('executionHideDiffBtn') : props.t('executionViewDiffBtn')}
                </Button>
                {activeRun.worktreePath && activeRun.status !== 'archived' && (
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid="execution-cleanup-worktree-btn"
                    onClick={() => void handleCleanup(dirtyConfirmRunId === activeRun.runId)}
                  >
                    {dirtyConfirmRunId === activeRun.runId
                      ? props.t('executionForceCleanupBtn')
                      : props.t('executionCleanupWorktreeBtn')}
                  </Button>
                )}
              </div>

              {notice && (
                <div style={{ fontSize: '11.5px', color: 'var(--dsw-alias-state-warn-primary, #d97706)' }}>
                  {notice}
                </div>
              )}

              {diffOpen && diffData && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  {diffData.files.length === 0 ? (
                    <div style={{ fontSize: '11.5px', color: 'var(--dsw-alias-label-tertiary)' }}>
                      {props.t('executionDiffEmpty')}
                    </div>
                  ) : (
                    <>
                      <div className="mp-mono" style={{ fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' }}>
                        {diffData.files.map(f => `${f.status} ${f.path}`).join('\n')}
                      </div>
                      {diffData.diffText && (
                        <pre
                          className="mp-mono"
                          style={{
                            margin: 0,
                            padding: '8px',
                            borderRadius: '6px',
                            background: 'var(--dsw-alias-bg-module-platform)',
                            fontSize: '11px',
                            maxHeight: '220px',
                            overflow: 'auto',
                            whiteSpace: 'pre-wrap',
                            wordBreak: 'break-all',
                          }}
                        >
                          {diffData.diffText}
                        </pre>
                      )}
                    </>
                  )}
                </div>
              )}

              {/* Live Execution Stream */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <div style={{ fontSize: '11px', fontWeight: 500, color: 'var(--dsw-alias-label-tertiary)' }}>
                  {props.t('executionStreamTitle')}
                </div>
                {streamEvents.length === 0 ? (
                  <div style={{ fontSize: '11.5px', color: 'var(--dsw-alias-label-tertiary)' }}>
                    {props.t('executionStreamEmpty')}
                  </div>
                ) : (
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '4px',
                      maxHeight: '240px',
                      overflowY: 'auto',
                    }}
                  >
                    {streamEvents.map((ev, idx) => (
                      <div
                        key={`${ev.ts}-${idx}`}
                        className="mp-mono"
                        style={{
                          fontSize: '11px',
                          lineHeight: 1.45,
                          color: ev.isError
                            ? 'var(--dsw-alias-state-error-primary, #dc2626)'
                            : 'var(--dsw-alias-label-secondary)',
                          wordBreak: 'break-word',
                        }}
                      >
                        [{ev.kind}] {ev.summary}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {props.onOpenLegacySession && (
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    data-testid="execution-open-legacy-session-btn"
                    onClick={() => props.onOpenLegacySession?.(activeRun.actorId)}
                    style={{
                      border: 'none',
                      background: 'transparent',
                      padding: 0,
                      cursor: 'pointer',
                      fontSize: '11px',
                      color: 'var(--dsw-alias-label-tertiary)',
                      textDecoration: 'underline',
                    }}
                  >
                    {props.t('executionOpenLegacySessionBtn')}
                  </button>
                </div>
              )}
            </section>
          )}
        </>
      )}
    </div>
  )
}
