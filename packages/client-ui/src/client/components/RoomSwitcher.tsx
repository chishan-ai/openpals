import { useEffect, useRef, useState } from 'react'
import {
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  MenuSurface,
  StateDot,
  useDismissOnOutsidePointer,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { LocalRoomSummary, RoomId } from '@dsh-multiplayer/protocol'
import type { MultiplayerLocaleKey } from '../i18n.js'
import { connectionToDotState, roomInitials } from '../styles.js'

function modeLabel(mode: LocalRoomSummary['mode'], t: (k: MultiplayerLocaleKey) => string): string {
  switch (mode) {
    case 'relay':
      return t('switcherModeRelay')
    case 'tunnel':
      return t('switcherModeTunnel')
    case 'direct':
      return t('switcherModeDirect')
  }
}

export function RoomSwitcher(props: {
  readonly rooms: readonly LocalRoomSummary[]
  readonly activeSummary: LocalRoomSummary
  readonly onlineCount: number
  readonly onSelectRoom: (roomId: RoomId) => void
  readonly onOpenHost: () => void
  readonly onOpenJoin: () => void
  readonly onLeaveOrStop: () => void
  readonly t: (k: MultiplayerLocaleKey) => string
}) {
  const { activeSummary, t } = props
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  useDismissOnOutsidePointer(rootRef, open, setOpen)

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  const otherAttentionCount = props.rooms
    .filter(r => r.roomId !== activeSummary.roomId)
    .reduce((sum, r) => {
      const att = r.mentionCount > 0
        ? r.mentionCount
        : r.pendingPairings.length > 0
          ? r.pendingPairings.length
          : r.unreadCount
      return sum + att
    }, 0)

  const activeOnline = activeSummary.connection === 'hosting' || activeSummary.connection === 'connected'
  const subText = activeOnline
    ? `${modeLabel(activeSummary.mode, t)} · ${Math.max(1, props.onlineCount)} ${t('switcherOnlineCountSuffix')}`
    : activeSummary.connection === 'waiting_pairing'
      ? t('statusWaitingPairing')
      : activeSummary.connection === 'host_offline'
        ? t('statusHostOffline')
        : t('statusIdle')

  return (
    <div ref={rootRef} style={{ position: 'relative', width: '100%' }}>
      <button
        type="button"
        className="mp-switcher-btn"
        data-testid="room-switcher-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: 1, minWidth: 0 }}>
          <div
            className="mp-mono"
            style={{
              width: '30px',
              height: '30px',
              borderRadius: 'var(--dsw-radius-sm, 8px)',
              background: 'var(--dsw-alias-button-primary-fill)',
              color: 'var(--dsw-alias-label-primary-foreground)',
              fontSize: '11px',
              fontWeight: 500,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            {roomInitials(activeSummary.roomName)}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, flex: 1 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '4px', minWidth: 0 }}>
              <span
                data-testid="room-header-name"
                style={{
                  fontSize: '13px',
                  fontWeight: 500,
                  lineHeight: '18px',
                  color: 'var(--dsw-alias-label-primary)',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {activeSummary.roomName}
              </span>
              <span style={{ display: 'inline-flex', color: 'var(--dsw-alias-label-tertiary)', flexShrink: 0 }}>
                <IconChevronDownOutlineRegular size={12} />
              </span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '5px', minWidth: 0 }}>
              <StateDot state={connectionToDotState(activeSummary.connection)} size={6} />
              <span
                style={{
                  fontSize: '11px',
                  lineHeight: '15px',
                  color: 'var(--dsw-alias-label-tertiary)',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {subText}
              </span>
            </div>
          </div>
        </div>

        {otherAttentionCount > 0 && (
          <span
            data-testid="room-switcher-other-unread"
            className="mp-mono"
            style={{
              padding: '2px 6px',
              borderRadius: '999px',
              background: 'var(--dsw-alias-state-business-tertiary)',
              color: 'var(--dsw-alias-state-business-primary)',
              fontSize: '10px',
              fontWeight: 500,
              lineHeight: '14px',
              flexShrink: 0,
            }}
          >
            +{otherAttentionCount}
          </span>
        )}
      </button>

      {open && (
        <MenuSurface
          role="menu"
          data-testid="room-switcher-menu"
          className="mp-menu-popup"
          style={{
            position: 'absolute',
            top: 'calc(100% + 6px)',
            left: 0,
            width: '284px',
            zIndex: 50,
            display: 'flex',
            flexDirection: 'column',
            gap: '2px',
          }}
        >
          <div
            style={{
              padding: '4px 8px',
              fontSize: '11px',
              lineHeight: '15px',
              color: 'var(--dsw-alias-label-tertiary)',
            }}
          >
            {t('switcherJoinedRooms')} ({props.rooms.length})
          </div>

          {props.rooms.map((room) => {
            const isActive = room.roomId === activeSummary.roomId
            const roleStr = room.role === 'captain' ? t('roleCaptain') : t('roleMember')
            const pendingCount = room.pendingPairings.length
            const roomSub = pendingCount > 0
              ? `${roleStr} · ${pendingCount} ${t('switcherPendingApplicantSuffix')}`
              : `${roleStr} · ${modeLabel(room.mode, t)}`

            return (
              <button
                key={room.roomId}
                type="button"
                role="menuitem"
                className="mp-menu-row"
                data-active={isActive ? 'true' : 'false'}
                data-testid={`room-switcher-item-${room.roomId}`}
                onClick={() => {
                  props.onSelectRoom(room.roomId)
                  setOpen(false)
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flex: 1 }}>
                  <div
                    className="mp-mono"
                    style={{
                      width: '26px',
                      height: '26px',
                      borderRadius: 'var(--dsw-radius-sm, 8px)',
                      background: isActive ? 'var(--dsw-alias-button-primary-fill)' : 'var(--dsw-alias-bg-module-platform)',
                      color: isActive ? 'var(--dsw-alias-label-primary-foreground)' : 'var(--dsw-alias-label-secondary)',
                      fontSize: '10px',
                      fontWeight: 500,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                    }}
                  >
                    {roomInitials(room.roomName)}
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: '1px', minWidth: 0, flex: 1 }}>
                    <span
                      style={{
                        fontSize: '13px',
                        fontWeight: 500,
                        lineHeight: '18px',
                        color: 'var(--dsw-alias-label-primary)',
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {room.roomName}
                    </span>
                    <span
                      style={{
                        fontSize: '11px',
                        lineHeight: '15px',
                        color: 'var(--dsw-alias-label-tertiary)',
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {roomSub}
                    </span>
                  </div>
                </div>

                {pendingCount > 0 || room.connection === 'waiting_pairing' ? (
                  <span
                    data-testid={`room-switcher-badge-${room.roomId}`}
                    style={{
                      padding: '2px 7px',
                      borderRadius: '999px',
                      background: 'var(--dsw-alias-state-warn-tertiary)',
                      color: 'var(--dsw-alias-state-warn-label)',
                      fontSize: '11px',
                      fontWeight: 500,
                      lineHeight: '15px',
                      flexShrink: 0,
                    }}
                  >
                    {t('switcherPendingPairingPrefix')} {pendingCount || 1}
                  </span>
                ) : room.mentionCount > 0 || room.unreadCount > 0 ? (
                  <span
                    data-testid={`room-switcher-badge-${room.roomId}`}
                    data-count={room.mentionCount > 0 ? room.mentionCount : room.unreadCount}
                    style={{
                      padding: '2px 7px',
                      borderRadius: '999px',
                      background: 'var(--dsw-alias-state-business-tertiary)',
                      color: 'var(--dsw-alias-state-business-primary)',
                      fontSize: '11px',
                      fontWeight: 500,
                      lineHeight: '15px',
                      flexShrink: 0,
                    }}
                  >
                    {room.mentionCount > 0
                      ? `${room.mentionCount} ${t('switcherUnreadMentionsSuffix')}`
                      : room.unreadCount}
                  </span>
                ) : isActive ? (
                  <span style={{ display: 'inline-flex', color: 'var(--dsw-alias-label-primary)', flexShrink: 0 }}>
                    <IconCheckOutlineRegular size={14} />
                  </span>
                ) : null}
              </button>
            )
          })}

          <div style={{ padding: '3px 6px' }}>
            <div className="mp-hairline-b" style={{ width: '100%' }} />
          </div>

          <button
            type="button"
            role="menuitem"
            className="mp-menu-row"
            data-testid="room-switcher-host-btn"
            onClick={() => {
              setOpen(false)
              props.onOpenHost()
            }}
          >
            <span>{t('switcherHostAction')}</span>
            <span className="mp-mono" style={{ fontSize: '11px', color: 'var(--dsw-alias-label-caption)' }}>
              /room host
            </span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="mp-menu-row"
            data-testid="room-switcher-join-btn"
            onClick={() => {
              setOpen(false)
              props.onOpenJoin()
            }}
          >
            <span>{t('switcherJoinAction')}</span>
            <span className="mp-mono" style={{ fontSize: '11px', color: 'var(--dsw-alias-label-caption)' }}>
              /room join
            </span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="mp-menu-row"
            data-danger="true"
            data-testid="room-switcher-leave-btn"
            onClick={() => {
              setOpen(false)
              props.onLeaveOrStop()
            }}
          >
            <span>{activeSummary.role === 'captain' ? t('stopHostingBtn') : t('leaveRoomBtn')}</span>
          </button>
        </MenuSurface>
      )}
    </div>
  )
}
