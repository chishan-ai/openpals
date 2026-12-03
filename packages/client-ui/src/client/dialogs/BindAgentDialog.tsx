import { useEffect, useMemo, useState } from 'react'
import { Button, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  HANDLE_PATTERN,
  type Handle,
  type LocalWorkspaceSummary,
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

export function BindAgentDialog(props: {
  readonly roomId: RoomId
  readonly localWorkspaces?: readonly LocalWorkspaceSummary[]
  readonly ownerHandle?: string
  readonly existingHandles?: ReadonlySet<string>
  readonly takenByOthersHandles?: ReadonlySet<string>
  readonly boundWorkspacePaths?: readonly string[]
  readonly onClose: () => void
  readonly onPickDirectory?: () => Promise<string | null>
  readonly onBind: (input: {
    roomId: RoomId
    handle: Handle
    displayName: string
    roleSummary: string
    workspacePath: string
    agentPreset?: string
    dailyTokenLimit?: number
  }) => Promise<unknown>
  readonly t: (k: OpenPalsLocaleKey) => string
}) {
  const workspaces = props.localWorkspaces ?? []
  const initialPath = workspaces[0]?.path ?? ''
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
  const [workspacePath, setWorkspacePath] = useState(initialPath)
  const [workspaceEdited, setWorkspaceEdited] = useState(false)
  const [wsFocused, setWsFocused] = useState(false)
  const [dropdownOpen, setDropdownOpen] = useState(false)
  const [roleSummary, setRoleSummary] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const handleIme = useImeCompositionGuard()
  const roleIme = useImeCompositionGuard()

  useEffect(() => {
    if (!workspaceEdited && workspacePath === '' && workspaces.length > 0) {
      setWorkspacePath(workspaces[0]!.path)
    }
  }, [workspaces, workspaceEdited, workspacePath])

  const applyWorkspacePath = (nextPath: string) => {
    setWorkspacePath(nextPath)
    setWorkspaceEdited(true)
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

  const normalizedHandle = handle.trim().replace(/^@+/, '').toLowerCase()
  const formatValid = HANDLE_PATTERN.test(normalizedHandle)
  const isTakenByOther = formatValid && Boolean(props.takenByOthersHandles?.has(normalizedHandle))
  const canSubmit = formatValid && !isTakenByOther && workspacePath.trim().length > 0 && !busy

  const isSharedDir = useMemo(() => {
    const key = normalizePathKey(workspacePath)
    if (!key || !props.boundWorkspacePaths?.length) return false
    return props.boundWorkspacePaths.some(p => normalizePathKey(p) === key)
  }, [workspacePath, props.boundWorkspacePaths])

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
      await props.onBind({
        roomId: props.roomId,
        handle: normalizedHandle as Handle,
        displayName: `@${normalizedHandle}`,
        roleSummary: roleSummary.trim(),
        workspacePath: workspacePath.trim(),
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
              height: '36px',
              borderRadius: 'var(--dsw-radius-md, 12px)',
              background: 'var(--dsw-alias-bg-layer-1)',
              border: isTakenByOther
                ? '1px solid var(--dsw-alias-state-error-primary, #dc2626)'
                : handleFocused
                  ? '1px solid var(--dsw-alias-state-business-primary)'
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

        {/* 2. Local Project Directory Combobox */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12px' }}>
          <span style={{ fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' }}>
            {props.t('agentWorkspaceLabel')}
          </span>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <div
              style={{
                flex: 1,
                minWidth: 0,
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                height: '34px',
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
                placeholder={props.t('agentWorkspacePlaceholder')}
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
                  fontFamily: MONO_FONT,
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

          {isSharedDir && (
            <span style={{ fontSize: '11px', color: 'var(--dsw-alias-state-warn-label)' }}>
              {props.t('agentSharedDirHint')}
            </span>
          )}
        </div>

        {/* 3. Optional 1-line Role Summary */}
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

        {/* Calm 1-line local security note */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            fontSize: '11px',
            lineHeight: '16px',
            color: 'var(--dsw-alias-label-tertiary)',
            paddingTop: '2px',
          }}
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
            <rect x="3.2" y="7.2" width="9.6" height="6.6" rx="1.8" stroke="currentColor" strokeWidth="1.3" />
            <path d="M5.4 7.2V5.2C5.4 3.76 6.56 2.6 8 2.6C9.44 2.6 10.6 3.76 10.6 5.2V7.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
          </svg>
          <span>{props.t('bindSafetyNote')}</span>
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
