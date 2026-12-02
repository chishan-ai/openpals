import { useState } from 'react'
import { Button, StateDot, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ActorView,
  AgentActivityState,
  MessageView,
  TaskId,
  TaskView,
  ThreadStatus,
  ThreadView,
} from '@dsh-multiplayer/protocol'
import type { MultiplayerLocaleKey } from '../i18n.js'
import { MessageContent } from './MessageContent.js'

export function ThreadPane(props: {
  readonly thread?: ThreadView
  readonly draftRootMessage?: MessageView
  readonly messages: readonly MessageView[]
  readonly tasks: readonly TaskView[]
  readonly activities: readonly AgentActivityState[]
  readonly actors: readonly ActorView[]
  readonly online: boolean
  readonly onReply: (bodyMd: string) => Promise<void>
  readonly onToggleStatus?: (next: ThreadStatus) => Promise<void>
  readonly onSelectTask?: (taskId: TaskId) => void
  readonly onClose: () => void
  readonly t: (k: MultiplayerLocaleKey) => string
}) {
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)

  const actorMap = new Map(props.actors.map(a => [a.actorId, a]))
  const rootMsg = props.thread?.rootMessageId
    ? props.messages.find(m => m.messageId === props.thread!.rootMessageId)
    : props.draftRootMessage

  const replyMsgs = props.thread
    ? props.messages.filter(
        m => m.threadId === props.thread!.threadId && m.messageId !== props.thread!.rootMessageId,
      )
    : []

  // Detect task linked via `sourceThreadId` or `task-N` referenced in thread messages
  const referencedTaskIds = new Set<string>()
  for (const m of [rootMsg, ...replyMsgs]) {
    if (!m) continue
    for (const match of m.bodyMd.matchAll(/\b(task-\d+)\b/g)) {
      if (match[1]) referencedTaskIds.add(match[1])
    }
  }
  const linkedTask = props.tasks.find(
    tk =>
      (props.thread && tk.sourceThreadId === props.thread.threadId)
      || referencedTaskIds.has(tk.taskId),
  )

  // Detect any thread-involved agent currently in `budget_paused`
  const threadActorIds = new Set<string>()
  for (const m of [rootMsg, ...replyMsgs]) {
    if (!m) continue
    threadActorIds.add(m.senderActorId)
    for (const handle of m.mentions) {
      const target = props.actors.find(a => a.handle === handle)
      if (target) threadActorIds.add(target.actorId)
    }
  }
  const budgetPausedActivities = props.activities.filter(
    act => act.phase === 'budget_paused' && (act.threadId === props.thread?.threadId || threadActorIds.has(act.actorId)),
  )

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

  const rawTopic = props.thread?.title?.trim() || rootMsg?.bodyMd.split('\n')[0]?.slice(0, 18) || ''
  const headerTitle = rawTopic ? `${props.t('threadTitle')} · ${rawTopic}` : props.t('threadTitle')
  const rootSender = rootMsg ? actorMap.get(rootMsg.senderActorId) : undefined

  return (
    <section
      data-testid="thread-pane"
      className="mp-hairline-l"
      style={{
        width: '340px',
        flexShrink: 0,
        background: 'var(--dsw-alias-bg-layer-1)',
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
      }}
    >
      {/* 52px Header */}
      <div
        className="mp-hairline-b"
        style={{
          height: '52px',
          padding: '0 14px',
          display: 'flex',
          alignItems: 'center',
          gap: '6px',
          flexShrink: 0,
        }}
      >
        <span
          style={{
            fontSize: '13px',
            fontWeight: 500,
            lineHeight: '20px',
            color: 'var(--dsw-alias-label-primary)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            flex: 1,
            minWidth: 0,
          }}
        >
          {headerTitle}
        </span>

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

        <button
          type="button"
          className="mp-icon-close-btn"
          data-testid="thread-close-btn"
          aria-label={props.t('closeThreadBtn')}
          onClick={props.onClose}
        >
          ×
        </button>
      </div>

      {/* Thread Stream */}
      <div
        className="mp-scroll"
        style={{
          flex: 1,
          padding: '12px 14px',
          display: 'flex',
          flexDirection: 'column',
          gap: '12px',
        }}
      >
        {/* Root Message Summary Card */}
        {rootMsg && (
          <div
            style={{
              padding: '10px',
              borderRadius: 'var(--dsw-radius-md, 12px)',
              border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
              background: 'var(--dsw-alias-card-fill)',
              display: 'flex',
              flexDirection: 'column',
              gap: '4px',
            }}
          >
            <div
              className="mp-mono"
              style={{
                fontSize: '11px',
                lineHeight: '16px',
                color: 'var(--dsw-alias-label-tertiary)',
              }}
            >
              {props.t('threadRootPrefix')} · @{rootSender?.handle ?? rootMsg.senderActorId}
              {linkedTask ? ` · ${linkedTask.taskId}` : ''}
            </div>
            <div style={{ color: 'var(--dsw-alias-label-secondary)' }}>
              <MessageContent bodyMd={rootMsg.bodyMd} blocks={rootMsg.blocks} onSelectTask={props.onSelectTask} />
            </div>
          </div>
        )}

        {/* Structured Handoff / Review Card when a linked task carries summary or reviewer */}
        {linkedTask && (linkedTask.resultSummary || linkedTask.reviewerActorId) && (
          <div
            data-testid={`thread-handoff-card-${linkedTask.taskId}`}
            style={{
              padding: '12px',
              borderRadius: 'var(--dsw-radius-lg, 16px)',
              border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-state-business-primary)',
              background: 'var(--dsw-alias-state-business-tertiary)',
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
              <span
                className="mp-mono"
                style={{
                  fontSize: '11px',
                  fontWeight: 500,
                  color: 'var(--dsw-alias-state-business-primary)',
                }}
              >
                {props.t('threadHandoffBadge')}
              </span>
              <span
                className="mp-mono"
                style={{
                  fontSize: '11px',
                  fontWeight: 500,
                  color: 'var(--dsw-alias-label-primary)',
                }}
              >
                {linkedTask.ownerActorId ? `@${actorMap.get(linkedTask.ownerActorId)?.handle ?? linkedTask.ownerActorId}` : linkedTask.taskId}
                {linkedTask.reviewerActorId ? ` → @${actorMap.get(linkedTask.reviewerActorId)?.handle ?? linkedTask.reviewerActorId}` : ''}
              </span>
            </div>
            <div style={{ fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-primary)' }}>
              {linkedTask.resultSummary || linkedTask.subject}
            </div>
          </div>
        )}

        {/* Thread Replies */}
        {replyMsgs.map((m) => {
          const sender = actorMap.get(m.senderActorId)
          const owner = sender?.ownerHumanActorId ? actorMap.get(sender.ownerHumanActorId) : undefined
          return (
            <div
              key={m.messageId}
              style={{
                padding: '10px',
                borderRadius: 'var(--dsw-radius-md, 12px)',
                border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                background: 'var(--dsw-alias-card-fill)',
                display: 'flex',
                flexDirection: 'column',
                gap: '4px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <span
                  className="mp-mono"
                  style={{ fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' }}
                >
                  @{sender?.handle ?? m.senderActorId}
                </span>
                {sender && sender.kind !== 'human' && (
                  <Tag tone="info">
                    {owner ? `${props.t('ownerBadgePrefix')}${owner.handle}` : 'Agent'}
                  </Tag>
                )}
              </div>
              <div style={{ color: 'var(--dsw-alias-label-secondary)' }}>
                <MessageContent bodyMd={m.bodyMd} blocks={m.blocks} onSelectTask={props.onSelectTask} />
              </div>
            </div>
          )
        })}

        {/* Budget Paused Card */}
        {budgetPausedActivities.map((act) => {
          const ag = actorMap.get(act.actorId)
          return (
            <div
              key={act.actorId}
              style={{
                padding: '12px',
                borderRadius: 'var(--dsw-radius-md, 12px)',
                border: '1px solid var(--dsw-alias-state-error-primary)',
                background: 'var(--mp-error-surface)',
                display: 'flex',
                flexDirection: 'column',
                gap: '6px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <StateDot state="error" size={8} />
                <span
                  className="mp-mono"
                  style={{ fontSize: '11px', fontWeight: 500, color: 'var(--dsw-alias-state-error-primary)' }}
                >
                  @{ag?.handle ?? act.actorId} · budget_paused
                </span>
              </div>
              <div style={{ fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-primary)' }}>
                {act.detail || props.t('threadBudgetPausedDesc')}
              </div>
            </div>
          )
        })}
      </div>

      {/* Bottom R20 Floating Reply Composer */}
      <div style={{ padding: '6px 14px 14px' }}>
        <div className="mp-thread-composer-card">
          <input
            type="text"
            data-testid="thread-composer-input"
            value={draft}
            disabled={!props.online || sending}
            placeholder={props.t('threadComposerPlaceholder')}
            onChange={e => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void submit()
              }
            }}
            style={{
              flex: 1,
              minWidth: 0,
              border: 'none',
              outline: 'none',
              background: 'transparent',
              color: 'var(--dsw-alias-label-primary)',
              fontFamily: 'var(--dsw-font-family)',
              fontSize: '12px',
              lineHeight: '18px',
            }}
          />
          <button
            type="button"
            className="mp-circle-btn mp-circle-btn-send-sm"
            data-testid="thread-send-btn"
            aria-label={props.t('sendBtn')}
            disabled={!props.online || !draft.trim() || sending}
            onClick={() => void submit()}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M8 12.5V3.5M8 3.5L4.25 7.25M8 3.5L11.75 7.25"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        </div>
      </div>
    </section>
  )
}
