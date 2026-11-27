import { useState } from 'react'
import { Button, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Handle, RoomId } from '@dsh-multiplayer/protocol'
import type { MultiplayerLocaleKey } from '../i18n.js'

const VALID_HANDLE_RE = /^[a-z0-9][a-z0-9-]{1,31}$/

export function BindAgentDialog(props: {
  readonly roomId: RoomId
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
  const [handle, setHandle] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [roleSummary, setRoleSummary] = useState('')
  const [workspacePath, setWorkspacePath] = useState('')
  const [budgetText, setBudgetText] = useState('')
  const [busy, setBusy] = useState(false)

  const normalizedHandle = handle.trim().replace(/^@+/, '').toLowerCase()
  const parsedBudget = budgetText.trim() ? Number(budgetText.trim()) : undefined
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

  const handleConfirm = async () => {
    if (!canSubmit) return
    setBusy(true)
    try {
      await props.onBind({
        roomId: props.roomId,
        handle: normalizedHandle as Handle,
        displayName: displayName.trim() || `@${normalizedHandle}`,
        roleSummary: roleSummary.trim(),
        workspacePath: workspacePath.trim(),
        ...(parsedBudget !== undefined ? { dailyTokenLimit: parsedBudget } : {}),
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
      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
          <span>{props.t('agentHandleLabel')}</span>
          <Input
            data-testid="bind-agent-handle-input"
            value={handle}
            placeholder={props.t('agentHandlePlaceholder')}
            onChange={e => setHandle(e.target.value)}
          />
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
          <span>{props.t('agentDisplayNameLabel')}</span>
          <Input
            data-testid="bind-agent-name-input"
            value={displayName}
            placeholder={props.t('agentDisplayNamePlaceholder')}
            onChange={e => setDisplayName(e.target.value)}
          />
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
          <span>{props.t('agentRoleLabel')}</span>
          <Input
            data-testid="bind-agent-role-input"
            value={roleSummary}
            placeholder={props.t('agentRolePlaceholder')}
            onChange={e => setRoleSummary(e.target.value)}
          />
        </label>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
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

        <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
          <span>{props.t('agentDailyBudgetLabel')}</span>
          <Input
            data-testid="bind-agent-budget-input"
            value={budgetText}
            placeholder={props.t('agentDailyBudgetPlaceholder')}
            onChange={e => setBudgetText(e.target.value)}
          />
        </label>
      </div>
    </Modal>
  )
}
