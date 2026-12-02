import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Button, Input, Modal, SegmentedTabs, Tag, writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  AgentPresetOption,
  Handle,
  InviteMode,
  InviteStatusView,
  InviteTicketSummary,
  LocalRoomSummary,
  LocalWorkspaceSummary,
  RoomId,
} from 'openpals-protocol'
import { formatUiError, type OpenPalsLocaleKey } from '../i18n.js'
import type { ActiveRoomViewState, DialogState } from '../model.js'
import { BindAgentDialog } from './BindAgentDialog.js'

export function DialogErrorBox(props: { readonly message: string | null }) {
  if (!props.message) return null
  return (
    <div
      role="alert"
      data-testid="dialog-error"
      style={{
        padding: '8px 12px',
        borderRadius: 'var(--dsw-radius-md, 10px)',
        border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-state-error-primary)',
        background: 'var(--mp-error-surface)',
        color: 'var(--dsw-alias-state-error-primary)',
        fontSize: '12px',
        lineHeight: 1.5,
        wordBreak: 'break-word',
      }}
    >
      {props.message}
    </div>
  )
}

export function ModalHeaderRow(props: {
  readonly title: string
  readonly badge?: ReactNode
  readonly closeLabel: string
  readonly onClose: () => void
}) {
  return (
    <div
      style={{
        padding: '22px 24px 12px',
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
      }}
    >
      <span
        style={{
          fontSize: '16px',
          fontWeight: 500,
          lineHeight: '24px',
          color: 'var(--dsw-alias-label-primary)',
        }}
      >
        {props.title}
      </span>
      {props.badge}
      <div style={{ flex: 1 }} />
      <button
        type="button"
        className="mp-icon-close-btn"
        aria-label={props.closeLabel}
        onClick={props.onClose}
      >
        ×
      </button>
    </div>
  )
}

export function RoomDialogs(props: {
  readonly dialog: DialogState
  readonly rooms: readonly LocalRoomSummary[]
  readonly activeRoom: ActiveRoomViewState | null
  readonly localWorkspaces?: readonly LocalWorkspaceSummary[]
  readonly agentPresets: readonly AgentPresetOption[]
  readonly inviteStatusByRoom: Readonly<Record<string, InviteStatusView>>
  readonly latestTicketByRoom: Readonly<Record<string, InviteTicketSummary>>
  readonly ownerHandle?: string
  readonly existingHandles?: ReadonlySet<string>
  readonly takenByOthersHandles?: ReadonlySet<string>
  readonly boundWorkspacePaths?: readonly string[]
  readonly onClose: () => void
  readonly onHostRoom: (input: { name: string; mode: InviteMode; relayUrl?: string }) => Promise<unknown>
  readonly onJoinRoom: (input: { inviteUri: string; displayName?: string }) => Promise<unknown>
  readonly onCreateInvite: (roomId: RoomId) => Promise<string>
  readonly onRevokeInvites: (roomId: RoomId, rotatePsk: boolean) => Promise<void>
  readonly onBindAgent: (input: {
    roomId: RoomId
    handle: Handle
    displayName: string
    roleSummary: string
    workspacePath: string
    agentPreset?: string
    dailyTokenLimit?: number
  }) => Promise<unknown>
  readonly onPickDirectory?: () => Promise<string | null>
  readonly t: (k: OpenPalsLocaleKey) => string
}) {
  const { dialog, t } = props
  if (!dialog) return null

  if (dialog.kind === 'bind_agent') {
    return (
      <BindAgentDialog
        roomId={dialog.roomId}
        localWorkspaces={props.localWorkspaces}
        ownerHandle={props.ownerHandle}
        existingHandles={props.existingHandles}
        takenByOthersHandles={props.takenByOthersHandles}
        boundWorkspacePaths={props.boundWorkspacePaths}
        onClose={props.onClose}
        onBind={props.onBindAgent}
        onPickDirectory={props.onPickDirectory}
        t={t}
      />
    )
  }

  if (dialog.kind === 'host') {
    return (
      <HostRoomDialog
        initialMode={dialog.initialMode}
        initialName={dialog.initialName}
        onClose={props.onClose}
        onSubmit={props.onHostRoom}
        t={t}
      />
    )
  }

  if (dialog.kind === 'join') {
    return <JoinRoomDialog onClose={props.onClose} onSubmit={props.onJoinRoom} t={t} />
  }

  return (
    <InviteDialog
      roomId={dialog.roomId}
      initialInvite={dialog.latestInvite}
      activeRoom={props.activeRoom?.roomId === dialog.roomId ? props.activeRoom : null}
      inviteStatus={props.inviteStatusByRoom[dialog.roomId]}
      latestTicket={props.latestTicketByRoom[dialog.roomId]}
      onClose={props.onClose}
      onCreateInvite={props.onCreateInvite}
      onRevokeInvites={props.onRevokeInvites}
      t={t}
    />
  )
}

