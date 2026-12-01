import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { MultiplayerLocaleKey } from '../i18n.js'

export function EmptyState(props: {
  readonly onOpenHost: () => void
  readonly onOpenQuickTunnelHost?: () => void
  readonly onOpenJoin: () => void
  readonly t: (k: MultiplayerLocaleKey) => string
}) {
  return (
    <div
      data-testid="room-empty-state"
      style={{
        flex: 1,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '32px',
        gap: '16px',
        textAlign: 'center',
      }}
    >
      <div style={{ maxWidth: '480px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
        <h2 style={{ margin: 0, fontSize: '20px', fontWeight: 600, color: 'var(--dsw-color-text-primary)' }}>
          {props.t('emptyTitle')}
        </h2>
        <p style={{ margin: 0, fontSize: '13px', lineHeight: 1.6, color: 'var(--dsw-color-text-secondary)' }}>
          {props.t('emptySubtitle')}
        </p>
      </div>

      <div style={{ display: 'flex', gap: '12px', marginTop: '4px', flexWrap: 'wrap', justifyContent: 'center' }}>
        <Button variant="primary" data-testid="empty-host-btn" onClick={props.onOpenHost}>
          {props.t('hostRoomBtn')}
        </Button>
        {props.onOpenQuickTunnelHost && (
          <Button variant="outline" data-testid="empty-quick-tunnel-btn" onClick={props.onOpenQuickTunnelHost}>
            {props.t('quickTunnelHostBtn')}
          </Button>
        )}
        <Button variant="outline" data-testid="empty-join-btn" onClick={props.onOpenJoin}>
          {props.t('joinRoomBtn')}
        </Button>
      </div>

      <code
        style={{
          marginTop: '8px',
          maxWidth: '520px',
          padding: '6px 12px',
          borderRadius: '8px',
          background: 'var(--dsw-color-bg-secondary)',
          border: '1px solid var(--dsw-color-border-subtle)',
          color: 'var(--dsw-color-text-tertiary, var(--dsw-color-text-secondary))',
          fontSize: '12px',
          whiteSpace: 'normal',
          lineHeight: 1.5,
        }}
      >
        {props.t('emptyCliHint')}
      </code>
    </div>
  )
}
