import { useMemo, useState } from 'react'
import { Button, Input, Modal, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  HANDLE_PATTERN,
  type Handle,
  type LocalRepoMount,
  type LocalWorkspaceSummary,
  type RepoKey,
  type RoomId,
} from 'openpals-protocol'
import { formatUiError, type OpenPalsLocaleKey } from '../i18n.js'
import { useImeCompositionGuard } from '../ime-utils.js'
import { suggestAgentHandle } from '../model.js'
import { DialogErrorBox, ModalHeaderRow } from './RoomDialogs.js'

export { suggestAgentHandle }

const MONO_FONT = 'var(--dsw-font-markdown-code-block, ui-monospace, SFMono-Regular, Menlo, monospace)'

function normalizePathKey(rawPath: string): string {
  return rawPath.trim().replace(/[\\/]+$/, '')
}

function shortenPath(rawPath: string): string {
  return rawPath.replace(/^\/Users\/[^/]+/, '~').replace(/^\/home\/[^/]+/, '~')
}

export function BindAgentDialog(props: {
  readonly roomId: RoomId
  readonly roomMounts?: readonly LocalRepoMount[]
  readonly existingRoomAgentCount?: number
  readonly localWorkspaces?: readonly LocalWorkspaceSummary[]
  readonly ownerHandle?: string
  readonly existingHandles?: ReadonlySet<string>
  readonly takenByOthersHandles?: ReadonlySet<string>
  readonly onClose: () => void
  readonly onManageMounts?: (editingMount?: LocalRepoMount) => void
  readonly onPickDirectory?: () => Promise<string | null>
  readonly onBind: (input: {
    roomId: RoomId
    handle: Handle
    displayName: string
    roleSummary: string
    workspacePath?: string
    allowedRepoKeys?: RepoKey[]
    agentPreset?: string
    dailyTokenLimit?: number
  }) => Promise<unknown>
  readonly t: (k: OpenPalsLocaleKey) => string
}) {
  const mounts = props.roomMounts ?? []
  const workspaces = props.localWorkspaces ?? []
  const personaPool = useMemo(
    () => props.t('agentPersonaPool').split(',').map(s => s.trim()).filter(Boolean),
    [props.t],
  )

  const [handle, setHandle] = useState(() =>
    suggestAgentHandle({
      personaPool,
      ownerHandle: props.ownerHandle,
      existingHandles: props.existingHandles,
    }),
  )
  const [handleFocused, setHandleFocused] = useState(false)
  // State C (no room mounts yet): optional first-time directory association, empty by default
  const [workspacePath, setWorkspacePath] = useState('')
  const [wsFocused, setWsFocused] = useState(false)
  const [dropdownOpen, setDropdownOpen] = useState(false)
  // State B (multiple room mounts): selected allowed repo keys (default = all)
  const [selectedRepoKeys, setSelectedRepoKeys] = useState<Set<RepoKey>>(
    () => new Set(mounts.map(m => m.repoKey)),
  )
  const [roleSummary, setRoleSummary] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const handleIme = useImeCompositionGuard()
  const roleIme = useImeCompositionGuard()

  const applyWorkspacePath = (nextPath: string) => {
    setWorkspacePath(nextPath)
    setDropdownOpen(false)
  }

  const handleShuffleName = () => {
    setHandle(prev =>
      suggestAgentHandle({
        personaPool,
        ownerHandle: props.ownerHandle,
        existingHandles: props.existingHandles,
        excludeCurrent: prev,
      }),
    )
  }

  const toggleRepoKey = (key: RepoKey) => {
    setSelectedRepoKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const normalizedHandle = handle.trim().replace(/^@+/, '').toLowerCase()
  const formatValid = HANDLE_PATTERN.test(normalizedHandle)
  const isTakenByOther = formatValid && Boolean(props.takenByOthersHandles?.has(normalizedHandle))
  const canSubmit = formatValid && !isTakenByOther && !busy

  const singleMount = mounts.length === 1 ? mounts[0] : undefined
  const showDirectDirHint = Boolean(
    singleMount
    && singleMount.isolationMode === 'direct_dir'
    && (props.existingRoomAgentCount ?? 0) > 0,
  )

  const isDiscussionOnly = mounts.length === 0 && workspacePath.trim().length === 0

  const handleBrowse = async () => {
    if (!props.onPickDirectory) return
    const chosen = await props.onPickDirectory()
    if (chosen) applyWorkspacePath(chosen)
  }

  const handleConfirm = async () => {
    if (!canSubmit) return
    setBusy(true)
    setError(null)
    try {
      const trimmedPath = mounts.length === 0 ? workspacePath.trim() : ''
      const allSelected = mounts.length > 1 && selectedRepoKeys.size === mounts.length
      const allowedRepoKeys = mounts.length > 1 && !allSelected && selectedRepoKeys.size > 0
        ? [...selectedRepoKeys]
        : undefined
      await props.onBind({
        roomId: props.roomId,
        handle: normalizedHandle as Handle,
        displayName: `@${normalizedHandle}`,
        roleSummary: roleSummary.trim(),
        ...(trimmedPath ? { workspacePath: trimmedPath } : {}),
        ...(allowedRepoKeys ? { allowedRepoKeys } : {}),
      })
    } catch (err) {
      setError(formatUiError(err instanceof Error ? err.message : String(err), props.t))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      headless
      onClose={props.onClose}
      title={props.t('bindDialogTitle')}
      className="mp-modal"
    >
      <ModalHeaderRow
        title={props.t('bindDialogTitle')}
        closeLabel={props.t('closeDialogLabel')}
        onClose={props.onClose}
      />

      <div style={{ padding: '0 24px 20px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <div style={{ fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)', marginTop: '-4px' }}>
          {props.t('bindDialogDesc')}
        </div>

        {/* 1. Agent Name (CJK + Persona Shuffle) */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '8px' }}>
            <span style={{ fontSize: '12.5px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' }}>
              {props.t('agentHandleLabel')}
            </span>
            <span style={{ fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' }}>
              {props.t('agentHandleHint')}
            </span>
          </div>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              padding: '0 10px',
              height: '38px',
              borderRadius: 'var(--dsw-radius-md, 12px)',
              background: 'var(--dsw-alias-bg-layer-1)',
              border: isTakenByOther
                ? '1px solid var(--dsw-alias-state-error-primary, #dc2626)'
                : handleFocused
                  ? '1.5px solid var(--dsw-alias-state-business-primary)'
                  : 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)',
            }}
          >
            <span style={{ fontWeight: 500, fontSize: '13.5px', color: 'var(--dsw-alias-label-tertiary)', userSelect: 'none' }}>
              @
            </span>
            <input
              data-testid="bind-agent-handle-input"
              data-modal-autofocus
              value={handle}
              placeholder={props.t('agentHandlePlaceholder')}
              onFocus={() => setHandleFocused(true)}
              onBlur={() => setHandleFocused(false)}
              onChange={e => setHandle(e.target.value)}
              {...handleIme.compositionProps}
              onKeyDown={(e) => {
                if (handleIme.isImeEvent(e)) return
                if (e.key === 'Enter' && canSubmit) {
                  e.preventDefault()
                  void handleConfirm()
                }
              }}
              style={{
                flex: 1,
                minWidth: 0,
                border: 'none',
                outline: 'none',
                background: 'transparent',
                color: 'var(--dsw-alias-label-primary)',
                fontFamily: 'inherit',
                fontSize: '13.5px',
                fontWeight: 500,
              }}
            />
            {normalizedHandle.length > 0 && (
              <span
                style={{
                  fontSize: '11px',
                  fontWeight: 500,
                  flexShrink: 0,
                  color: isTakenByOther
                    ? 'var(--dsw-alias-state-error-primary, #dc2626)'
                    : formatValid
                      ? 'var(--dsw-alias-state-success-primary, #059669)'
                      : 'var(--dsw-alias-label-tertiary)',
                }}
              >
                {isTakenByOther
                  ? props.t('handleTakenTag')
                  : formatValid
                    ? props.t('handleAvailableTag')
                    : props.t('handleFormatTag')}
              </span>
            )}
            <button
              type="button"
              data-testid="bind-agent-shuffle-name"
              title={props.t('agentShuffleNameTitle')}
              aria-label={props.t('agentShuffleNameTitle')}
              onClick={handleShuffleName}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: '22px',
                height: '22px',
                borderRadius: '4px',
                border: 'none',
                background: 'transparent',
                color: 'var(--dsw-alias-label-tertiary)',
                cursor: 'pointer',
                flexShrink: 0,
                padding: 0,
              }}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M13.2 8A5.2 5.2 0 1 1 11.68 4.32M13.2 2.8V5.6H10.4"
                  stroke="currentColor"
                  strokeWidth="1.35"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          </div>
        </div>

        {/* 2. Optional 1-line Role Summary */}
        <label style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
            <span>{props.t('agentRoleLabel')}</span>
            <span style={{ fontSize: '11px', fontWeight: 400, color: 'var(--dsw-alias-label-tertiary)' }}>
              {props.t('optionalTag')}
            </span>
          </div>
          <Input
            data-testid="bind-agent-role-input"
            value={roleSummary}
            placeholder={props.t('agentRolePlaceholder')}
            onChange={e => setRoleSummary(e.target.value)}
            {...roleIme.compositionProps}
            onKeyDown={(e) => {
              if (roleIme.isImeEvent(e)) return
              if (e.key === 'Enter' && canSubmit) {
                e.preventDefault()
                void handleConfirm()
              }
            }}
          />
        </label>

        {/* 3. Adaptive Room Repo Mount Section (State A / B / C) */}
        {singleMount && (
          <div data-testid="bind-agent-mount-summary" style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
              <span style={{ fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' }}>
                {props.t('bindRoomMountLabel')}
              </span>
              {props.onManageMounts && (
                <button
                  type="button"
                  data-testid="bind-agent-change-mount"
                  onClick={() => props.onManageMounts?.(singleMount)}
                  style={{
                    border: 'none',
                    background: 'transparent',
                    padding: 0,
                    fontSize: '11.5px',
                    fontWeight: 500,
                    color: 'var(--dsw-alias-state-business-primary)',
                    cursor: 'pointer',
                  }}
                >
                  {props.t('bindChangeMountBtn')}
                </button>
              )}
            </div>
            <div
              style={{
                padding: '10px 12px',
                borderRadius: 'var(--dsw-radius-md, 12px)',
                background: 'var(--dsw-alias-bg-layer-1)',
                border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                display: 'flex',
                flexDirection: 'column',
                gap: '6px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flexShrink: 0, color: 'var(--dsw-alias-label-tertiary)' }}>
                  <path d="M2 4.5C2 3.67 2.67 3 3.5 3H6.17C6.57 3 6.95 3.16 7.23 3.44L8.06 4.27C8.34 4.55 8.72 4.7 9.12 4.7H12.5C13.33 4.7 14 5.37 14 6.2V11.5C14 12.33 13.33 13 12.5 13H3.5C2.67 13 2 12.33 2 11.5V4.5Z" stroke="currentColor" strokeWidth="1.35" />
                </svg>
                <span
                  title={singleMount.localPath}
                  style={{
                    fontFamily: MONO_FONT,
                    fontSize: '12px',
                    fontWeight: 500,
                    color: 'var(--dsw-alias-label-primary)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {shortenPath(singleMount.localPath)}
                </span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                <Tag tone={singleMount.isolationMode === 'auto_worktree' ? 'success' : 'neutral'}>
                  {singleMount.isolationMode === 'auto_worktree'
                    ? props.t('bindWorktreeBadge')
                    : props.t('bindDirectDirBadge')}
                </Tag>
                <span style={{ fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' }}>
                  {singleMount.isolationMode === 'auto_worktree'
                    ? props.t('bindWorktreeNoConflictNote')
                    : props.t('bindDirectDirNote')}
                </span>
              </div>
            </div>
            {showDirectDirHint && (
              <span style={{ fontSize: '11px', color: 'var(--dsw-alias-state-warn-label)' }}>
                {props.t('agentDirectDirWarnHint')}
              </span>
            )}
          </div>
        )}

        {mounts.length > 1 && (
          <div data-testid="bind-agent-multi-mount" style={{ display: 'flex', flexDirection: 'column', gap: '8px', fontSize: '12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
              <span style={{ fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' }}>
                {props.t('bindAllowedReposLabel')}
              </span>
              {props.onManageMounts && (
                <button
                  type="button"
                  data-testid="bind-agent-manage-mounts"
                  onClick={() => props.onManageMounts?.()}
                  style={{
                    border: 'none',
                    background: 'transparent',
                    padding: 0,
                    fontSize: '11.5px',
                    fontWeight: 500,
                    color: 'var(--dsw-alias-state-business-primary)',
                    cursor: 'pointer',
                  }}
                >
                  {props.t('bindManageMountsBtn')}
                </button>
              )}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              {mounts.map((m) => {
                const checked = selectedRepoKeys.has(m.repoKey)
                return (
                  <button
                    key={m.repoKey}
                    type="button"
                    data-testid={`bind-repo-option-${m.repoKey}`}
                    onClick={() => toggleRepoKey(m.repoKey)}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      padding: '7px 10px',
                      borderRadius: '10px',
                      border: checked
                        ? '1px solid var(--dsw-alias-state-business-primary)'
                        : 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                      background: checked
                        ? 'var(--dsw-alias-state-business-bg, rgba(65, 118, 230, 0.08))'
                        : 'var(--dsw-alias-bg-layer-1)',
                      cursor: 'pointer',
                      textAlign: 'left',
                    }}
                  >
                    <input type="checkbox" readOnly checked={checked} style={{ pointerEvents: 'none' }} />
                    <span style={{ fontFamily: MONO_FONT, fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' }}>
                      {m.repoKey}
                    </span>
                    <span
                      title={m.localPath}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        fontFamily: MONO_FONT,
                        fontSize: '11px',
                        color: 'var(--dsw-alias-label-tertiary)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {shortenPath(m.localPath)}
                    </span>
                    <Tag tone={m.isolationMode === 'auto_worktree' ? 'success' : 'neutral'}>
                      {m.isolationMode === 'auto_worktree' ? props.t('executionWorktreeBadge') : m.vcsKind}
                    </Tag>
                  </button>
                )
              })}
            </div>
          </div>
        )}

        {mounts.length === 0 && (
          <div data-testid="bind-agent-optional-mount" style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
              <span style={{ fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' }}>
                {props.t('bindOptionalMountLabel')}
              </span>
              <span style={{ fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' }}>
                {props.t('optionalTag')}
              </span>
            </div>
            <div style={{ fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary)' }}>
              {props.t('bindOptionalMountHint')}
            </div>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
              <div
                style={{
                  flex: 1,
                  minWidth: 0,
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  height: '36px',
                  padding: '0 10px',
                  borderRadius: 'var(--dsw-radius-md, 12px)',
                  background: 'var(--dsw-alias-bg-layer-1)',
                  border: wsFocused || dropdownOpen
                    ? '1px solid var(--dsw-alias-state-business-primary)'
                    : 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)',
                }}
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 16 16"
                  fill="none"
                  aria-hidden="true"
                  style={{ flexShrink: 0, color: 'var(--dsw-alias-label-tertiary)' }}
                >
                  <path
                    d="M2 4.5C2 3.67 2.67 3 3.5 3H6.17C6.57 3 6.95 3.16 7.23 3.44L8.06 4.27C8.34 4.55 8.72 4.7 9.12 4.7H12.5C13.33 4.7 14 5.37 14 6.2V11.5C14 12.33 13.33 13 12.5 13H3.5C2.67 13 2 12.33 2 11.5V4.5Z"
                    stroke="currentColor"
                    strokeWidth="1.35"
                  />
                </svg>
                <input
                  data-testid="bind-agent-workspace-input"
                  value={workspacePath}
                  placeholder={props.t('bindOptionalMountPlaceholder')}
                  onFocus={() => setWsFocused(true)}
                  onBlur={() => setWsFocused(false)}
                  onChange={e => applyWorkspacePath(e.target.value)}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    border: 'none',
                    outline: 'none',
                    background: 'transparent',
                    color: 'var(--dsw-alias-label-primary)',
                    fontFamily: workspacePath ? MONO_FONT : 'inherit',
                    fontSize: '12px',
                  }}
                />
                {workspaces.length > 0 && (
                  <button
                    type="button"
                    data-testid="bind-agent-workspace-select"
                    onClick={() => setDropdownOpen(v => !v)}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      width: '22px',
                      height: '22px',
                      borderRadius: '4px',
                      border: 'none',
                      background: 'transparent',
                      color: 'var(--dsw-alias-label-tertiary)',
                      cursor: 'pointer',
                      flexShrink: 0,
                      padding: 0,
                    }}
                  >
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                      <path d="M4.5 6.5L8 10L11.5 6.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </button>
                )}
              </div>

              {props.onPickDirectory && (
                <Button size="sm" variant="outline" onClick={() => void handleBrowse()}>
                  {props.t('browseDirBtn')}
                </Button>
              )}
            </div>

            {dropdownOpen && workspaces.length > 0 && (
              <div
                data-testid="bind-agent-workspace-menu"
                style={{
                  borderRadius: 'var(--dsw-radius-md, 12px)',
                  border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)',
                  background: 'var(--dsw-alias-bg-layer-1)',
                  boxShadow: 'var(--mp-elevation-soft)',
                  padding: '4px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '2px',
                  maxHeight: '160px',
                  overflowY: 'auto',
                }}
              >
                {workspaces.map((ws) => {
                  const active = normalizePathKey(workspacePath) === normalizePathKey(ws.path)
                  return (
                    <button
                      key={ws.path}
                      type="button"
                      onClick={() => applyWorkspacePath(ws.path)}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '8px',
                        padding: '6px 8px',
                        borderRadius: '8px',
                        border: 'none',
                        background: active ? 'var(--dsw-alias-interactive-bg-active, rgba(0, 0, 0, 0.05))' : 'transparent',
                        color: 'var(--dsw-alias-label-primary)',
                        cursor: 'pointer',
                        textAlign: 'left',
                      }}
                    >
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '1px', minWidth: 0 }}>
                        <span style={{ fontSize: '12px', fontWeight: active ? 600 : 400 }}>{ws.title}</span>
                        <span
                          style={{
                            fontSize: '10.5px',
                            color: 'var(--dsw-alias-label-tertiary)',
                            fontFamily: MONO_FONT,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {ws.path}
                        </span>
                      </div>
                      {active && <span style={{ fontSize: '12px', color: 'var(--dsw-alias-state-business-primary)' }}>✓</span>}
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {/* Calm 1-line local security note */}
        <div
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: '6px',
            fontSize: '11px',
            lineHeight: '16px',
            color: 'var(--dsw-alias-label-tertiary)',
            paddingTop: '2px',
          }}
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flexShrink: 0, marginTop: '1px' }}>
            <rect x="3.2" y="7.2" width="9.6" height="6.6" rx="1.8" stroke="currentColor" strokeWidth="1.3" />
            <path d="M5.4 7.2V5.2C5.4 3.76 6.56 2.6 8 2.6C9.44 2.6 10.6 3.76 10.6 5.2V7.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
          </svg>
          <span>{isDiscussionOnly ? props.t('bindDiscussionSafetyNote') : props.t('bindSafetyNote')}</span>
        </div>

        <DialogErrorBox message={error} />

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', paddingTop: '4px' }}>
          <Button variant="ghost" onClick={props.onClose}>
            {props.t('cancelBtn')}
          </Button>
          <Button
            variant="primary"
            data-testid="bind-agent-confirm"
            disabled={!canSubmit}
            onClick={() => void handleConfirm()}
          >
            {props.t('bindConfirmBtn')}
          </Button>
        </div>
      </div>
    </Modal>
  )
}
