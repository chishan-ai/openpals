import { useState } from 'react'
import { Button, Checkbox, Input, Modal, SegmentedTabs, Tag, writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Handle, InviteMode, LocalRoomSummary, LocalWorkspaceSummary, NodeId, RoomId } from 'openpals-protocol'
import type { MultiplayerLocaleKey } from '../i18n.js'
import type { DialogState } from '../model.js'
import { BindAgentDialog } from './BindAgentDialog.js'

export function RoomDialogs(props: {
  readonly dialog: DialogState
  readonly rooms: readonly LocalRoomSummary[]
  readonly localWorkspaces?: readonly LocalWorkspaceSummary[]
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
  if (dialog.kind === 'invite') {
    return (
      <InviteDialog
        roomId={dialog.roomId}
        initialInvite={dialog.latestInvite}
        onClose={props.onClose}
        onCreateInvite={props.onCreateInvite}
        onRevokeInvites={props.onRevokeInvites}
        t={t}
      />
    )
  }
  const summary = props.rooms.find(r => r.roomId === dialog.roomId)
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
      onClose={props.onClose}
      title={props.t('hostDialogTitle')}
      description={props.t('hostDialogDesc')}
      closeLabel={props.t('closeDialogLabel')}
      footer={(
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
          <Button variant="ghost" onClick={props.onClose}>{props.t('cancelBtn')}</Button>
          <Button variant="primary" data-testid="host-dialog-confirm" disabled={!canSubmit} onClick={() => void handleConfirm()}>
            {busy && mode === 'tunnel' ? props.t('hostingTunnelBusyBtn') : props.t('hostRoomBtn')}
          </Button>
        </div>
      )}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
          <span>{props.t('roomNameLabel')}</span>
          <Input
            data-testid="host-room-name-input"
            value={name}
            placeholder={props.t('roomNamePlaceholder')}
            onChange={e => setName(e.target.value)}
          />
        </label>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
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
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
              <span>{props.t('relayUrlLabel')}</span>
              <Input
                data-testid="host-relay-url-input"
                value={relayUrl}
                placeholder={props.t('relayUrlPlaceholder')}
                onChange={e => setRelayUrl(e.target.value)}
              />
            </label>
            <div style={{ fontSize: '12px', color: 'var(--dsw-color-text-secondary)', lineHeight: 1.4 }}>
              {props.t('modeRelayHint')}
            </div>
          </div>
        )}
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
      onClose={props.onClose}
      title={props.t('joinDialogTitle')}
      description={props.t('joinDialogDesc')}
      closeLabel={props.t('closeDialogLabel')}
      footer={(
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
          <Button variant="ghost" onClick={props.onClose}>{props.t('cancelBtn')}</Button>
          <Button variant="primary" data-testid="join-dialog-confirm" disabled={!canSubmit} onClick={() => void handleConfirm()}>
            {props.t('joinRoomBtn')}
          </Button>
        </div>
      )}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
          <span>{props.t('inviteUriLabel')}</span>
          <Input
            data-testid="join-invite-input"
            value={inviteUri}
            placeholder={props.t('inviteUriPlaceholder')}
            onChange={e => setInviteUri(e.target.value)}
          />
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
          <span>{props.t('displayNameLabel')}</span>
          <Input
            data-testid="join-display-name-input"
            value={displayName}
            placeholder={props.t('displayNamePlaceholder')}
            onChange={e => setDisplayName(e.target.value)}
          />
        </label>
      </div>
    </Modal>
  )
}

