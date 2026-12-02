import { useEffect, useState, type ReactNode } from 'react'
import { Button, Input, Modal, SegmentedTabs, Tag, writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  AgentPresetOption,
  Handle,
  InviteMode,
  InviteStatusView,
  InviteTicketSummary,
  LocalRoomSummary,
  LocalWorkspaceSummary,
  NodeId,
  RoomId,
} from 'openpals-protocol'
import type { MultiplayerLocaleKey } from '../i18n.js'
import type { ActiveRoomViewState, DialogState } from '../model.js'
import {
  formatCountdownMMSS,
  formatSasDisplay,
  formatShortFingerprint,
} from '../styles.js'
import { BindAgentDialog } from './BindAgentDialog.js'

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
  readonly onDecidePairing: (roomId: RoomId, nodeId: NodeId, approve: boolean) => Promise<void>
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
  readonly t: (k: MultiplayerLocaleKey) => string
}) {
  const { dialog, t } = props
  if (!dialog) return null

  if (dialog.kind === 'bind_agent') {
    return (
      <BindAgentDialog
        roomId={dialog.roomId}
        localWorkspaces={props.localWorkspaces}
        agentPresets={props.agentPresets}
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

  const summary = props.rooms.find(r => r.roomId === dialog.roomId)

  if (dialog.kind === 'invite') {
    return (
      <InviteDialog
        roomId={dialog.roomId}
        initialInvite={dialog.latestInvite}
        summary={summary}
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

  return (
    <PairingDialog
      roomId={dialog.roomId}
      summary={summary}
      onClose={props.onClose}
      onDecidePairing={props.onDecidePairing}
      t={t}
    />
  )
}

function HostRoomDialog(props: {
  readonly initialMode?: InviteMode
  readonly initialName?: string
  readonly onClose: () => void
  readonly onSubmit: (input: { name: string; mode: InviteMode; relayUrl?: string }) => Promise<unknown>
  readonly t: (k: MultiplayerLocaleKey) => string
}) {
  const [name, setName] = useState(props.initialName ?? '')
  const [mode, setMode] = useState<InviteMode>(props.initialMode ?? 'direct')
  const [relayUrl, setRelayUrl] = useState('')
  const [busy, setBusy] = useState(false)

  const canSubmit = name.trim().length > 0 && (mode !== 'relay' || relayUrl.trim().length > 0) && !busy

  const handleConfirm = async () => {
    if (!canSubmit) return
    setBusy(true)
    try {
      await props.onSubmit({
        name: name.trim(),
        mode,
        ...(mode === 'relay' ? { relayUrl: relayUrl.trim() } : {}),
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
      title={props.t('hostDialogTitle')}
      className="mp-modal"
    >
      <ModalHeaderRow
        title={props.t('hostDialogTitle')}
        closeLabel={props.t('closeDialogLabel')}
        onClose={props.onClose}
      />

      <div style={{ padding: '0 24px 20px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary)' }}>
          <span>{props.t('roomNameLabel')}</span>
          <Input
            data-testid="host-room-name-input"
            data-modal-autofocus
            value={name}
            placeholder={props.t('roomNamePlaceholder')}
            onChange={e => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && canSubmit) {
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
            onChange={v => setMode(v)}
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
              borderRadius: '8px',
              background: 'var(--dsw-color-bg-secondary)',
              border: '1px solid var(--dsw-color-border-subtle)',
              color: 'var(--dsw-color-text-secondary)',
              fontSize: '12px',
              lineHeight: 1.5,
            }}
          >
            {props.t('modeTunnelHint')}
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
            {busy && mode === 'tunnel' ? props.t('hostingTunnelBusyBtn') : props.t('hostRoomBtn')}
          </Button>
        </div>
      </div>
    </Modal>
  )
}

function JoinRoomDialog(props: {
  readonly onClose: () => void
  readonly onSubmit: (input: { inviteUri: string; displayName?: string }) => Promise<unknown>
  readonly t: (k: MultiplayerLocaleKey) => string
}) {
  const [inviteUri, setInviteUri] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [busy, setBusy] = useState(false)

  const canSubmit = inviteUri.trim().startsWith('dshm://') && !busy

  const handleConfirm = async () => {
    if (!canSubmit) return
    setBusy(true)
    try {
      await props.onSubmit({
        inviteUri: inviteUri.trim(),
        ...(displayName.trim() ? { displayName: displayName.trim() } : {}),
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
  readonly summary?: LocalRoomSummary
  readonly activeRoom: ActiveRoomViewState | null
  readonly inviteStatus?: InviteStatusView
  readonly latestTicket?: InviteTicketSummary
  readonly onClose: () => void
  readonly onCreateInvite: (roomId: RoomId) => Promise<string>
  readonly onRevokeInvites: (roomId: RoomId, rotatePsk: boolean) => Promise<void>
  readonly t: (k: MultiplayerLocaleKey) => string
}) {
  const [invite, setInvite] = useState(props.initialInvite ?? '')
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (props.initialInvite) {
      setInvite(props.initialInvite)
    }
  }, [props.initialInvite])

  const handleMint = async () => {
    setBusy(true)
    try {
      const next = await props.onCreateInvite(props.roomId)
      setInvite(next)
      setCopied(false)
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
    try {
      await props.onRevokeInvites(props.roomId, true)
      setInvite('')
      setCopied(false)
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

  // Joined & pending nodes summary
  const nodeEntries: string[] = []
  if (props.activeRoom) {
    for (const node of props.activeRoom.nodes.filter(n => n.status === 'active')) {
      const human = props.activeRoom.actors.find(a => a.nodeId === node.nodeId && a.kind === 'human')
      const label = human ? `@${human.handle}` : node.displayName
      const tag = node.role === 'captain' ? props.t('roleCaptain') : props.t('inviteNodeVerifiedTag')
      nodeEntries.push(`${label} (${tag})`)
    }
  }
  for (const pending of props.summary?.pendingPairings ?? []) {
    nodeEntries.push(`@${pending.displayName} (${props.t('inviteNodePendingTag')})`)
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

function PairingDialog(props: {
  readonly roomId: RoomId
  readonly summary: LocalRoomSummary | undefined
  readonly onClose: () => void
  readonly onDecidePairing: (roomId: RoomId, nodeId: NodeId, approve: boolean) => Promise<void>
  readonly t: (k: MultiplayerLocaleKey) => string
}) {
  const { summary, t } = props
  const isCaptain = summary?.role === 'captain'
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])

  return (
    <Modal
      open
      headless
      onClose={props.onClose}
      title={t('pairingDialogTitle')}
      className="mp-modal"
    >
      <ModalHeaderRow
        title={t('pairingDialogTitle')}
        badge={<Tag tone="warning">{t('pairingPendingTag')}</Tag>}
        closeLabel={t('closeDialogLabel')}
        onClose={props.onClose}
      />

      <div style={{ padding: '0 24px 20px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
        {isCaptain ? (
          summary.pendingPairings.length === 0 ? (
            <div style={{ fontSize: '13px', color: 'var(--dsw-alias-label-secondary)', padding: '8px 0' }}>
              {t('noPendingPairings')}
            </div>
          ) : (
            summary.pendingPairings.map(p => (
              <div
                key={p.nodeId}
                data-testid={`pairing-row-${p.nodeId}`}
                style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}
              >
                {/* Applicant & PubKey Fingerprint Card */}
                <div
                  style={{
                    padding: '8px 12px',
                    borderRadius: 'var(--dsw-radius-md, 12px)',
                    border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                    background: 'var(--dsw-alias-card-fill)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '8px',
                  }}
                >
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 }}>
                    <span className="mp-mono" style={{ fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' }}>
                      {t('pairingApplicantPrefix')} @{p.displayName}
                    </span>
                    <span className="mp-mono" style={{ fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' }}>
                      {t('pairingPubKeyPrefix')} {formatShortFingerprint(p.publicKeyFp ?? p.nodeId)}
                    </span>
                  </div>
                  <Tag tone="warning">
                    {t('pairingRemainingPrefix')} {formatCountdownMMSS(p.expiresAt, nowMs)}
                  </Tag>
                </div>

                {/* Large 28px Monospace SAS Display Box */}
                <div
                  style={{
                    padding: '16px',
                    borderRadius: 'var(--dsw-radius-lg, 16px)',
                    background: 'var(--dsw-alias-bg-module-platform)',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    gap: '6px',
                    textAlign: 'center',
                  }}
                >
                  <span style={{ fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' }}>
                    {t('pairingSasBoxCaption')}
                  </span>
                  <div
                    data-testid={`captain-sas-${p.nodeId}`}
                    data-sas={p.sas}
                    className="mp-mono"
                    style={{
                      fontSize: '28px',
                      fontWeight: 500,
                      lineHeight: '36px',
                      color: 'var(--dsw-alias-label-primary)',
                      whiteSpace: 'pre',
                    }}
                  >
                    {formatSasDisplay(p.sas, true)}
                  </div>
                  <span style={{ fontSize: '11px', fontWeight: 500, color: 'var(--dsw-alias-state-business-primary)' }}>
                    {t('pairingMemberMirrorHintPrefix')} {formatSasDisplay(p.sas, false)}
                    {t('pairingMemberMirrorHintSuffix')}
                  </span>
                </div>

                <div style={{ fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)' }}>
                  {t('pairingDialogCaptainDesc')}
                </div>

                <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: '10px', paddingTop: '4px' }}>
                  <button
                    type="button"
                    className="mp-danger-outline-btn"
                    data-testid={`reject-pairing-${p.nodeId}`}
                    onClick={() => void props.onDecidePairing(props.roomId, p.nodeId, false)}
                  >
                    {t('rejectPairingBtn')}
                  </button>
                  <Button
                    variant="primary"
                    data-testid={`approve-pairing-${p.nodeId}`}
                    onClick={() => void props.onDecidePairing(props.roomId, p.nodeId, true)}
                  >
                    {t('approvePairingBtn')}
                  </Button>
                </div>
              </div>
            ))
          )
        ) : (
          <>
            <div
              style={{
                padding: '18px 16px',
                borderRadius: 'var(--dsw-radius-lg, 16px)',
                background: 'var(--dsw-alias-bg-module-platform)',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: '6px',
                textAlign: 'center',
              }}
            >
              <span style={{ fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' }}>
                {t('pairingSasBoxCaption')}
              </span>
              <div
                data-testid="member-pairing-dialog-sas"
                data-sas={summary?.localSas ?? ''}
                className="mp-mono"
                style={{
                  fontSize: '28px',
                  fontWeight: 500,
                  lineHeight: '36px',
                  color: 'var(--dsw-alias-label-primary)',
                  whiteSpace: 'pre',
                }}
              >
                {formatSasDisplay(summary?.localSas, true)}
              </div>
            </div>

            <div style={{ fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)' }}>
              {t('pairingDialogMemberDesc')}
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', paddingTop: '4px' }}>
              <Button variant="ghost" onClick={props.onClose}>
                {t('closeDialogLabel')}
              </Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  )
}
