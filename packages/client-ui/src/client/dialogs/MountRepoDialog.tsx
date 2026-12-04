import { useEffect, useState } from 'react'
import { Button, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  RepoKeySchema,
  type LocalRepoMount,
  type LocalWorkspaceSummary,
  type RepoIsolationMode,
  type RepoKey,
  type RoomId,
} from 'openpals-protocol'
import { formatUiError, type OpenPalsLocaleKey } from '../i18n.js'
import { DialogErrorBox, ModalHeaderRow } from './RoomDialogs.js'

const MONO_FONT = 'var(--dsw-font-markdown-code-block, ui-monospace, SFMono-Regular, Menlo, monospace)'

function normalizePathKey(rawPath: string): string {
  return rawPath.trim().replace(/[\\/]+$/, '')
}

export function MountRepoDialog(props: {
  readonly roomId: RoomId
  readonly existingMounts: readonly LocalRepoMount[]
  readonly editingMount?: LocalRepoMount
  readonly localWorkspaces?: readonly LocalWorkspaceSummary[]
  readonly onClose: () => void
  readonly onPickDirectory?: () => Promise<string | null>
  readonly onSave: (input: {
    roomId: RoomId
    repoKey: RepoKey
    localPath: string
    isolationMode: RepoIsolationMode
    allowLobbyWrite?: boolean
    setupCommand?: string
  }) => Promise<unknown>
  readonly t: (k: OpenPalsLocaleKey) => string
}) {
  const workspaces = props.localWorkspaces ?? []
  const isEditing = Boolean(props.editingMount)
  const hasDefaultMount = props.existingMounts.some(m => m.repoKey === 'default')
  const showRepoKeyField = isEditing
    ? props.editingMount!.repoKey !== 'default' || props.existingMounts.length > 1
    : hasDefaultMount

  const [repoKey, setRepoKey] = useState<string>(
    props.editingMount?.repoKey ?? (hasDefaultMount ? '' : 'default'),
  )
  const [localPath, setLocalPath] = useState<string>(
    props.editingMount?.localPath ?? workspaces[0]?.path ?? '',
  )
  const [pathEdited, setPathEdited] = useState(Boolean(props.editingMount))
  const [pathFocused, setPathFocused] = useState(false)
  const [dropdownOpen, setDropdownOpen] = useState(false)
  const [isolationMode, setIsolationMode] = useState<RepoIsolationMode>(
    props.editingMount?.isolationMode ?? 'auto_worktree',
  )
  const [allowLobbyWrite, setAllowLobbyWrite] = useState<boolean>(
    props.editingMount?.allowLobbyWrite ?? false,
  )
  const [setupCommand, setSetupCommand] = useState<string>(
    props.editingMount?.setupCommand ?? '',
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!pathEdited && localPath === '' && workspaces.length > 0) {
      setLocalPath(workspaces[0]!.path)
    }
  }, [workspaces, pathEdited, localPath])

  const normalizedRepoKey = (showRepoKeyField ? repoKey : (props.editingMount?.repoKey ?? 'default'))
    .trim()
    .toLowerCase()
  const repoKeyValid = RepoKeySchema.safeParse(normalizedRepoKey).success
  const canSubmit = repoKeyValid && localPath.trim().length > 0 && !busy

  const applyPath = (nextPath: string) => {
    setLocalPath(nextPath)
    setPathEdited(true)
    setDropdownOpen(false)
  }

  const handleBrowse = async () => {
    if (!props.onPickDirectory) return
    const chosen = await props.onPickDirectory()
    if (chosen) applyPath(chosen)
  }

  const handleConfirm = async () => {
    if (!canSubmit) return
    setBusy(true)
    setError(null)
    try {
      await props.onSave({
        roomId: props.roomId,
        repoKey: normalizedRepoKey as RepoKey,
        localPath: localPath.trim(),
        isolationMode,
        allowLobbyWrite,
        ...(setupCommand.trim() ? { setupCommand: setupCommand.trim() } : {}),
      })
      props.onClose()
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
      title={props.t('mountDialogTitle')}
      className="mp-modal"
    >
      <ModalHeaderRow
        title={props.t('mountDialogTitle')}
        closeLabel={props.t('closeDialogLabel')}
        onClose={props.onClose}
      />

      <div style={{ padding: '0 24px 20px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <div style={{ fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)', marginTop: '-4px' }}>
          {props.t('mountDialogDesc')}
        </div>

        {showRepoKeyField && (
          <label style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
              <span>{props.t('mountRepoKeyLabel')}</span>
              <span style={{ fontSize: '11px', fontWeight: 400, color: 'var(--dsw-alias-label-tertiary)' }}>
                {props.t('mountRepoKeyHint')}
              </span>
            </div>
            <Input
              data-testid="mount-repo-key-input"
              value={repoKey}
              disabled={isEditing}
              placeholder={props.t('mountRepoKeyPlaceholder')}
              onChange={e => setRepoKey(e.target.value)}
            />
          </label>
        )}

        {/* Local Directory Picker */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12px' }}>
          <span style={{ fontWeight: 500, color: 'var(--dsw-alias-label-primary)' }}>
            {props.t('mountLocalPathLabel')}
          </span>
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
                border: pathFocused || dropdownOpen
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
                data-testid="mount-local-path-input"
                value={localPath}
                placeholder={props.t('agentWorkspacePlaceholder')}
                onFocus={() => setPathFocused(true)}
                onBlur={() => setPathFocused(false)}
                onChange={e => applyPath(e.target.value)}
                style={{
                  flex: 1,
                  minWidth: 0,
                  border: 'none',
                  outline: 'none',
                  background: 'transparent',
                  color: 'var(--dsw-alias-label-primary)',
                  fontFamily: MONO_FONT,
                  fontSize: '12px',
                }}
              />
              {workspaces.length > 0 && (
                <button
                  type="button"
                  data-testid="mount-workspace-select"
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
              data-testid="mount-workspace-menu"
              style={{
                borderRadius: 'var(--dsw-radius-md, 12px)',
                border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)',
                background: 'var(--dsw-alias-bg-layer-1)',
                boxShadow: 'var(--mp-elevation-soft)',
                padding: '4px',
                display: 'flex',
                flexDirection: 'column',
                gap: '2px',
                maxHeight: '150px',
                overflowY: 'auto',
              }}
            >
              {workspaces.map((ws) => {
                const active = normalizePathKey(localPath) === normalizePathKey(ws.path)
                return (
                  <button
                    key={ws.path}
                    type="button"
                    onClick={() => applyPath(ws.path)}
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

        {/* Isolation Strategy Radio Cards */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <span style={{ fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' }}>
            {props.t('mountIsolationLabel')}
          </span>
          {(
            [
              {
                mode: 'auto_worktree' as const,
                title: props.t('mountIsoWorktreeTitle'),
                desc: props.t('mountIsoWorktreeDesc'),
              },
              {
                mode: 'direct_dir' as const,
                title: props.t('mountIsoDirectTitle'),
                desc: props.t('mountIsoDirectDesc'),
              },
            ]
          ).map((opt) => {
            const active = isolationMode === opt.mode
            return (
              <button
                key={opt.mode}
                type="button"
                data-testid={`mount-isolation-${opt.mode}`}
                onClick={() => setIsolationMode(opt.mode)}
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '10px',
                  padding: '10px 12px',
                  borderRadius: '12px',
                  border: active
                    ? '1.5px solid var(--dsw-alias-state-business-primary)'
                    : 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                  background: active
                    ? 'var(--dsw-alias-state-business-bg, rgba(65, 118, 230, 0.08))'
                    : 'var(--dsw-alias-bg-layer-1)',
                  cursor: 'pointer',
                  textAlign: 'left',
                }}
              >
                <span
                  aria-hidden="true"
                  style={{
                    width: '14px',
                    height: '14px',
                    marginTop: '2px',
                    borderRadius: '50%',
                    flexShrink: 0,
                    border: active
                      ? '4px solid var(--dsw-alias-state-business-primary)'
                      : '1.5px solid var(--dsw-alias-border-l4)',
                    background: 'var(--dsw-alias-bg-base)',
                    boxSizing: 'border-box',
                  }}
                />
                <span style={{ display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 }}>
                  <span style={{ fontSize: '12.5px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' }}>
                    {opt.title}
                  </span>
                  <span style={{ fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-secondary)' }}>
                    {opt.desc}
                  </span>
                </span>
              </button>
            )
          })}
        </div>

        {/* Optional Setup Command & Lobby Write Escape Hatch */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span>{props.t('mountSetupCmdLabel')}</span>
              <span style={{ color: 'var(--dsw-alias-label-tertiary)' }}>{props.t('optionalTag')}</span>
            </div>
            <Input
              data-testid="mount-setup-cmd-input"
              value={setupCommand}
              placeholder={props.t('mountSetupCmdPlaceholder')}
              onChange={e => setSetupCommand(e.target.value)}
            />
          </label>

          {isolationMode === 'direct_dir' && (
            <label
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                fontSize: '11.5px',
                color: 'var(--dsw-alias-label-secondary)',
                cursor: 'pointer',
              }}
            >
              <input
                type="checkbox"
                checked={allowLobbyWrite}
                onChange={e => setAllowLobbyWrite(e.target.checked)}
              />
              <span>{props.t('mountAllowLobbyWriteLabel')}</span>
            </label>
          )}
        </div>

        <DialogErrorBox message={error} />

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', paddingTop: '4px' }}>
          <Button variant="ghost" onClick={props.onClose}>
            {props.t('cancelBtn')}
          </Button>
          <Button
            variant="primary"
            data-testid="mount-repo-confirm"
            disabled={!canSubmit}
            onClick={() => void handleConfirm()}
          >
            {props.t('mountSaveBtn')}
          </Button>
        </div>
      </div>
    </Modal>
  )
}