function InviteDialog(props: {
  readonly roomId: RoomId
  readonly initialInvite?: string
  readonly onClose: () => void
  readonly onCreateInvite: (roomId: RoomId) => Promise<string>
  readonly onRevokeInvites: (roomId: RoomId, rotatePsk: boolean) => Promise<void>
  readonly t: (k: MultiplayerLocaleKey) => string
}) {
  const [invite, setInvite] = useState(props.initialInvite ?? '')
  const [rotatePsk, setRotatePsk] = useState(false)
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)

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
      await props.onRevokeInvites(props.roomId, rotatePsk)
      setInvite('')
      setCopied(false)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      onClose={props.onClose}
      title={props.t('inviteDialogTitle')}
      description={props.t('inviteDialogDesc')}
      closeLabel={props.t('closeDialogLabel')}
      footer={(
        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <Button variant="ghost" onClick={props.onClose}>{props.t('confirmBtn')}</Button>
        </div>
      )}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
        {invite && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <code
              data-testid="invite-uri-display"
              style={{
                padding: '10px',
                borderRadius: '8px',
                background: 'var(--dsw-color-bg-secondary)',
                border: '1px solid var(--dsw-color-border-subtle)',
                fontSize: '12px',
                wordBreak: 'break-all',
              }}
            >
              {invite}
            </code>
            <Button size="sm" variant="primary" data-testid="copy-invite-btn" onClick={() => void handleCopy()}>
              {copied ? props.t('copiedBtn') : props.t('copyBtn')}
            </Button>
          </div>
        )}

        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <Button size="sm" variant="outline" data-testid="mint-invite-btn" disabled={busy} onClick={() => void handleMint()}>
            {props.t('generateInviteBtn')}
          </Button>
          <Button size="sm" variant="ghost" data-testid="revoke-invites-btn" disabled={busy} onClick={() => void handleRevoke()}>
            {props.t('revokeInvitesBtn')}
          </Button>
        </div>

        <Checkbox
          checked={rotatePsk}
          onChange={setRotatePsk}
          label={props.t('rotatePskLabel')}
        />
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

  return (
    <Modal
      open
      onClose={props.onClose}
      title={t('pairingDialogTitle')}
      description={isCaptain ? t('pairingDialogCaptainDesc') : t('pairingDialogMemberDesc')}
      closeLabel={t('closeDialogLabel')}
      footer={(
        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <Button variant="ghost" onClick={props.onClose}>{t('closeDialogLabel')}</Button>
        </div>
      )}
    >
      {isCaptain ? (
        summary.pendingPairings.length === 0 ? (
          <div style={{ fontSize: '13px', color: 'var(--dsw-color-text-secondary)' }}>
            {t('noPendingPairings')}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            {summary.pendingPairings.map(p => (
              <div
                key={p.nodeId}
                data-testid={`pairing-row-${p.nodeId}`}
                style={{
                  padding: '12px',
                  borderRadius: '10px',
                  border: '1px solid var(--dsw-color-border-subtle)',
                  background: 'var(--dsw-color-bg-secondary)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '12px',
                }}
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <strong>{p.displayName}</strong>
                  <Tag tone="info">{p.nodeId}</Tag>
                </div>
                <div
                  data-testid={`captain-sas-${p.nodeId}`}
                  style={{ fontSize: '22px', fontWeight: 700, letterSpacing: '3px' }}
                >
                  {p.sas}
                </div>
                <div style={{ display: 'flex', gap: '6px' }}>
                  <Button
                    size="sm"
                    variant="primary"
                    data-testid={`approve-pairing-${p.nodeId}`}
                    onClick={() => void props.onDecidePairing(props.roomId, p.nodeId, true)}
                  >
                    {t('approvePairingBtn')}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    data-testid={`reject-pairing-${p.nodeId}`}
                    onClick={() => void props.onDecidePairing(props.roomId, p.nodeId, false)}
                  >
                    {t('rejectPairingBtn')}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )
      ) : (
        <div
          data-testid="member-pairing-dialog-sas"
          style={{
            padding: '20px',
            textAlign: 'center',
            fontSize: '28px',
            fontWeight: 700,
            letterSpacing: '6px',
            borderRadius: '12px',
            background: 'var(--dsw-color-bg-secondary)',
            border: '1px solid var(--dsw-color-border-subtle)',
          }}
        >
          {summary?.localSas ?? '------'}
        </div>
      )}
    </Modal>
  )
}
