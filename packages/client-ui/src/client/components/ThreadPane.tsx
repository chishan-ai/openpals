import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, MenuSurface, StateDot, Tag, useDismissOnOutsidePointer } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ActorView,
  AgentActivityState,
  MessageView,
  TaskId,
  TaskView,
  ThreadStatus,
  ThreadView,
} from 'openpals-protocol'
import type { OpenPalsLocaleKey } from '../i18n.js'
import { useImeCompositionGuard } from '../ime-utils.js'
import { activityToDotState, actorAvatarLabel } from '../styles.js'
import { analyzeThreadWakeState } from '../thread-utils.js'
import { MessageContent } from './MessageContent.js'

const MENTION_TRIGGER_RE = /(?:^|\s)@([a-zA-Z0-9\u3400-\u9fff\uf900-\ufaff_-]{0,31})$/

function formatThreadActivityLabel(
  act: AgentActivityState,
  actor: ActorView | undefined,
  t: (k: OpenPalsLocaleKey) => string,
): { readonly primary: string; readonly detail?: string } {
  const handle = `@${actor?.handle ?? act.actorId}`
  switch (act.phase) {
    case 'waiting_local_approval':
      return { primary: `${handle} · ${t('activityWaitingApproval')}`, ...(act.detail ? { detail: act.detail } : {}) }
    case 'running_tool':
      return { primary: `${handle} · ${t('activityRunningTool')}`, ...(act.detail ? { detail: act.detail } : {}) }
    case 'thinking':
      return { primary: `${handle} · ${t('activityThinking')}` }
    case 'budget_paused':
      return { primary: `${handle} · ${t('activityBudgetPaused')}` }
    case 'idle':
      return { primary: '' }
  }
}

