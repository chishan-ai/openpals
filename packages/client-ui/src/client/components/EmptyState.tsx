import { useState } from 'react'
import { Button, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import type { LocalRoomSummary, RoomId } from 'openpals-protocol'
import type { OpenPalsLocaleKey } from '../i18n.js'
import { connectionToDotState } from '../styles.js'

export function EmptyState(props: {
  readonly rooms: readonly LocalRoomSummary[]
  readonly onSelectRoom: (roomId: RoomId) => void
  readonly onOpenHost: () => void
  readonly onOpenJoin: () => void
  readonly onLaunchSoloSandbox?: () => Promise<unknown>
  readonly t: (k: OpenPalsLocaleKey) => string
}) {
  const [sandboxBusy, setSandboxBusy] = useState(false)

  const handleSoloSandbox = async () => {
    if (!props.onLaunchSoloSandbox || sandboxBusy) return
    setSandboxBusy(true)
    try {
      await props.onLaunchSoloSandbox()
    } catch {
      // Error banner is handled by ClientRoomModel.lastError
    } finally {
      setSandboxBusy(false)
    }
  }
  return (
    <div
      data-testid="room-empty-state"
      className="mp-scroll"
      style={{
        flex: 1,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '44px 32px',
        gap: '28px',
        background: 'var(--dsw-alias-bg-base)',
      }}
    >
      {/* 56x56 R18 Hero Badge */}
      <div
        style={{
          width: '56px',
          height: '56px',
          borderRadius: 'var(--dsw-radius-xl, 18px)',
          border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-state-business-primary)',
          background: 'var(--dsw-alias-state-business-tertiary)',
          color: 'var(--dsw-alias-state-business-primary)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0,
        }}
      >
        <svg width="26" height="26" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="9" cy="8.5" r="3.25" stroke="currentColor" strokeWidth="1.6" />
          <circle cx="16.5" cy="9.5" r="2.5" stroke="currentColor" strokeWidth="1.6" />
          <path d="M3.5 19c0-2.9 2.45-5 5.5-5s5.5 2.1 5.5 5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          <path d="M14.5 19c.25-2.1 1.85-3.75 4-3.75 1.65 0 3 .9 3.6 2.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      </div>

      {/* Hero Title & Subtitle */}
      <div
        style={{
          maxWidth: '640px',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: '10px',
          textAlign: 'center',
        }}
      >
        <h2
          style={{
            margin: 0,
            fontSize: '22px',
            fontWeight: 600,
            lineHeight: '30px',
            color: 'var(--dsw-alias-label-primary)',
          }}
        >
          {props.t('emptyTitle')}
        </h2>
        <p
          style={{
            margin: 0,
            fontSize: '14px',
            lineHeight: '22px',
            color: 'var(--dsw-alias-label-secondary)',
          }}
        >
          {props.t('emptySubtitle')}
        </p>
      </div>

      {/* Dual Symmetric Action Cards */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          justifyContent: 'center',
          alignItems: 'stretch',
          gap: '20px',
        }}
      >
        {/* Create Room Card */}
        <div
          style={{
            width: '368px',
            maxWidth: '100%',
            padding: '24px',
            borderRadius: 'var(--dsw-radius-xl, 20px)',
            border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
            background: 'var(--dsw-alias-card-fill)',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-start',
            gap: '16px',
          }}
        >
          <div
            aria-hidden="true"
            style={{
              width: '40px',
              height: '40px',
              borderRadius: '12px',
              background: 'var(--dsw-alias-state-business-tertiary)',
              border: 'var(--dsh-hairline-width, 0.5px) solid color-mix(in srgb, var(--dsw-alias-state-business-primary, #4A6CF7) 28%, transparent)',
              color: 'var(--dsw-alias-state-business-primary, #4A6CF7)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: '18px',
              fontWeight: 600,
            }}
          >
            +
          </div>

          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <div style={{ fontSize: '16px', fontWeight: 500, lineHeight: '24px', color: 'var(--dsw-alias-label-primary)' }}>
              {props.t('emptyCaptainTitle')}
            </div>
            <div style={{ fontSize: '13px', lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' }}>
              {props.t('emptyCaptainDesc')}
            </div>
          </div>

          <Button
            variant="primary"
            data-testid="empty-host-btn"
            onClick={props.onOpenHost}
            style={{ width: '100%', justifyContent: 'center' }}
          >
            {props.t('emptyCaptainBtn')}
          </Button>
        </div>

        {/* Join Room Card */}
        <div
          style={{
            width: '368px',
            maxWidth: '100%',
            padding: '24px',
            borderRadius: 'var(--dsw-radius-xl, 20px)',
            border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
            background: 'var(--dsw-alias-card-fill)',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-start',
            gap: '16px',
          }}
        >
          <div
            aria-hidden="true"
            style={{
              width: '40px',
              height: '40px',
              borderRadius: '12px',
              background: 'color-mix(in srgb, var(--dsw-alias-state-success-primary, #10B981) 12%, transparent)',
              border: 'var(--dsh-hairline-width, 0.5px) solid color-mix(in srgb, var(--dsw-alias-state-success-primary, #10B981) 30%, transparent)',
              color: 'var(--dsw-alias-state-success-primary, #10B981)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: '16px',
              fontWeight: 600,
            }}
          >
            →
          </div>

          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '6px' }}>
            <div style={{ fontSize: '16px', fontWeight: 500, lineHeight: '24px', color: 'var(--dsw-alias-label-primary)' }}>
              {props.t('emptyPeerTitle')}
            </div>
            <div style={{ fontSize: '13px', lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' }}>
              {props.t('emptyPeerDesc')}
            </div>
          </div>

          <Button
            variant="outline"
            data-testid="empty-join-btn"
            onClick={props.onOpenJoin}
            style={{ width: '100%', justifyContent: 'center' }}
          >
            {props.t('emptyPeerBtn')}
          </Button>
        </div>
      </div>

      {/* Solo Dual-Agent Sandbox Strip (instant zero-teammate onboarding) */}
      {props.onLaunchSoloSandbox && (
        <div
          data-testid="empty-solo-sandbox-strip"
          style={{
            width: '756px',
            maxWidth: '100%',
            padding: '12px 16px',
            borderRadius: 'var(--dsw-radius-xl, 16px)',
            border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
            background: 'var(--dsw-alias-card-fill)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '12px',
          }}
        >
          <span style={{ fontSize: '13px', lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)', flex: 1, minWidth: '220px' }}>
            {props.t('emptySoloSandboxHint')}
          </span>
          <Button
            size="sm"
            variant="outline"
            data-testid="empty-solo-sandbox-btn"
            disabled={sandboxBusy}
            onClick={() => void handleSoloSandbox()}
          >
            {sandboxBusy ? props.t('emptySoloSandboxBusyBtn') : props.t('emptySoloSandboxBtn')}
          </Button>
        </div>
      )}

      {/* Existing Rooms Quick Strip if any local rooms exist while activeRoomId is null */}
      {props.rooms.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', justifyContent: 'center' }}>
          {props.rooms.map(r => (
            <Button
              key={r.roomId}
              size="sm"
              variant="outline"
              data-testid={`empty-resume-room-${r.roomId}`}
              onClick={() => props.onSelectRoom(r.roomId)}
            >
              <StateDot state={connectionToDotState(r.connection)} size={6} />
              <span style={{ marginLeft: '6px' }}>{r.roomName}</span>
            </Button>
          ))}
        </div>
      )}

      {/* Bottom E2EE Trust Pill */}
      <div
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: '8px',
          padding: '7px 14px',
          borderRadius: '999px',
          border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
          background: 'var(--dsw-alias-card-fill)',
          color: 'var(--dsw-alias-label-secondary)',
          fontSize: '12px',
          lineHeight: '18px',
        }}
      >
        <StateDot state="done" size={8} />
        <span>{props.t('emptySecurityPill')}</span>
      </div>
    </div>
  )
}
