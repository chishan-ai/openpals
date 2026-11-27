import { Button, StateDot, type StateDotState } from '@deepseek-ai/dsh-client-ui-primitives'
import type { LocalRoomSummary, RoomConnectionState, RoomId } from '@dsh-multiplayer/protocol'
import type { MultiplayerLocaleKey } from '../i18n.js'

export function connectionToDotState(conn: RoomConnectionState): StateDotState {
  switch (conn) {
    case 'hosting':
    case 'connected':
      return 'done'
    case 'connecting':
      return 'ongoing'
    case 'waiting_pairing':
      return 'warning'
    case 'host_offline':
      return 'error'
    case 'idle':
      return 'idle'
  }
}

export function RoomRail(props: {
  readonly rooms: readonly LocalRoomSummary[]
  readonly activeRoomId: RoomId | null
  readonly onSelectRoom: (roomId: RoomId) => void
  readonly onOpenHost: () => void
  readonly onOpenJoin: () => void
  readonly t: (k: MultiplayerLocaleKey) => string
}) {
  return (
    <aside
      data-testid="room-rail"
      style={{
        width: '68px',
        flexShrink: 0,
        borderRight: '1px solid var(--dsw-color-border-subtle)',
        background: 'var(--dsw-color-bg-secondary)',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        padding: '12px 8px',
        gap: '10px',
      }}
    >
      <div
        style={{
          flex: 1,
          width: '100%',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: '8px',
          overflowY: 'auto',
        }}
      >
        {props.rooms.map((room) => {
          const isActive = room.roomId === props.activeRoomId
          const initials = room.roomName.trim().slice(0, 2).toUpperCase() || 'RM'
          const badgeCount = room.mentionCount > 0 ? room.mentionCount : room.unreadCount
          const hasPairing = room.pendingPairings.length > 0 || room.connection === 'waiting_pairing'
          return (
            <button
              key={room.roomId}
              type="button"
              data-testid={`room-rail-item-${room.roomId}`}
              title={`${room.roomName} (${room.connection})`}
              onClick={() => props.onSelectRoom(room.roomId)}
              style={{
                position: 'relative',
                width: '44px',
                height: '44px',
                borderRadius: isActive ? '12px' : '16px',
                border: isActive
                  ? '2px solid var(--dsw-color-accent-primary, #3b82f6)'
                  : '1px solid var(--dsw-color-border-subtle)',
                background: isActive ? 'var(--dsw-color-bg-primary)' : 'transparent',
                color: 'var(--dsw-color-text-primary)',
                fontWeight: 600,
                fontSize: '13px',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <span>{initials}</span>
              <span style={{ position: 'absolute', left: '3px', bottom: '3px', display: 'flex' }}>
                <StateDot state={connectionToDotState(room.connection)} size={8} />
              </span>
              {(badgeCount > 0 || hasPairing) && (
                <span
                  data-testid={`room-rail-badge-${room.roomId}`}
                  style={{
                    position: 'absolute',
                    top: '-4px',
                    right: '-4px',
                    minWidth: '16px',
                    height: '16px',
                    padding: '0 4px',
                    borderRadius: '999px',
                    fontSize: '10px',
                    fontWeight: 700,
                    lineHeight: '16px',
                    textAlign: 'center',
                    background: room.mentionCount > 0 || hasPairing
                      ? 'var(--dsw-color-status-danger, #dc2626)'
                      : 'var(--dsw-color-text-secondary)',
                    color: '#fff',
                  }}
                >
                  {badgeCount > 0 ? badgeCount : '!'}
                </span>
              )}
            </button>
          )
        })}
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', width: '100%' }}>
        <Button
          size="sm"
          variant="outline"
          data-testid="room-rail-host-btn"
          title={props.t('hostRoomBtn')}
          onClick={props.onOpenHost}
          style={{ width: '100%', justifyContent: 'center', padding: 0 }}
        >
          +
        </Button>
        <Button
          size="sm"
          variant="ghost"
          data-testid="room-rail-join-btn"
          title={props.t('joinRoomBtn')}
          onClick={props.onOpenJoin}
          style={{ width: '100%', justifyContent: 'center', padding: 0, fontSize: '11px' }}
        >
          ↗
        </Button>
      </div>
    </aside>
  )
}