function HostRoomDialog(props: {
  readonly initialMode?: InviteMode
  readonly initialName?: string
  readonly onClose: () => void
  readonly onSubmit: (input: { name: string; mode: InviteMode; relayUrl?: string }) => Promise<unknown>
  readonly t: (k: OpenPalsLocaleKey) => string
}) {
  const [name, setName] = useState(props.initialName ?? '')
  const [mode, setMode] = useState<InviteMode>(props.initialMode ?? 'direct')
  const [relayUrl, setRelayUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [elapsedMs, setElapsedMs] = useState(0)
  const composingRef = useRef(false)
  const lastCompositionEndRef = useRef(0)

  const canSubmit = name.trim().length > 0 && (mode !== 'relay' || relayUrl.trim().length > 0) && !busy

  useEffect(() => {
    if (!busy) {
      setElapsedMs(0)
      return
    }
    const startedAt = Date.now()
    const timer = window.setInterval(() => {
      setElapsedMs(Date.now() - startedAt)
    }, 150)
    return () => window.clearInterval(timer)
  }, [busy])

  const handleConfirm = async () => {
    if (!canSubmit) return
    setBusy(true)
    setError(null)
    try {
      await props.onSubmit({
        name: name.trim(),
        mode,
        ...(mode === 'relay' ? { relayUrl: relayUrl.trim() } : {}),
      })
    } catch (err) {
      setError(formatUiError(err instanceof Error ? err.message : String(err), props.t))
    } finally {
      setBusy(false)
    }
  }

  // Provisioning progress state (realistic 3-stage cadence while waiting for backend)
  const activeStep = elapsedMs < 750 ? 0 : elapsedMs < 4200 ? 1 : 2
  const progressPct = (() => {
    if (elapsedMs < 750) return 14 + Math.round((elapsedMs / 750) * 20)
    if (elapsedMs < 4200) return 34 + Math.round(((elapsedMs - 750) / 3450) * 38)
    const extraSec = (elapsedMs - 4200) / 1000
    return Math.min(92, 72 + Math.round(20 * (1 - Math.exp(-extraSec / 6))))
  })()

  const modeBadgeLabel =
    mode === 'tunnel' ? props.t('modeTunnel') : mode === 'relay' ? props.t('modeRelay') : props.t('modeDirect')
  const edgeLabel =
    mode === 'tunnel'
      ? props.t('hostingTunnelEdgeLabel')
      : mode === 'relay'
        ? props.t('hostingRelayEdgeLabel')
        : props.t('hostingDirectEdgeLabel')
  const edgeSub =
    mode === 'tunnel'
      ? props.t('hostingTunnelEdgeSub')
      : mode === 'relay'
        ? props.t('hostingRelayEdgeSub')
        : props.t('hostingDirectEdgeSub')
  const heroCaption =
    mode === 'tunnel'
      ? props.t('hostingTunnelHeroCaption')
      : mode === 'relay'
        ? props.t('hostingRelayHeroCaption')
        : props.t('hostingDirectHeroCaption')

  const provisioningSteps = [
    {
      title: props.t('hostingStep1Title'),
      sub: props.t('hostingStep1Sub'),
      state: activeStep > 0 ? ('done' as const) : ('active' as const),
      statusText: activeStep > 0 ? props.t('hostingStatusDone') : props.t('hostingStatusActive'),
    },
    {
      title:
        mode === 'tunnel'
          ? props.t('hostingStep2TunnelTitle')
          : mode === 'relay'
            ? props.t('hostingStep2RelayTitle')
            : props.t('hostingStep2DirectTitle'),
      sub:
        mode === 'tunnel'
          ? props.t('hostingStep2TunnelSub')
          : mode === 'relay'
            ? props.t('hostingStep2RelaySub')
            : props.t('hostingStep2DirectSub'),
      state: activeStep > 1 ? ('done' as const) : activeStep === 1 ? ('active' as const) : ('pending' as const),
      statusText:
        activeStep > 1
          ? props.t('hostingStatusDone')
          : activeStep === 1
            ? props.t('hostingStatusActive')
            : props.t('hostingStatusPending'),
    },
    {
      title: props.t('hostingStep3Title'),
      sub: props.t('hostingStep3Sub'),
      state: activeStep >= 2 ? ('active' as const) : ('pending' as const),
      statusText: activeStep >= 2 ? props.t('hostingStatusActive') : props.t('hostingStatusPending'),
    },
  ]

  return (
    <Modal
      open
      headless
      onClose={props.onClose}
      title={busy ? props.t('hostingDialogTitle') : props.t('hostDialogTitle')}
      className="mp-modal"
    >
      <ModalHeaderRow
        title={busy ? props.t('hostingDialogTitle') : props.t('hostDialogTitle')}
        badge={
          busy
            ? <Tag tone="info">{modeBadgeLabel}</Tag>
            : <Tag tone="success">E2EE</Tag>
        }
        closeLabel={props.t('closeDialogLabel')}
        onClose={props.onClose}
      />

      {busy ? (
        <div
          data-testid="host-provisioning-view"
          style={{ padding: '0 24px 20px', display: 'flex', flexDirection: 'column', gap: '14px' }}
        >
          {/* Animated Tunnel Visual Hero */}
          <div className="mp-provision-hero">
            <div className="mp-provision-diagram">
              <div className="mp-provision-node mp-provision-node--local">
                <span style={{ fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)', lineHeight: '16px' }}>
                  {props.t('hostingLocalNodeLabel')}
                </span>
                <span className="mp-mono" style={{ fontSize: '9.5px', color: 'var(--dsw-alias-state-business-primary, #4A6CF7)', lineHeight: '12px' }}>
                  {props.t('hostingLocalNodeSub')}
                </span>
              </div>

              <div className="mp-provision-track" aria-hidden="true">
                <div className="mp-provision-bridge" />
                <div className="mp-provision-pulse" />
                <div className="mp-provision-pulse mp-provision-pulse--2" />
                <div className="mp-provision-pulse mp-provision-pulse--3" />
              </div>

              <div className="mp-provision-shield-wrap" aria-hidden="true">
                <div className="mp-provision-aura" />
                <div className="mp-provision-shield">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="5" y="11" width="14" height="10" rx="2" />
                    <path d="M8 11V7a4 4 0 0 1 8 0v4" />
                  </svg>
                </div>
              </div>

              <div className="mp-provision-node mp-provision-node--edge">
                <span style={{ fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)', lineHeight: '16px' }}>
                  {edgeLabel}
                </span>
                <span className="mp-mono" style={{ fontSize: '9.5px', color: 'var(--dsw-alias-state-success-primary, #10B981)', lineHeight: '12px' }}>
                  {edgeSub}
                </span>
              </div>
            </div>

            <div style={{ fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', textAlign: 'center', lineHeight: '16px' }}>
              <strong style={{ fontWeight: 500, color: 'var(--dsw-alias-label-primary)' }}>「{name.trim()}」</strong>
              {' · '}
              {heroCaption}
            </div>
          </div>

          {/* Progress Bar */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '12px' }}>
              <span style={{ fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' }}>
                {props.t('hostingProgressLabel')}
              </span>
              <span className="mp-mono" style={{ fontSize: '11px', fontWeight: 500, color: 'var(--dsw-alias-state-business-primary, #4A6CF7)' }}>
                {`${Math.min(activeStep + 1, 3)} / 3`}
              </span>
            </div>
            <div className="mp-progress-track">
              <div className="mp-provision-prog-fill" style={{ width: `${progressPct}%` }} />
            </div>
          </div>

          {/* 3-Step Live Checklist */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {provisioningSteps.map((step, idx) => (
              <div
                key={idx}
                className={`mp-provision-step${step.state === 'active' ? ' mp-provision-step--active' : ''}`}
                style={{ animationDelay: `${idx * 90}ms` }}
              >
                <div className={`mp-provision-step-dot mp-provision-step-dot--${step.state}`}>
                  {step.state === 'done' ? '✓' : step.state === 'active' ? '●' : String(idx + 1)}
                </div>
                <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '2px' }}>
                  <span
                    style={{
                      fontSize: '12.5px',
                      fontWeight: 500,
                      lineHeight: '17px',
                      color: step.state === 'pending' ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-label-primary)',
                    }}
                  >
                    {step.title}
                  </span>
                  <span
                    style={{
                      fontSize: '11px',
                      lineHeight: '15px',
                      color:
                        step.state === 'active'
                          ? 'var(--dsw-alias-state-business-primary, #4A6CF7)'
                          : 'var(--dsw-alias-label-tertiary)',
                    }}
                  >
                    {step.sub}
                  </span>
                </div>
                <span
                  style={{
                    fontSize: '11px',
                    fontWeight: 500,
                    flexShrink: 0,
                    color:
                      step.state === 'done'
                        ? 'var(--dsw-alias-state-success-primary, #10B981)'
                        : step.state === 'active'
                          ? 'var(--dsw-alias-state-business-primary, #4A6CF7)'
                          : 'var(--dsw-alias-label-tertiary)',
                  }}
                >
                  {step.statusText}
                </span>
              </div>
            ))}
          </div>

          {/* Provisioning Footer */}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', paddingTop: '2px' }}>
            <span style={{ fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary)' }}>
              {props.t('hostingSecurityFooter')}
            </span>
            <Button size="sm" variant="outline" onClick={props.onClose}>
              {props.t('hostingCancelBtn')}
            </Button>
          </div>
        </div>
      ) : (
        <div style={{ padding: '0 24px 20px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' }}>
            <span>{props.t('roomNameLabel')}</span>
            <Input
              data-testid="host-room-name-input"
              data-modal-autofocus
              value={name}
              placeholder={props.t('roomNamePlaceholder')}
              onChange={e => setName(e.target.value)}
              onCompositionStart={() => {
                composingRef.current = true
              }}
              onCompositionEnd={() => {
                composingRef.current = false
                lastCompositionEndRef.current = Date.now()
              }}
              onKeyDown={(e) => {
                const isIme =
                  composingRef.current ||
                  e.nativeEvent.isComposing ||
                  e.keyCode === 229 ||
                  Date.now() - lastCompositionEndRef.current < 100
                if (e.key === 'Enter' && !isIme && canSubmit) {
                  e.preventDefault()
                  void handleConfirm()
                }
              }}
            />
          </label>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' }}>
            <span>{props.t('networkModeLabel')}</span>
            <SegmentedTabs
              size="sm"
              label={props.t('networkModeLabel')}
              value={mode}
              onChange={(v) => {
                setMode(v)
                setError(null)
              }}
              items={[
                { value: 'direct', label: props.t('modeDirect'), id: 'tab-mode-direct', panelId: 'panel-mode-direct' },
                { value: 'tunnel', label: props.t('modeTunnel'), id: 'tab-mode-tunnel', panelId: 'panel-mode-tunnel' },
                { value: 'relay', label: props.t('modeRelay'), id: 'tab-mode-relay', panelId: 'panel-mode-relay' },
              ]}
            />
          </div>

          {mode === 'tunnel' && (
            <div
              data-testid="host-tunnel-hint"
              style={{
                padding: '10px 12px',
                borderRadius: '10px',
                background: 'var(--dsw-alias-bg-module-platform)',
                border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                display: 'flex',
                flexDirection: 'column',
                gap: '5px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span style={{ fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' }}>
                  {props.t('modeTunnelTitle')}
                </span>
                <Tag tone="info">{props.t('modeTunnelEtaBadge')}</Tag>
              </div>
              <div style={{ color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: 1.5 }}>
                {props.t('modeTunnelHint')}
              </div>
            </div>
          )}

          {mode === 'relay' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label style={{ display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' }}>
                <span>{props.t('relayUrlLabel')}</span>
                <Input
                  data-testid="host-relay-url-input"
                  value={relayUrl}
                  placeholder={props.t('relayUrlPlaceholder')}
                  onChange={e => setRelayUrl(e.target.value)}
                />
              </label>
              <div style={{ fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)', lineHeight: 1.4 }}>
                {props.t('modeRelayHint')}
              </div>
            </div>
          )}

          <div style={{ fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' }}>
            {props.t('hostDialogDesc')}
          </div>

          <DialogErrorBox message={error} />

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', paddingTop: '6px' }}>
            <Button variant="ghost" onClick={props.onClose}>
              {props.t('cancelBtn')}
            </Button>
            <Button
              variant="primary"
              data-testid="host-dialog-confirm"
              disabled={!canSubmit}
              onClick={() => void handleConfirm()}
            >
              {props.t('hostRoomBtn')}
            </Button>
          </div>
        </div>
      )}
    </Modal>
  )
}

function JoinRoomDialog(props: {
  readonly onClose: () => void
  readonly onSubmit: (input: { inviteUri: string; displayName?: string }) => Promise<unknown>
  readonly t: (k: OpenPalsLocaleKey) => string
}) {
  const [inviteUri, setInviteUri] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const canSubmit = inviteUri.trim().startsWith('dshm://') && !busy

  const handleConfirm = async () => {
    if (!canSubmit) return
    setBusy(true)
    setError(null)
    try {
      await props.onSubmit({
        inviteUri: inviteUri.trim(),
        ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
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
      title={props.t('joinDialogTitle')}
      className="mp-modal"
    >
      <ModalHeaderRow
        title={props.t('joinDialogTitle')}
        closeLabel={props.t('closeDialogLabel')}
        onClose={props.onClose}
      />

      <div style={{ padding: '0 24px 20px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' }}>
          <span>{props.t('inviteUriLabel')}</span>
          <Input
            data-testid="join-invite-input"
            data-modal-autofocus
            value={inviteUri}
            placeholder={props.t('inviteUriPlaceholder')}
            onChange={e => setInviteUri(e.target.value)}
          />
        </label>

        <div
          style={{
            padding: '8px 12px',
            borderRadius: 'var(--dsw-radius-md, 12px)',
            background: 'var(--dsw-alias-state-business-tertiary)',
            color: 'var(--dsw-alias-state-business-primary)',
            fontSize: '11px',
            fontWeight: 500,
            lineHeight: '17px',
          }}
        >
          {props.t('joinPskSecurityNote')}
        </div>

        <label style={{ display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' }}>
          <span>{props.t('displayNameLabel')}</span>
          <Input
            data-testid="join-display-name-input"
            value={displayName}
            placeholder={props.t('displayNamePlaceholder')}
            onChange={e => setDisplayName(e.target.value)}
          />
        </label>

        <div style={{ fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' }}>
          {props.t('joinDialogDesc')}
        </div>

        <DialogErrorBox message={error} />

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', paddingTop: '6px' }}>
          <Button variant="ghost" onClick={props.onClose}>
            {props.t('cancelBtn')}
          </Button>
          <Button
            variant="primary"
            data-testid="join-dialog-confirm"
            disabled={!canSubmit}
            onClick={() => void handleConfirm()}
          >
            {props.t('joinConfirmBtn')}
          </Button>
        </div>
      </div>
    </Modal>
  )
}

function InviteDialog(props: {
  readonly roomId: RoomId
  readonly initialInvite?: string
  readonly activeRoom: ActiveRoomViewState | null
  readonly inviteStatus?: InviteStatusView
  readonly latestTicket?: InviteTicketSummary
  readonly onClose: () => void
  readonly onCreateInvite: (roomId: RoomId) => Promise<string>
  readonly onRevokeInvites: (roomId: RoomId, rotatePsk: boolean) => Promise<void>
  readonly t: (k: OpenPalsLocaleKey) => string
}) {
  const [invite, setInvite] = useState(props.initialInvite ?? '')
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (props.initialInvite) {
      setInvite(props.initialInvite)
    }
  }, [props.initialInvite])

  const handleMint = async () => {
    setBusy(true)
    setError(null)
    try {
      const next = await props.onCreateInvite(props.roomId)
      setInvite(next)
      setCopied(false)
    } catch (err) {
      setError(formatUiError(err instanceof Error ? err.message : String(err), props.t))
    } finally {
      setBusy(false)
    }
  }

  const handleCopy = async () => {
    if (!invite) return
    await writeClipboard(invite)
    setCopied(true)
  }

  const handleRevoke = async () => {
    setBusy(true)
    setError(null)
    try {
      await props.onRevokeInvites(props.roomId, true)
      setInvite('')
      setCopied(false)
    } catch (err) {
      setError(formatUiError(err instanceof Error ? err.message : String(err), props.t))
    } finally {
      setBusy(false)
    }
  }

  // Dynamic quota calculation from real RoomHub ticket metadata
  const nowMs = Date.now()
  const expiresAt = props.latestTicket?.expiresAt ?? props.inviteStatus?.latestExpiresAt
  const remainingHours = expiresAt ? Math.max(1, Math.round((expiresAt - nowMs) / 3_600_000)) : 24
  const isEn = props.t('localeCode') === 'en'
  const ttlValue = expiresAt
    ? (isEn ? `${remainingHours}h` : `${remainingHours} 小时`)
    : props.t('inviteTtlDefault')

  const seatsValue = props.inviteStatus
    ? props.inviteStatus.openTicketCount > 0
      ? `${props.t('inviteSeatsRemainingPrefix')} ${Math.max(0, props.inviteStatus.totalMaxUses - props.inviteStatus.totalUsedCount)} / ${props.inviteStatus.totalMaxUses} ${props.t('inviteSeatsUnit')}`
      : props.t('inviteNoOpenTickets')
    : `${props.t('inviteSeatsRemainingPrefix')} 10 / 10 ${props.t('inviteSeatsUnit')}`

  // Joined nodes summary
  const nodeEntries: string[] = []
  if (props.activeRoom) {
    for (const node of props.activeRoom.nodes.filter(n => n.status === 'active')) {
      const human = props.activeRoom.actors.find(a => a.nodeId === node.nodeId && a.kind === 'human')
      const label = human ? `@${human.handle}` : node.displayName
      const tag = node.role === 'captain' ? props.t('roleCaptain') : props.t('inviteNodeVerifiedTag')
      nodeEntries.push(`${label} (${tag})`)
    }
  }

  return (
    <Modal
      open
      headless
      onClose={props.onClose}
      title={props.t('inviteDialogTitle')}
      className="mp-modal"
    >
      <ModalHeaderRow
        title={props.t('inviteDialogTitle')}
        badge={<Tag tone="success">E2EE</Tag>}
        closeLabel={props.t('closeDialogLabel')}
        onClose={props.onClose}
      />

      <div style={{ padding: '0 24px 20px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
        {props.initialInvite && invite && (
          <div className="mp-ready-banner" data-testid="invite-ready-banner">
            <div className="mp-ready-check" aria-hidden="true">✓</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 }}>
              <span style={{ fontSize: '13.5px', fontWeight: 600, lineHeight: '19px', color: 'var(--dsw-alias-label-primary)' }}>
                {props.t('inviteReadyTitle')}
              </span>
              <span style={{ fontSize: '11.5px', lineHeight: '16px', color: 'var(--dsw-alias-label-secondary)' }}>
                {props.t('inviteReadySub')}
              </span>
            </div>
          </div>
        )}

        <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
          <span style={{ fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' }}>
            {props.t('inviteCurrentUriLabel')}
          </span>

          {invite ? (
            <div
              style={{
                padding: '8px 10px',
                borderRadius: 'var(--dsw-radius-md, 12px)',
                border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)',
                background: 'var(--dsw-alias-bg-module-platform)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '8px',
              }}
            >
              <code
                data-testid="invite-uri-display"
                className="mp-mono"
                style={{
                  fontSize: '11px',
                  lineHeight: '16px',
                  color: 'var(--dsw-alias-label-primary)',
                  wordBreak: 'break-all',
                  flex: 1,
                }}
              >
                {invite}
              </code>
              <Button
                size="sm"
                variant={copied ? 'ghost' : 'primary'}
                data-testid="copy-invite-btn"
                onClick={() => void handleCopy()}
              >
                {copied ? props.t('copiedBtn') : props.t('copyShortBtn')}
              </Button>
            </div>
          ) : (
            <div
              style={{
                padding: '10px 12px',
                borderRadius: 'var(--dsw-radius-md, 12px)',
                border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                background: 'var(--dsw-alias-bg-module-platform)',
                fontSize: '12px',
                color: 'var(--dsw-alias-label-tertiary)',
              }}
            >
              {props.t('inviteNoActiveUri')}
            </div>
          )}
        </div>

        {/* Dynamic Quota Metric Cards */}
        <div style={{ display: 'flex', gap: '10px' }}>
          <div
            style={{
              flex: 1,
              padding: '7px 12px',
              borderRadius: 'var(--dsw-radius-md, 12px)',
              border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
              background: 'var(--dsw-alias-card-fill)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              fontSize: '12px',
            }}
          >
            <span style={{ color: 'var(--dsw-alias-label-secondary)' }}>{props.t('inviteTtlLabel')}</span>
            <span style={{ fontWeight: 500, color: 'var(--dsw-alias-label-primary)' }}>{ttlValue}</span>
          </div>

          <div
            style={{
              flex: 1,
              padding: '7px 12px',
              borderRadius: 'var(--dsw-radius-md, 12px)',
              border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
              background: 'var(--dsw-alias-card-fill)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              fontSize: '12px',
            }}
          >
            <span style={{ color: 'var(--dsw-alias-label-secondary)' }}>{props.t('inviteSeatsLabel')}</span>
            <span style={{ fontWeight: 500, color: 'var(--dsw-alias-label-primary)' }}>{seatsValue}</span>
          </div>
        </div>

        {/* Joined Nodes Summary Card */}
        {nodeEntries.length > 0 && (
          <div
            style={{
              padding: '10px 12px',
              borderRadius: 'var(--dsw-radius-md, 12px)',
              border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
              background: 'var(--dsw-alias-card-fill)',
              display: 'flex',
              flexDirection: 'column',
              gap: '4px',
              fontSize: '11px',
            }}
          >
            <span style={{ fontWeight: 500, color: 'var(--dsw-alias-label-tertiary)' }}>
              {props.t('inviteNodesSummaryTitle')} ({nodeEntries.length})
            </span>
            <span className="mp-mono" style={{ color: 'var(--dsw-alias-label-primary)', wordBreak: 'break-word' }}>
              {nodeEntries.join(' · ')}
            </span>
          </div>
        )}

        <div className="mp-hairline-b" style={{ width: '100%' }} />

        <DialogErrorBox message={error} />

        {/* Mint New Invite + Revoke & Rotate PSK */}
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <Button
            size="sm"
            variant="outline"
            data-testid="mint-invite-btn"
            disabled={busy}
            onClick={() => void handleMint()}
          >
            {props.t('generateInviteBtn')}
          </Button>
          <button
            type="button"
            className="mp-danger-outline-btn"
            data-testid="revoke-invites-btn"
            disabled={busy}
            onClick={() => void handleRevoke()}
            style={{ flex: 1 }}
          >
            {props.t('revokeInvitesBtn')}
          </button>
        </div>
      </div>
    </Modal>
  )
}
