import { useEffect, useMemo, useState } from 'react'
import { Button, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  HANDLE_PATTERN,
  type AgentPresetOption,
  type Handle,
  type LocalWorkspaceSummary,
  type RoomId,
} from 'openpals-protocol'
import type { MultiplayerLocaleKey } from '../i18n.js'
import { suggestAgentHandle } from '../model.js'
import { ModalHeaderRow } from './RoomDialogs.js'

export { suggestAgentHandle }

const MONO_FONT = 'var(--dsw-font-markdown-code-block, ui-monospace, SFMono-Regular, Menlo, monospace)'

function normalizePathKey(rawPath: string): string {
  return rawPath.trim().replace(/[\\/]+$/, '')
}

export function BindAgentDialog(props: {
  readonly roomId: RoomId
  readonly localWorkspaces?: readonly LocalWorkspaceSummary[]
  readonly agentPresets?: readonly AgentPresetOption[]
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
  readonly t: (k: MultiplayerLocaleKey) => string
}) {
  const workspaces = props.localWorkspaces ?? []
  const presets = props.agentPresets ?? []
  const defaultPreset = presets.find(p => p.isDefault)?.id ?? presets[0]?.id ?? 'standard'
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
  const [agentPreset, setAgentPreset] = useState(defaultPreset)
  const [workspacePath, setWorkspacePath] = useState(initialPath)
  const [workspaceEdited, setWorkspaceEdited] = useState(false)
  const [wsFocused, setWsFocused] = useState(false)
  const [dropdownOpen, setDropdownOpen] = useState(false)
  const [roleSummary, setRoleSummary] = useState('')
  const [budgetText, setBudgetText] = useState('500000')
  const [busy, setBusy] = useState(false)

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
  const cleanBudget = budgetText.replace(/,/g, '').trim()
  const parsedBudget = cleanBudget ? Number(cleanBudget) : undefined
  const budgetValid = parsedBudget === undefined || (Number.isInteger(parsedBudget) && parsedBudget > 0)
  const canSubmit = formatValid && !isTakenByOther && workspacePath.trim().length > 0 && budgetValid && !busy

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

  const selectedPresetObj = presets.find(p => p.id === agentPreset)

  const handleConfirm = async () => {
    if (!canSubmit) return
    setBusy(true)
    try {
      await props.onBind({
        roomId: props.roomId,
        handle: normalizedHandle as Handle,
        displayName: selectedPresetObj?.name ? `${selectedPresetObj.name} (@${normalizedHandle})` : `@${normalizedHandle}`,
        roleSummary: roleSummary.trim() || selectedPresetObj?.name || '',
        workspacePath: workspacePath.trim(),
        ...(agentPreset ? { agentPreset } : {}),
        ...(parsedBudget !== undefined ? { dailyTokenLimit: parsedBudget } : {}),
      })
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

      <div style={{ padding: '0 24px 20px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
        {/* 1. Agent Name (CJK + Persona Shuffle) & Optional Role Preset */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '8px' }}>
            <span style={{ fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' }}>
              {props.t('agentHandleLabel')}
            </span>
            <span style={{ fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' }}>
              {props.t('agentHandleHint')}
            </span>
          </div>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <div
              style={{
                flex: 1,
                minWidth: 0,
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                padding: '0 10px',
                height: '34px',
                borderRadius: 'var(--dsw-radius-md, 12px)',
                background: 'var(--dsw-alias-bg-layer-1)',
                border: isTakenByOther
                  ? '1px solid var(--dsw-alias-state-error-primary, #dc2626)'
                  : handleFocused
                    ? '1px solid var(--dsw-alias-state-business-primary)'
                    : 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)',
              }}
            >
              <span style={{ fontWeight: 600, fontSize: '13px', color: 'var(--dsw-alias-label-tertiary)', userSelect: 'none' }}>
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
                  fontSize: '13px',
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

            {presets.length > 0 && (
              <select
                data-testid="bind-agent-preset-select"
                aria-label={props.t('agentPresetLabel')}
                value={agentPreset}
                onChange={e => setAgentPreset(e.target.value)}
                style={{
                  height: '34px',
                  width: '132px',
                  flexShrink: 0,
                  padding: '0 8px',
                  borderRadius: 'var(--dsw-radius-md, 12px)',
                  border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)',
                  background: 'var(--dsw-alias-bg-layer-1)',
                  color: 'var(--dsw-alias-label-primary)',
                  fontFamily: 'var(--dsw-font-family)',
                  fontSize: '12px',
                  outline: 'none',
                }}
              >
                {presets.map(p => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>

        {/* 2. Local Project Directory Combobox */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '12px' }}>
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

        {/* 3. Role Summary */}
        <label style={{ display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' }}>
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
            onKeyDown={(e) => {
              if (e.key === 'Enter' && canSubmit) {
                e.preventDefault()
                void handleConfirm()
              }
            }}
          />
        </label>

        {/* 4. Daily Token Budget */}
        <label style={{ display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' }}>
          <span>{props.t('agentDailyBudgetLabel')}</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Input
              data-testid="bind-agent-budget-input"
              value={budgetText}
              placeholder={props.t('agentDailyBudgetPlaceholder')}
              onChange={e => setBudgetText(e.target.value)}
            />
            <span className="mp-mono" style={{ fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)', whiteSpace: 'nowrap', flexShrink: 0 }}>
              tokens / day
            </span>
          </div>
        </label>

        {/* Green Sandbox Lock Notice */}
        <div
          style={{
            padding: '8px 12px',
            borderRadius: 'var(--dsw-radius-md, 12px)',
            border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-state-success-primary)',
            background: 'var(--dsw-alias-state-success-tertiary)',
            color: 'var(--dsw-alias-state-success-primary)',
            fontSize: '11px',
            fontWeight: 500,
            lineHeight: '17px',
          }}
        >
          {props.t('bindSandboxLockNotice')}
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', paddingTop: '6px' }}>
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
