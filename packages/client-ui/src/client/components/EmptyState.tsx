import { useState } from 'react'
import { Button, StateDot, Tag, writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import type { LocalRoomSummary, RoomId } from 'openpals-protocol'
import type { MultiplayerLocaleKey } from '../i18n.js'
import { connectionToDotState } from '../styles.js'

const CAPTAIN_CLI_CMD = 'npx openpals host --name my-room --tunnel'
const PEER_CLI_CMD = 'npx openpals join'

export function EmptyState(props: {
  readonly rooms: readonly LocalRoomSummary[]
  readonly onSelectRoom: (roomId: RoomId) => void
  readonly onOpenHost: () => void
  readonly onOpenQuickTunnelHost?: () => void
  readonly onOpenJoin: () => void
  readonly t: (k: MultiplayerLocaleKey) => string
}) {
  const [copiedKey, setCopiedKey] = useState<'captain' | 'peer' | null>(null)

  const handleCopy = async (key: 'captain' | 'peer', cmd: string) => {
    await writeClipboard(cmd)
    setCopiedKey(key)
    setTimeout(() => {
      setCopiedKey(prev => (prev === key ? null : prev))
    }, 1800)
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
        gap: '26px',
        background: 'var(--dsw-alias-bg-base)',
      }}
    >
      {/* 56x56 R20 Hero Badge */}
      <div
        style={{
          width: '56px',
          height: '56px',
          borderRadius: 'var(--dsw-radius-xl, 20px)',
          border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-state-business-primary)',
          background: 'var(--dsw-alias-state-business-tertiary)',
          color: 'var(--dsw-alias-state-business-primary)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0,
        }}
      >
        <svg width="28" height="28" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="9" cy="8.5" r="3.25" stroke="currentColor" strokeWidth="1.6" />
          <circle cx="16.5" cy="9.5" r="2.5" stroke="currentColor" strokeWidth="1.6" />
          <path d="M3.5 19c0-2.9 2.45-5 5.5-5s5.5 2.1 5.5 5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          <path d="M14.5 19c.25-2.1 1.85-3.75 4-3.75 1.65 0 3 .9 3.6 2.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      </div>

      {/* Hero Title & Subtitle */}
      <div
        style={{
          maxWidth: '680px',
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
            fontSize: '20px',
            fontWeight: 500,
            lineHeight: '28px',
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

      {/* Dual 372px R20 Action Cards */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          justifyContent: 'center',
          gap: '20px',
        }}
      >
        {/* Captain Card */}
        <div
          style={{
            width: '372px',
            maxWidth: '100%',
            padding: '22px',
            borderRadius: 'var(--dsw-radius-xl, 20px)',
            border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
            background: 'var(--dsw-alias-card-fill)',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-start',
            gap: '14px',
          }}
        >
          <Tag tone="info">{props.t('emptyCaptainTag')}</Tag>
          <div style={{ fontSize: '16px', fontWeight: 500, lineHeight: '24px', color: 'var(--dsw-alias-label-primary)' }}>
            {props.t('emptyCaptainTitle')}
          </div>
          <div style={{ fontSize: '13px', lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' }}>
            {props.t('emptyCaptainDesc')}
          </div>

          <div
            style={{
              width: '100%',
              padding: '8px 10px',
              borderRadius: 'var(--dsw-radius-md, 12px)',
              border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)',
              background: 'var(--dsw-alias-bg-layer-1)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '8px',
            }}
          >
            <code
              className="mp-mono"
              style={{
                fontSize: '11px',
                lineHeight: '16px',
                color: 'var(--dsw-alias-label-primary)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {CAPTAIN_CLI_CMD}
            </code>
            <button
              type="button"
              onClick={() => void handleCopy('captain', CAPTAIN_CLI_CMD)}
              style={{
                border: 'none',
                background: 'transparent',
                padding: 0,
                cursor: 'pointer',
                color: 'var(--dsw-alias-state-business-primary)',
                fontFamily: 'var(--dsw-font-family)',
                fontSize: '11px',
                fontWeight: 500,
                flexShrink: 0,
              }}
            >
              {copiedKey === 'captain' ? props.t('copiedShortBtn') : props.t('copyShortBtn')}
            </button>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', width: '100%' }}>
            <Button
              variant="primary"
              data-testid="empty-host-btn"
              onClick={props.onOpenHost}
              style={{ width: '100%', justifyContent: 'center' }}
            >
              {props.t('emptyCaptainBtn')}
            </Button>
            {props.onOpenQuickTunnelHost && (
              <Button
                variant="outline"
                data-testid="empty-quick-tunnel-btn"
                onClick={props.onOpenQuickTunnelHost}
                style={{ width: '100%', justifyContent: 'center' }}
              >
                {props.t('quickTunnelHostBtn')}
              </Button>
            )}
          </div>
        </div>

        {/* Peer Card */}
        <div
          style={{
            width: '372px',
            maxWidth: '100%',
            padding: '22px',
            borderRadius: 'var(--dsw-radius-xl, 20px)',
            border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
            background: 'var(--dsw-alias-card-fill)',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-start',
            gap: '14px',
          }}
        >
          <Tag tone="success">{props.t('emptyPeerTag')}</Tag>
          <div style={{ fontSize: '16px', fontWeight: 500, lineHeight: '24px', color: 'var(--dsw-alias-label-primary)' }}>
            {props.t('emptyPeerTitle')}
          </div>
          <div style={{ fontSize: '13px', lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' }}>
            {props.t('emptyPeerDesc')}
          </div>

          <div
            style={{
              width: '100%',
              padding: '8px 10px',
              borderRadius: 'var(--dsw-radius-md, 12px)',
              border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)',
              background: 'var(--dsw-alias-bg-layer-1)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '8px',
            }}
          >
            <code
              className="mp-mono"
              style={{
                fontSize: '11px',
                lineHeight: '16px',
                color: 'var(--dsw-alias-label-primary)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {PEER_CLI_CMD}
            </code>
            <button
              type="button"
              onClick={() => void handleCopy('peer', PEER_CLI_CMD)}
              style={{
                border: 'none',
                background: 'transparent',
                padding: 0,
                cursor: 'pointer',
                color: 'var(--dsw-alias-state-business-primary)',
                fontFamily: 'var(--dsw-font-family)',
                fontSize: '11px',
                fontWeight: 500,
                flexShrink: 0,
              }}
            >
              {copiedKey === 'peer' ? props.t('copiedShortBtn') : props.t('copyShortBtn')}
            </button>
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

      {/* Bottom E2EE Security Pill */}
      <div
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: '8px',
          padding: '6px 14px',
          borderRadius: '999px',
          background: 'var(--dsw-alias-bg-module-platform)',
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
