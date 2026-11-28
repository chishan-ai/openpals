import { useState } from 'react'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ActorView, MessageView, ThreadStatus, ThreadView } from '@dsh-multiplayer/protocol'
import type { MultiplayerLocaleKey } from '../i18n.js'

export function ThreadPane(props: {
  readonly thread?: ThreadView
  readonly draftRootMessage?: MessageView
  readonly messages: readonly MessageView[]
  readonly actors: readonly ActorView[]
  readonly online: boolean
  readonly onReply: (bodyMd: string) => Promise<void>
  readonly onToggleStatus?: (next: ThreadStatus) => Promise<void>
  readonly onClose: () => void
  readonly t: (k: MultiplayerLocaleKey) => string
}) {
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)

  const actorMap = new Map(props.actors.map(a => [a.actorId, a]))
  const threadMsgs = props.thread
    ? props.messages.filter(
        m => m.messageId === props.thread!.rootMessageId || m.threadId === props.thread!.threadId,
      )
    : props.draftRootMessage
      ? [props.draftRootMessage]
      : []

  const submit = async () => {
    const text = draft.trim()
    if (!text || sending || !props.online) return
    setSending(true)
    try {
      await props.onReply(text)
      setDraft('')
    } finally {
      setSending(false)
    }
  }

  return (
    <section
      data-testid="thread-pane"
      style={{
        width: '320px',
        flexShrink: 0,
        borderLeft: '1px solid var(--dsw-color-border-subtle)',
        background: 'var(--dsw-color-bg-secondary)',
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
      }}
    >
      <div
        style={{
          padding: '10px 12px',
          borderBottom: '1px solid var(--dsw-color-border-subtle)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
          <strong style={{ fontSize: '13px' }}>{props.t('threadTitle')}</strong>
          {props.thread && (
            <Tag tone={props.thread.status === 'resolved' ? 'success' : 'info'}>
              {props.thread.status === 'resolved' ? props.t('threadStatusResolved') : props.t('threadStatusOpen')}
            </Tag>
          )}
        </div>
        <div style={{ display: 'flex', gap: '4px' }}>
          {props.online && props.thread && props.onToggleStatus && (
            <Button
              size="sm"
              variant="outline"
              data-testid="thread-resolve-btn"
              onClick={() => void props.onToggleStatus!(props.thread!.status === 'resolved' ? 'open' : 'resolved')}
            >
              {props.thread.status === 'resolved' ? props.t('reopenThreadBtn') : props.t('resolveThreadBtn')}
            </Button>
          )}
          <Button size="sm" variant="ghost" data-testid="thread-close-btn" onClick={props.onClose}>
            ✕
          </Button>
        </div>
      </div>

      <div style={{ flex: 1, overflowY: 'auto', padding: '12px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
        {threadMsgs.map((m) => {
          const sender = actorMap.get(m.senderActorId)
          return (
            <div
              key={m.messageId}
              style={{
                padding: '8px 10px',
                borderRadius: '8px',
                background: 'var(--dsw-color-bg-primary)',
                border: '1px solid var(--dsw-color-border-subtle)',
                fontSize: '12px',
                display: 'flex',
                flexDirection: 'column',
                gap: '4px',
              }}
            >
              <strong>@{sender?.handle ?? m.senderActorId}</strong>
              <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{m.bodyMd}</div>
            </div>
          )
        })}
      </div>

      <div style={{ padding: '10px 12px', borderTop: '1px solid var(--dsw-color-border-subtle)', display: 'flex', gap: '6px' }}>
        <textarea
          data-testid="thread-composer-input"
          value={draft}
          disabled={!props.online || sending}
          placeholder={props.t('threadComposerPlaceholder')}
          rows={2}
          onChange={e => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              void submit()
            }
          }}
          style={{
            flex: 1,
            resize: 'none',
            padding: '6px 8px',
            borderRadius: '8px',
            border: '1px solid var(--dsw-color-border-subtle)',
            background: 'var(--dsw-color-bg-primary)',
            color: 'var(--dsw-color-text-primary)',
            fontFamily: 'inherit',
            fontSize: '12px',
          }}
        />
        <Button size="sm" variant="primary" data-testid="thread-send-btn" disabled={!props.online || !draft.trim() || sending} onClick={() => void submit()}>
          {props.t('sendBtn')}
        </Button>
      </div>
    </section>
  )
}
