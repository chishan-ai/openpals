import { useState } from 'react'
import { Button, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { AgentPresetOption, Handle, RoomId } from '@dsh-multiplayer/protocol'
import type { MultiplayerLocaleKey } from '../i18n.js'
import { ModalHeaderRow } from './RoomDialogs.js'

const VALID_HANDLE_RE = /^[a-z0-9][a-z0-9-]{1,31}$/

export function BindAgentDialog(props: {
  readonly roomId: RoomId
  readonly agentPresets: readonly AgentPresetOption[]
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
  const defaultPreset = props.agentPresets.find(p => p.isDefault)?.id ?? props.agentPresets[0]?.id ?? 'standard'
  const [handle, setHandle] = useState('')
  const [agentPreset, setAgentPreset] = useState(defaultPreset)
  const [roleSummary, setRoleSummary] = useState('')
  const [workspacePath, setWorkspacePath] = useState('')
  const [budgetText, setBudgetText] = useState('500000')
  const [busy, setBusy] = useState(false)

  const normalizedHandle = handle.trim().replace(/^@+/, '').toLowerCase()
  const cleanBudget = budgetText.replace(/,/g, '').trim()
  const parsedBudget = cleanBudget ? Number(cleanBudget) : undefined
  const budgetValid = parsedBudget === undefined || (Number.isInteger(parsedBudget) && parsedBudget > 0)
  const canSubmit =
    VALID_HANDLE_RE.test(normalizedHandle)
    && workspacePath.trim().length > 0
    && budgetValid
    && !busy

  const handleBrowse = async () => {
    if (!props.onPickDirectory) return
    const chosen = await props.onPickDirectory()
    if (chosen) setWorkspacePath(chosen)
  }

  const selectedPresetObj = props.agentPresets.find(p => p.id === agentPreset)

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
        {/* Side-by-side Handle + Role Preset */}
        <div style={{ display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
          <label style={{ width: '152px', flexShrink: 0, display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' }}>
            <span>{props.t('agentHandleLabel')}</span>
            <Input
              data-testid="bind-agent-handle-input"
              data-modal-autofocus
              value={handle}
              placeholder={props.t('agentHandlePlaceholder')}
              onChange={e => setHandle(e.target.value)}
            />
          </label>

          <label style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' }}>
            <span>{props.t('agentPresetLabel')}</span>
            <select
              data-testid="bind-agent-preset-select"
              value={agentPreset}
              onChange={e => setAgentPreset(e.target.value)}
              style={{
                height: '34px',
                width: '100%',
                padding: '0 10px',
                borderRadius: 'var(--dsw-radius-md, 12px)',
                border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)',
                background: 'var(--dsw-alias-bg-layer-1)',
                color: 'var(--dsw-alias-label-primary)',
                fontFamily: 'var(--dsw-font-family)',
                fontSize: '12px',
                outline: 'none',
              }}
            >
              {props.agentPresets.map(p => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        </div>

        <label style={{ display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' }}>
          <span>{props.t('agentRoleLabel')}</span>
          <Input
            data-testid="bind-agent-role-input"
            value={roleSummary}
            placeholder={props.t('agentRolePlaceholder')}
            onChange={e => setRoleSummary(e.target.value)}
          />
        </label>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' }}>
          <span>{props.t('agentWorkspaceLabel')}</span>
          <div style={{ display: 'flex', gap: '6px' }}>
            <Input
              data-testid="bind-agent-workspace-input"
              value={workspacePath}
              placeholder={props.t('agentWorkspacePlaceholder')}
              onChange={e => setWorkspacePath(e.target.value)}
            />
            {props.onPickDirectory && (
              <Button size="sm" variant="outline" onClick={() => void handleBrowse()}>
                {props.t('browseDirBtn')}
              </Button>
            )}
          </div>
        </div>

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
