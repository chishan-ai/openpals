import { useState } from 'react'
import { Button, Pill, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ActorView,
  AgentActivityState,
  ChannelId,
  MessageId,
  MessageView,
  ThreadId,
  ThreadView,
} from '@dsh-multiplayer/protocol'
import type { MultiplayerLocaleKey } from '../i18n.js'

function activityText(act: AgentActivityState, t: (k: MultiplayerLocaleKey) => string): string {
  switch (act.phase) {
    case 'thinking':
      return t('activityThinking')
    case 'running_tool':
      return act.detail ? `${t('activityRunningTool')}: ${act.detail}` : t('activityRunningTool')
    case 'waiting_local_approval':
      return act.detail ? `${t('activityWaitingApproval')}: ${act.detail}` : t('activityWaitingApproval')
    case 'budget_paused':
      return t('activityBudgetPaused')
    case 'idle':
      return ''
  }
}

export function ChannelView(props: {
  readonly channelId: ChannelId
  readonly channelName: string
  readonly messages: readonly MessageView[]
  readonly threads: readonly ThreadView[]
  readonly actors: readonly ActorView[]
  readonly activities: readonly AgentActivityState[]
  readonly online: boolean
  readonly onSendMessage: (bodyMd: string) => Promise<void>
  readonly onOpenThread: (threadId: ThreadId) => void
  readonly onStartReplyThread: (rootMessageId: MessageId) => void
  readonly t: (k: MultiplayerLocaleKey) => string
}) {
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)

  const actorMap = new Map(props.actors.map(a => [a.actorId, a]))
  const threadsByRootMsg = new Map(props.threads.map(th => [th.rootMessageId, th]))
  const threadsById = new Map(props.threads.map(th => [th.threadId, th]))

  // Root channel stream excludes pure thread replies unless they are root messages
  const channelMessages = props.messages.filter((m) => {
    if (!m.threadId) return true
    const th = threadsById.get(m.threadId)
    return th?.rootMessageId === m.messageId
  })

  const replyCounts = new Map<ThreadId, number>()
  for (const m of props.messages) {
    if (m.threadId) {
      const th = threadsById.get(m.threadId)
      if (th && th.rootMessageId !== m.messageId) {
        replyCounts.set(m.threadId, (replyCounts.get(m.threadId) ?? 0) + 1)
      }
    }
  }

  const submit = async () => {
    const body = draft.trim()
    if (!body || sending || !props.online) return
    setSending(true)
    try {
      await props.onSendMessage(body)
      setDraft('')
    } finally {
      setSending(false)
    }
  }

  const insertMention = (handle: string) => {
    setDraft(prev => `${prev}${prev.endsWith(' ') || prev === '' ? '' : ' '}@${handle} `)
  }

  const agentHandles = props.actors.filter(a => a.enabled && a.kind !== 'human')

  return (
    <div data-testid="channel-view" style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', height: '100%' }}>
      {!props.online && (
        <div
          data-testid="offline-mirror-banner"
          style={{
            padding: '8px 16px',
            fontSize: '12px',
            background: 'var(--dsw-color-bg-secondary)',
            borderBottom: '1px solid var(--dsw-color-border-subtle)',
            color: 'var(--dsw-color-text-secondary)',
          }}
        >
          {props.t('offlineReadonlyBanner')}
        </div>
      )}

      {/* Message stream */}
      <div
        data-testid="channel-message-list"
        style={{
          flex: 1,
          overflowY: 'auto',
          padding: '16px',
          display: 'flex',
          flexDirection: 'column',
          gap: '12px',
        }}
      >
        {channelMessages.length === 0 ? (
          <div style={{ color: 'var(--dsw-color-text-secondary)', fontSize: '13px', padding: '24px 0' }}>
            {props.t('noMessagesYet')}
          </div>
        ) : (
          channelMessages.map((msg) => {
            const sender = actorMap.get(msg.senderActorId)
            const owner = sender?.ownerHumanActorId ? actorMap.get(sender.ownerHumanActorId) : undefined
            const attachedThread = msg.threadId ? threadsById.get(msg.threadId) : threadsByRootMsg.get(msg.messageId)
            const replies = attachedThread ? (replyCounts.get(attachedThread.threadId) ?? 0) : 0

            return (
              <div
                key={msg.messageId}
                data-testid={`msg-item-${msg.seq}`}
                style={{
                  padding: '10px 12px',
                  borderRadius: '10px',
                  border: '1px solid var(--dsw-color-border-subtle)',
                  background: 'var(--dsw-color-bg-secondary)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '6px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px' }}>
                    <strong>@{sender?.handle ?? msg.senderActorId}</strong>
                    {sender && sender.kind !== 'human' && (
                      <Tag tone="info">
                        {owner ? `${props.t('ownerBadgePrefix')}${owner.handle}` : sender.kind}
                      </Tag>
                    )}
                    {msg.wakeSuppressed && <Tag tone="warning">{props.t('wakeSuppressedTag')}</Tag>}
                  </div>
                  <span style={{ fontSize: '11px', color: 'var(--dsw-color-text-secondary)' }}>#{msg.seq}</span>
                </div>

                <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '13px', lineHeight: 1.55 }}>
                  {msg.bodyMd}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  {attachedThread ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      data-testid={`open-thread-btn-${attachedThread.threadId}`}
                      onClick={() => props.onOpenThread(attachedThread.threadId)}
                    >
                      {props.t('viewThreadBtn')} ({replies})
                    </Button>
                  ) : (
                    props.online && (
                      <Button
                        size="sm"
                        variant="ghost"
                        data-testid={`reply-msg-btn-${msg.seq}`}
                        onClick={() => props.onStartReplyThread(msg.messageId)}
                      >
                        {props.t('replyInThreadBtn')}
                      </Button>
                    )
                  )}
                </div>
              </div>
            )
          })
        )}
      </div>

      {/* Live Agent Activity Strip */}
      {props.activities.length > 0 && (
        <div
          data-testid="agent-activity-strip"
          style={{
            padding: '6px 16px',
            borderTop: '1px solid var(--dsw-color-border-subtle)',
            display: 'flex',
            flexWrap: 'wrap',
            gap: '8px',
            fontSize: '12px',
          }}
        >
          {props.activities.map((act) => {
            const actor = actorMap.get(act.actorId)
            return (
              <Tag
                key={act.actorId}
                tone={act.phase === 'waiting_local_approval' ? 'warning' : act.phase === 'budget_paused' ? 'danger' : 'info'}
              >
                @{actor?.handle ?? act.actorId} · {activityText(act, props.t)}
              </Tag>
            )
          })}
        </div>
      )}

      {/* Composer + @handle quick mention pills */}
      <div
        style={{
          padding: '12px 16px',
          borderTop: '1px solid var(--dsw-color-border-subtle)',
          background: 'var(--dsw-color-bg-primary)',
          display: 'flex',
          flexDirection: 'column',
          gap: '8px',
        }}
      >
        {agentHandles.length > 0 && props.online && (
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
            <span style={{ fontSize: '11px', color: 'var(--dsw-color-text-secondary)' }}>
              {props.t('quickWakeLabel')}
            </span>
            {agentHandles.map(ag => (
              <Pill key={ag.actorId} onClick={() => insertMention(ag.handle)}>
                @{ag.handle}
              </Pill>
            ))}
          </div>
        )}
        <div style={{ display: 'flex', gap: '8px', alignItems: 'flex-end' }}>
          <textarea
            data-testid="channel-composer-input"
            value={draft}
            disabled={!props.online || sending}
            placeholder={`#${props.channelName} — ${props.t('composerPlaceholder')}`}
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
              padding: '8px 10px',
              borderRadius: '8px',
              border: '1px solid var(--dsw-color-border-subtle)',
              background: 'var(--dsw-color-bg-secondary)',
              color: 'var(--dsw-color-text-primary)',
              fontFamily: 'inherit',
              fontSize: '13px',
            }}
          />
          <Button
            variant="primary"
            data-testid="channel-send-btn"
            disabled={!props.online || !draft.trim() || sending}
            onClick={() => void submit()}
          >
            {props.t('sendBtn')}
          </Button>
        </div>
      </div>
    </div>
  )
}
