import { Button, Pill, StateDot, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { LocalRoomSummary } from '@dsh-multiplayer/protocol'
import type { MultiplayerLocaleKey } from '../i18n.js'
import type { InspectorTab } from '../model.js'
import { connectionToDotState } from './RoomRail.js'

function connectionLabelKey(conn: LocalRoomSummary['connection']): MultiplayerLocaleKey {
  switch (conn) {
    case 'hosting':
      return 'statusHosting'
    case 'connected':
      return 'statusConnected'
    case 'waiting_pairing':
      return 'statusWaitingPairing'
    case 'host_offline':
      return 'statusHostOffline'
    case 'connecting':
    case 'idle':
      return 'statusIdle'
  }
}

export function RoomHeader(props: {
  readonly summary: LocalRoomSummary
  readonly inspectorTab: InspectorTab
  readonly onOpenInvite: () => void
  readonly onOpenPairing: () => void
  readonly onLeaveOrStop: () => void
  readonly onResumeHosting?: () => void
  readonly onToggleInspector: (tab: 'tasks' | 'members') => void
  readonly t: (k: MultiplayerLocaleKey) => string
}) {
  const { summary, t } = props
  const hasCaptainPairings = summary.role === 'captain' && summary.pendingPairings.length > 0
  const isMemberWaitingPairing = summary.role === 'member' && summary.connection === 'waiting_pairing'

  return (
    <header style={{ display: 'flex', flexDirection: 'column', borderBottom: '1px solid var(--dsw-color-border-subtle)' }}>
      <div
        data-testid="room-header"
        style={{
          padding: '10px 16px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '12px',
          background: 'var(--dsw-color-bg-primary)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
          <StateDot state={connectionToDotState(summary.connection)} />
          <strong data-testid="room-header-name" style={{ fontSize: '15px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {summary.roomName}
          </strong>
          <Tag tone={summary.role === 'captain' ? 'info' : 'neutral'}>
            {summary.role === 'captain' ? t('roleCaptain') : t('roleMember')}
          </Tag>
          <Tag tone={summary.connection === 'host_offline' ? 'danger' : summary.connection === 'waiting_pairing' ? 'warning' : 'outline'}>
            {t(connectionLabelKey(summary.connection))}
          </Tag>
          <Tag tone="quiet">{summary.mode}</Tag>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
          <Pill
            active={props.inspectorTab === 'tasks'}
            data-testid="toggle-tasks-btn"
            onClick={() => props.onToggleInspector('tasks')}
          >
            {t('inspectorToggleTasks')}
          </Pill>
          <Pill
            active={props.inspectorTab === 'members'}
            data-testid="toggle-members-btn"
            onClick={() => props.onToggleInspector('members')}
          >
            {t('inspectorToggleMembers')}
          </Pill>
          {summary.role === 'captain' && summary.connection === 'hosting' && (
            <Button size="sm" variant="primary" data-testid="header-invite-btn" onClick={props.onOpenInvite}>
              {t('inviteBtn')}
            </Button>
          )}
          {summary.role === 'captain' && summary.connection === 'idle' ? (
            <Button size="sm" variant="primary" data-testid="header-resume-btn" onClick={props.onResumeHosting}>
              {t('resumeHostingBtn')}
            </Button>
          ) : (
            <Button size="sm" variant="ghost" data-testid="header-leave-btn" onClick={props.onLeaveOrStop}>
              {summary.role === 'captain' ? t('stopHostingBtn') : t('leaveRoomBtn')}
            </Button>
          )}
        </div>
      </div>

      {/* Prominent SAS Pairing Banner (Captain or Member) */}
      {(hasCaptainPairings || isMemberWaitingPairing) && (
        <div
          data-testid="pairing-banner"
          style={{
            padding: '8px 16px',
            background: 'var(--dsw-color-bg-secondary)',
            borderTop: '1px solid var(--dsw-color-border-subtle)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            fontSize: '13px',
          }}
        >
          {hasCaptainPairings ? (
            <span>
              <strong>{t('pairingBannerCaptain')}</strong> ({summary.pendingPairings.length})
            </span>
          ) : (
            <span>
              {t('pairingBannerMember')}{' '}
              <strong data-testid="member-sas-code" style={{ fontSize: '15px', letterSpacing: '2px' }}>
                {summary.localSas ?? '------'}
              </strong>
            </span>
          )}
          <Button size="sm" variant="outline" data-testid="review-pairing-btn" onClick={props.onOpenPairing}>
            {t('reviewPairingBtn')}
          </Button>
        </div>
      )}
    </header>
  )
}