export function ThreadPane(props: {
  readonly thread?: ThreadView
  readonly draftRootMessage?: MessageView
  readonly messages: readonly MessageView[]
  readonly tasks: readonly TaskView[]
  readonly activities: readonly AgentActivityState[]
  readonly actors: readonly ActorView[]
  readonly online: boolean
  readonly onReply: (bodyMd: string, opts?: { readonly suppressImplicitWake?: boolean }) => Promise<void>
  readonly onToggleStatus?: (next: ThreadStatus) => Promise<void>
  readonly onSelectTask?: (taskId: TaskId) => void
  readonly backToInspectorLabel?: string
  readonly onBackToInspector?: () => void
  readonly onClose: () => void
  readonly t: (k: OpenPalsLocaleKey) => string
}) {
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [mutedAutoWake, setMutedAutoWake] = useState(false)
  const [mentionMenuOpen, setMentionMenuOpen] = useState(false)
  const [mentionFilter, setMentionFilter] = useState('')
  const [mentionIdx, setMentionIdx] = useState(0)

  const composerWrapRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const composerIme = useImeCompositionGuard()
  useDismissOnOutsidePointer(composerWrapRef, mentionMenuOpen, setMentionMenuOpen)

  const threadKey = props.thread?.threadId ?? props.draftRootMessage?.messageId ?? ''
  useEffect(() => {
    setMutedAutoWake(false)
    setMentionMenuOpen(false)
  }, [threadKey])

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

  // Detect all actors involved in this thread for live activity & budget_paused filtering
  const threadActorIds = new Set<string>()
  for (const m of [rootMsg, ...replyMsgs]) {
    if (!m) continue
    threadActorIds.add(m.senderActorId)
    for (const handle of m.mentions) {
      const target = props.actors.find(a => a.handle === handle)
      if (target) threadActorIds.add(target.actorId)
    }
  }

  const liveActivities = props.activities.filter(
    act =>
      (act.phase === 'thinking' || act.phase === 'running_tool' || act.phase === 'waiting_local_approval')
      && (act.threadId === props.thread?.threadId || threadActorIds.has(act.actorId)),
  )

  const budgetPausedActivities = props.activities.filter(
    act => act.phase === 'budget_paused' && (act.threadId === props.thread?.threadId || threadActorIds.has(act.actorId)),
  )

  const wakeHint = useMemo(
    () =>
      analyzeThreadWakeState({
        ...(rootMsg ? { rootMsg } : {}),
        replyMsgs,
        actors: props.actors,
        draft,
      }),
    [rootMsg, replyMsgs, props.actors, draft],
  )

  const mentionCandidates = useMemo(() => {
    const enabled = props.actors.filter(a => a.enabled)
    const sorted = [...enabled].sort((a, b) => {
      if (a.kind !== 'human' && b.kind === 'human') return -1
      if (a.kind === 'human' && b.kind !== 'human') return 1
      return a.handle.localeCompare(b.handle)
    })
    const q = mentionFilter.trim().toLowerCase()
    return q
      ? sorted.filter(a => a.handle.toLowerCase().includes(q) || a.displayName.toLowerCase().includes(q))
      : sorted
  }, [props.actors, mentionFilter])

  const handleDraftChange = (val: string, caret: number) => {
    setDraft(val)
    const prefix = val.slice(0, caret)
    const match = MENTION_TRIGGER_RE.exec(prefix)
    if (match) {
      setMentionFilter(match[1] ?? '')
      setMentionMenuOpen(true)
      setMentionIdx(0)
    } else {
      setMentionMenuOpen(false)
    }
  }

  const insertMention = (handle: string) => {
    const el = inputRef.current
    const pos = el?.selectionStart ?? draft.length
    const prefix = draft.slice(0, pos)
    const suffix = draft.slice(pos)
    const match = MENTION_TRIGGER_RE.exec(prefix)
    let nextDraft: string
    if (match) {
      const replaceStart = pos - (match[1]?.length ?? 0) - 1
      nextDraft = `${draft.slice(0, replaceStart)}@${handle} ${suffix}`
    } else {
      nextDraft = `${draft}${draft.endsWith(' ') || draft === '' ? '' : ' '}@${handle} `
    }
    setDraft(nextDraft)
    setMentionMenuOpen(false)
    setMentionFilter('')
    queueMicrotask(() => el?.focus())
  }

  const submit = async () => {
    const text = draft.trim()
    if (!text || sending || !props.online) return
    setSending(true)
    try {
      const suppressImplicitWake = wakeHint.mode === 'single_auto_wake' && mutedAutoWake
      await props.onReply(text, suppressImplicitWake ? { suppressImplicitWake: true } : undefined)
      setDraft('')
      setMutedAutoWake(false)
      setMentionMenuOpen(false)
    } finally {
      setSending(false)
    }
  }

  const rawTopic = props.thread?.title?.trim() || rootMsg?.bodyMd.split('\n')[0]?.slice(0, 18) || ''
  const headerTitle = rawTopic ? `${props.t('threadTitle')} · ${rawTopic}` : props.t('threadTitle')
  const rootSender = rootMsg ? actorMap.get(rootMsg.senderActorId) : undefined

  const composerPlaceholder =
    wakeHint.mode === 'single_auto_wake' && !mutedAutoWake
      ? `${props.t('threadAutoWakePlaceholderPrefix')} @${wakeHint.targetAgent.handle}…`
      : props.t('threadComposerPlaceholder')

  return (
    <section
      data-testid="thread-pane"
      style={{
        flex: 1,
        minWidth: 0,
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
          padding: '0 12px',
          display: 'flex',
          alignItems: 'center',
          gap: '8px',
          flexShrink: 0,
        }}
      >
        {props.onBackToInspector && props.backToInspectorLabel && (
          <button
            type="button"
            className="mp-back-inspector-btn"
            data-testid="thread-back-to-inspector-btn"
            onClick={props.onBackToInspector}
          >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M9.8 3.5L5.2 8L9.8 12.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span>{props.backToInspectorLabel}</span>
          </button>
        )}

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
          gap: '10px',
        }}
      >
        {/* Root Message Summary Card */}
        {rootMsg && (
          <div
            style={{
              padding: '9px 10px',
              borderRadius: 'var(--dsw-radius-md, 12px)',
              border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
              background: 'var(--dsw-alias-bg-module-platform)',
              display: 'flex',
              flexDirection: 'column',
              gap: '4px',
            }}
          >
            <div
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
                padding: '9px 10px',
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

        {/* In-Thread Live Activity Strip (Figma Screen 5 / Phase 2) */}
        {liveActivities.map((act) => {
          const ag = actorMap.get(act.actorId)
          const label = formatThreadActivityLabel(act, ag, props.t)
          if (!label.primary) return null
          const isWarn = act.phase === 'waiting_local_approval'
          return (
            <div
              key={`act-${act.actorId}`}
              data-testid={`thread-activity-${act.actorId}`}
              style={{
                padding: '7px 10px',
                borderRadius: 'var(--dsw-radius-md, 12px)',
                border: `0.5px solid ${isWarn ? 'var(--dsw-alias-state-warning-primary)' : 'var(--dsw-alias-state-business-primary)'}`,
                background: isWarn
                  ? 'var(--dsw-alias-state-warning-tertiary)'
                  : 'var(--dsw-alias-state-business-tertiary)',
                display: 'flex',
                alignItems: 'center',
                gap: '7px',
              }}
            >
              <StateDot state={activityToDotState(act.phase)} size={7} />
              <span
                style={{
                  fontSize: '11px',
                  fontWeight: 500,
                  color: isWarn
                    ? 'var(--dsw-alias-state-warning-primary)'
                    : 'var(--dsw-alias-state-business-primary)',
                  flexShrink: 0,
                }}
              >
                {label.primary}
              </span>
              {label.detail && (
                <span
                  className="mp-mono"
                  style={{
                    fontSize: '11px',
                    color: 'var(--dsw-alias-label-secondary)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    minWidth: 0,
                    flex: 1,
                  }}
                >
                  {label.detail}
                </span>
              )}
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

      {/* Bottom Composer Area: Narrow @ Mention Popover + Wake Hint / Quick Mentions + R20 Input */}
      <div ref={composerWrapRef} style={{ position: 'relative', padding: '6px 14px 14px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
        {/* Narrow @ Mention Autocomplete Popover (Figma Screen 5 Pane C) */}
        {mentionMenuOpen && mentionCandidates.length > 0 && (
          <div
            data-testid="thread-mention-menu"
            style={{
              position: 'absolute',
              left: '14px',
              right: '14px',
              bottom: '100%',
              marginBottom: '6px',
              zIndex: 30,
            }}
          >
            <MenuSurface style={{ padding: '6px 4px 4px', maxHeight: '210px', overflowY: 'auto' }}>
              <div
                style={{
                  padding: '2px 8px 4px',
                  fontSize: '10px',
                  lineHeight: '14px',
                  color: 'var(--dsw-alias-label-caption)',
                }}
              >
                {props.t('threadMentionHeader')}
              </div>
              {mentionCandidates.map((actor, idx) => {
                const isAgent = actor.kind !== 'human'
                const isSelected = idx === mentionIdx
                return (
                  <button
                    key={actor.actorId}
                    type="button"
                    data-testid={`thread-mention-option-${actor.handle}`}
                    onMouseEnter={() => setMentionIdx(idx)}
                    onMouseDown={(e) => {
                      e.preventDefault()
                      insertMention(actor.handle)
                    }}
                    style={{
                      width: '100%',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      padding: '6px 8px',
                      border: 'none',
                      borderRadius: 'var(--dsw-radius-md, 12px)',
                      background: isSelected ? 'var(--dsw-alias-bg-hover)' : 'transparent',
                      cursor: 'pointer',
                      textAlign: 'left',
                      fontFamily: 'var(--dsw-font-family)',
                    }}
                  >
                    <span
                      style={{
                        width: '22px',
                        height: '22px',
                        borderRadius: '999px',
                        flexShrink: 0,
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        fontSize: '10px',
                        fontWeight: 500,
                        background: isAgent
                          ? 'var(--dsw-alias-state-business-tertiary)'
                          : 'var(--dsw-alias-button-primary-fill)',
                        color: isAgent
                          ? 'var(--dsw-alias-state-business-primary)'
                          : 'var(--dsw-alias-label-primary-foreground)',
                        border: isAgent ? '0.5px solid var(--dsw-alias-state-business-primary)' : 'none',
                      }}
                    >
                      {actorAvatarLabel(actor.handle, actor.kind)}
                    </span>
                    <span style={{ fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)', flexShrink: 0 }}>
                      @{actor.handle}
                    </span>
                    <span
                      style={{
                        fontSize: '11px',
                        color: 'var(--dsw-alias-label-tertiary)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        flex: 1,
                        minWidth: 0,
                      }}
                    >
                      {isAgent ? (actor.roleSummary || 'Agent') : props.t('roleMember')}
                    </span>
                  </button>
                )
              })}
            </MenuSurface>
          </div>
        )}

        {/* Single-Agent Auto-Wake Hint Chip (Active / Muted) */}
        {props.online && wakeHint.mode === 'single_auto_wake' && (
          <div
            data-testid="thread-autowake-chip"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              padding: '5px 8px 5px 10px',
              borderRadius: 'var(--dsw-radius-sm, 8px)',
              background: mutedAutoWake
                ? 'var(--dsw-alias-bg-module-platform)'
                : 'var(--dsw-alias-state-business-tertiary)',
              fontSize: '11px',
              lineHeight: '16px',
            }}
          >
            {!mutedAutoWake && (
              <span
                style={{
                  width: '6px',
                  height: '6px',
                  borderRadius: '999px',
                  flexShrink: 0,
                  background: 'var(--dsw-alias-state-business-primary)',
                }}
              />
            )}
            <span
              style={{
                flex: 1,
                minWidth: 0,
                fontWeight: mutedAutoWake ? 400 : 500,
                color: mutedAutoWake
                  ? 'var(--dsw-alias-label-tertiary)'
                  : 'var(--dsw-alias-state-business-primary)',
              }}
            >
              {mutedAutoWake
                ? `${props.t('threadAutoWakeMuted')} @${wakeHint.targetAgent.handle}`
                : `${props.t('threadAutoWakeHint')} @${wakeHint.targetAgent.handle}`}
            </span>
            <button
              type="button"
              data-testid="thread-autowake-toggle"
              onClick={() => setMutedAutoWake(prev => !prev)}
              style={{
                border: 'none',
                background: 'transparent',
                padding: '0 2px',
                cursor: 'pointer',
                fontFamily: 'var(--dsw-font-family)',
                fontSize: '11px',
                fontWeight: mutedAutoWake ? 500 : 400,
                color: mutedAutoWake
                  ? 'var(--dsw-alias-state-business-primary)'
                  : 'var(--dsw-alias-label-tertiary)',
              }}
            >
              {mutedAutoWake ? props.t('threadAutoWakeRestore') : `× ${props.t('threadAutoWakeMuteBtn')}`}
            </button>
          </div>
        )}

        {/* Multi-Agent Quick Mention Bar */}
        {props.online && wakeHint.mode === 'multi_agent' && (
          <div
            data-testid="thread-quick-mentions"
            style={{
              display: 'flex',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '6px',
              fontSize: '11px',
              lineHeight: '16px',
            }}
          >
            <span style={{ color: 'var(--dsw-alias-label-tertiary)' }}>
              {props.t('threadQuickMentionPrefix')}
            </span>
            {wakeHint.participantAgents.map(ag => (
              <button
                key={ag.actorId}
                type="button"
                data-testid={`thread-quick-mention-${ag.handle}`}
                onClick={() => insertMention(ag.handle)}
                style={{
                  padding: '2px 8px',
                  borderRadius: '999px',
                  border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                  background: 'var(--dsw-alias-bg-module-platform)',
                  color: 'var(--dsw-alias-label-primary)',
                  cursor: 'pointer',
                  fontFamily: 'var(--dsw-font-family)',
                  fontSize: '11px',
                  lineHeight: '16px',
                }}
              >
                @{ag.handle}
              </button>
            ))}
          </div>
        )}

        {/* Bottom R20 Floating Reply Composer */}
        <div className="mp-thread-composer-card">
          <input
            ref={inputRef}
            type="text"
            data-testid="thread-composer-input"
            value={draft}
            disabled={!props.online || sending}
            placeholder={composerPlaceholder}
            onChange={e => handleDraftChange(e.target.value, e.target.selectionStart ?? e.target.value.length)}
            {...composerIme.compositionProps}
            onKeyDown={(e) => {
              if (composerIme.isImeEvent(e)) return
              if (mentionMenuOpen && mentionCandidates.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  setMentionIdx(i => (i + 1) % mentionCandidates.length)
                  return
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  setMentionIdx(i => (i - 1 + mentionCandidates.length) % mentionCandidates.length)
                  return
                }
                if (e.key === 'Enter' || e.key === 'Tab') {
                  e.preventDefault()
                  const picked = mentionCandidates[mentionIdx]
                  if (picked) insertMention(picked.handle)
                  return
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  setMentionMenuOpen(false)
                  return
                }
              }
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
