import { useEffect, useMemo, useState } from 'react'
import { Button, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { HANDLE_PATTERN, type Handle, type LocalWorkspaceSummary, type RoomId } from '@dsh-multiplayer/protocol'
import type { MultiplayerLocaleKey } from '../i18n.js'
import { suggestAgentHandle } from '../model.js'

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
    dailyTokenLimit?: number
  }) => Promise<unknown>
  readonly t: (k: MultiplayerLocaleKey) => string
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

  // Seed default workspace if `localWorkspaces` resolves right after opening dialog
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
    try {
      await props.onBind({
        roomId: props.roomId,
        handle: normalizedHandle as Handle,
        displayName: `@${normalizedHandle}`,
        roleSummary: roleSummary.trim(),
        workspacePath: workspacePath.trim(),
      })
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      onClose={props.onClose}
      title={props.t('bindDialogTitle')}
      description={props.t('bindDialogDesc')}
      closeLabel={props.t('closeDialogLabel')}
      footer={(
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
          <Button variant="ghost" onClick={props.onClose}>{props.t('cancelBtn')}</Button>
          <Button variant="primary" data-testid="bind-agent-confirm" disabled={!canSubmit} onClick={() => void handleConfirm()}>
            {props.t('bindAgentBtn')}
          </Button>
        </div>
      )}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '15px' }}>
        {/* 1. Agent Name — placed first & prominent with persona suggestion + CJK/ASCII support */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '8px' }}>
            <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }}>
              {props.t('agentHandleLabel')}
            </span>
            <span style={{ fontSize: '11px', color: 'var(--dsw-alias-label-tertiary, #71717a)' }}>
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
              borderRadius: 'var(--dsw-radius-md, 8px)',
              background: 'var(--dsw-alias-bg-layer-1, #ffffff)',
              border: isTakenByOther
                ? '1px solid var(--dsw-alias-state-error-primary, #dc2626)'
                : handleFocused
                  ? '1px solid var(--dsw-alias-state-business-primary, #4f46e5)'
                  : '0.5px solid var(--dsw-alias-border-l4, rgba(0, 0, 0, 0.16))',
            }}
          >
            <span
              style={{
                fontWeight: 600,
                fontSize: '14px',
                color: 'var(--dsw-alias-label-tertiary, #71717a)',
                userSelect: 'none',
              }}
            >
              @
            </span>
            <input
              data-testid="bind-agent-handle-input"
              value={handle}
              placeholder={props.t('agentHandlePlaceholder')}
              onFocus={() => setHandleFocused(true)}
              onBlur={() => setHandleFocused(false)}
              onChange={e => setHandle(e.target.value)}
              onKeyDown={(e) => {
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
                fontSize: '14px',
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
                      : 'var(--dsw-alias-label-tertiary, #71717a)',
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
                color: 'var(--dsw-alias-label-tertiary, #71717a)',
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

        {/* 2. Local Project Directory — unified combobox (inline editable + 1-click DSH workspace dropdown) */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12px' }}>
          <span style={{ fontWeight: 500, color: 'var(--dsw-alias-label-primary)' }}>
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
                height: '32px',
                padding: '0 8px',
                borderRadius: 'var(--dsw-radius-md, 8px)',
                background: 'var(--dsw-alias-bg-layer-1, #ffffff)',
                border: wsFocused || dropdownOpen
                  ? '1px solid var(--dsw-alias-state-business-primary, #4f46e5)'
                  : '0.5px solid var(--dsw-alias-border-l4, rgba(0, 0, 0, 0.16))',
              }}
            >
              <svg
                width="15"
                height="15"
                viewBox="0 0 16 16"
                fill="none"
                aria-hidden="true"
                style={{ flexShrink: 0, color: 'var(--dsw-alias-label-tertiary, #71717a)' }}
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
                  fontSize: '12.5px',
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
                    color: 'var(--dsw-alias-label-tertiary, #71717a)',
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
                borderRadius: 'var(--dsw-radius-md, 8px)',
                border: '0.5px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.12))',
                background: 'var(--dsw-alias-bg-layer-1, #ffffff)',
                boxShadow: '0 6px 20px rgba(0, 0, 0, 0.1)',
                padding: '4px',
                display: 'flex',
                flexDirection: 'column',
                gap: '2px',
                maxHeight: '176px',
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
                      borderRadius: '6px',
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
                          color: 'var(--dsw-alias-label-tertiary, #71717a)',
                          fontFamily: MONO_FONT,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {ws.path}
                      </span>
                    </div>
                    {active && <span style={{ fontSize: '12px', color: 'var(--dsw-alias-state-business-primary, #4f46e5)' }}>✓</span>}
                  </button>
                )
              })}
            </div>
          )}

          {isSharedDir && (
            <span style={{ fontSize: '11px', color: 'var(--dsw-alias-state-warn-label, #b45309)' }}>
              {props.t('agentSharedDirHint')}
            </span>
          )}
        </div>

        {/* 3. Optional 1-line Role Summary */}
        <label style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12px' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
            <span style={{ fontWeight: 500, color: 'var(--dsw-alias-label-primary)' }}>
              {props.t('agentRoleLabel')}
            </span>
            <span style={{ fontSize: '11px', color: 'var(--dsw-alias-label-tertiary, #71717a)' }}>
              {props.t('optionalTag')}
            </span>
          </div>
          <Input
            data-testid="bind-agent-role-input"
            value={roleSummary}
            placeholder={props.t('agentRolePlaceholder')}
            onChange={e => setRoleSummary(e.target.value)}
            onKeyDown={(e) => {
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
            color: 'var(--dsw-alias-label-tertiary, #71717a)',
            paddingTop: '2px',
          }}
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
            <rect x="3.2" y="7.2" width="9.6" height="6.6" rx="1.8" stroke="currentColor" strokeWidth="1.3" />
            <path d="M5.4 7.2V5.2C5.4 3.76 6.56 2.6 8 2.6C9.44 2.6 10.6 3.76 10.6 5.2V7.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
          </svg>
          <span>{props.t('bindSafetyNote')}</span>
        </div>
      </div>
    </Modal>
  )
}
