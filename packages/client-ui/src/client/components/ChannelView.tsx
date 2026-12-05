import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  IconPlusOutlineRegular,
  MenuSurface,
  StateDot,
  Tag,
  UserMessageBubble,
  useDismissOnOutsidePointer,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ActorId,
  ActorView,
  AgentActivityState,
  ChannelId,
  MessageBlock,
  MessageId,
  MessageView,
  NodeId,
  TaskId,
  TaskView,
  ThreadId,
  ThreadView,
} from 'openpals-protocol'
import type { OpenPalsLocaleKey } from '../i18n.js'
import { useImeCompositionGuard } from '../ime-utils.js'
import {
  activityToDotState,
  actorAvatarLabel,
  formatHHMM,
  formatRelativeShort,
} from '../styles.js'
import { MessageContent } from './MessageContent.js'
import { stripMarkdownForPreview } from '../thread-utils.js'

function activityBannerDescription(
  act: AgentActivityState,
  actor: ActorView | undefined,
  owner: ActorView | undefined,
  t: (k: OpenPalsLocaleKey) => string,
): string {
  const handle = `@${actor?.handle ?? act.actorId}`
  const ownerPart = owner ? ` (@${owner.handle})` : ''
  switch (act.phase) {
    case 'waiting_local_approval':
      return `${handle}${ownerPart} · ${t('activityWaitingApproval')}${act.detail ? `: ${act.detail}` : ''}`
    case 'budget_paused':
      return `${handle}${ownerPart} · ${t('activityBudgetPaused')}`
    case 'running_tool':
      return `${handle}${ownerPart} · ${t('activityRunningTool')}${act.detail ? `: ${act.detail}` : ''}`
    case 'thinking':
      return `${handle}${ownerPart} · ${t('activityThinking')}`
    case 'idle':
      return ''
  }
}

export function ChannelView(props: {
  readonly channelId: ChannelId
  readonly channelName: string
  readonly captainNodeId?: NodeId
  readonly onlineNodeIds: readonly NodeId[]
  readonly activeThreadId: ThreadId | null
  readonly messages: readonly MessageView[]
  readonly threads: readonly ThreadView[]
  readonly tasks: readonly TaskView[]
  readonly actors: readonly ActorView[]
  readonly activities: readonly AgentActivityState[]
  readonly online: boolean
  readonly connecting?: boolean
  readonly onSendMessage: (bodyMd: string, blocks?: MessageBlock[]) => Promise<void>
  readonly onOpenThread: (threadId: ThreadId) => void
  readonly onStartReplyThread: (rootMessageId: MessageId) => void
  readonly onSelectTask?: (taskId: TaskId) => void
  readonly onQuickNewTask?: () => void
  readonly onOpenAgentDetail?: (actorId: ActorId) => void
  readonly draftPrefill?: string | null
  readonly onConsumeDraftPrefill?: () => void
  readonly t: (k: OpenPalsLocaleKey) => string
}) {
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [linkedTaskId, setLinkedTaskId] = useState<TaskId | null>(null)
  const [mentionMenuOpen, setMentionMenuOpen] = useState(false)
  const [mentionFilter, setMentionFilter] = useState('')
  const [mentionIdx, setMentionIdx] = useState(0)
  const [plusMenuOpen, setPlusMenuOpen] = useState(false)
  const [taskMenuOpen, setTaskMenuOpen] = useState(false)

  const composerWrapRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  useEffect(() => {
    if (props.draftPrefill) {
      setDraft(prev => (prev.trim() ? `${prev.trimEnd()} ${props.draftPrefill}` : props.draftPrefill!))
      props.onConsumeDraftPrefill?.()
      textareaRef.current?.focus()
    }
  }, [props.draftPrefill, props.onConsumeDraftPrefill])
  const composerIme = useImeCompositionGuard()
  useDismissOnOutsidePointer(composerWrapRef, mentionMenuOpen, setMentionMenuOpen)
  useDismissOnOutsidePointer(composerWrapRef, plusMenuOpen, setPlusMenuOpen)
  useDismissOnOutsidePointer(composerWrapRef, taskMenuOpen, setTaskMenuOpen)

  const isEn = props.t('localeCode') === 'en'
  const nowMs = Date.now()
  const onlineSet = new Set(props.onlineNodeIds)
  const actorMap = new Map(props.actors.map(a => [a.actorId, a]))
  const actMap = new Map(props.activities.map(a => [a.actorId, a]))
  const threadsByRootMsg = new Map(props.threads.map(th => [th.rootMessageId, th]))
  const threadsById = new Map(props.threads.map(th => [th.threadId, th]))

  const channelMessages = props.messages.filter((m) => {
    if (!m.threadId) return true
    const th = threadsById.get(m.threadId)
    return th?.rootMessageId === m.messageId
  })

  const replyCounts = new Map<ThreadId, number>()
  const latestReplyByThread = new Map<ThreadId, MessageView>()
  const participantsByThread = new Map<ThreadId, ActorView[]>()
  for (const m of props.messages) {
    if (m.threadId) {
      const th = threadsById.get(m.threadId)
      if (th && th.rootMessageId !== m.messageId) {
        replyCounts.set(m.threadId, (replyCounts.get(m.threadId) ?? 0) + 1)
        const prev = latestReplyByThread.get(m.threadId)
        if (!prev || m.seq > prev.seq) {
          latestReplyByThread.set(m.threadId, m)
        }
        const sender = actorMap.get(m.senderActorId)
        if (sender) {
          let list = participantsByThread.get(m.threadId)
          if (!list) {
            list = []
            participantsByThread.set(m.threadId, list)
          }
          if (list.length < 3 && !list.some(a => a.actorId === sender.actorId)) {
            list.push(sender)
          }
        }
      }
    }
  }

  const enabledActors = useMemo(
    () => props.actors.filter(a => a.enabled),
    [props.actors],
  )

  const mentionCandidates = useMemo(() => {
    const q = mentionFilter.trim().toLowerCase()
    const sorted = [...enabledActors].sort((a, b) => {
      // Surface agents first, then humans
      if (a.kind !== 'human' && b.kind === 'human') return -1
      if (a.kind === 'human' && b.kind !== 'human') return 1
      return a.handle.localeCompare(b.handle)
    })
    return q ? sorted.filter(a => a.handle.toLowerCase().includes(q) || a.displayName.toLowerCase().includes(q)) : sorted
  }, [enabledActors, mentionFilter])

  const linkedTask = linkedTaskId ? props.tasks.find(tk => tk.taskId === linkedTaskId) : undefined
  const latestMsg = channelMessages[channelMessages.length - 1]
  const showCircuitBreakerBanner = Boolean(latestMsg?.wakeSuppressed)

  const updateDraftWithMentionCheck = (nextVal: string, cursorPos?: number) => {
    setDraft(nextVal)
    const pos = cursorPos ?? nextVal.length
    const prefix = nextVal.slice(0, pos)
    const match = /(?:^|\s)@([a-zA-Z0-9\u3400-\u9fff\uf900-\ufaff_-]{0,31})$/.exec(prefix)
    if (match) {
      setMentionFilter(match[1] ?? '')
      setMentionIdx(0)
      setMentionMenuOpen(true)
    } else {
      setMentionMenuOpen(false)
    }
  }

  const applyMentionSelection = (handle: string) => {
    const el = textareaRef.current
    const pos = el?.selectionStart ?? draft.length
    const prefix = draft.slice(0, pos)
    const suffix = draft.slice(pos)
    const match = /(?:^|\s)@([a-zA-Z0-9\u3400-\u9fff\uf900-\ufaff_-]{0,31})$/.exec(prefix)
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
    const body = draft.trim()
    if (!body || sending || !props.online) return
    setSending(true)
    try {
      const blocks: MessageBlock[] | undefined = linkedTask
        ? [{ type: 'task_ref', data: { taskId: linkedTask.taskId, subject: linkedTask.subject } }]
        : undefined
      await props.onSendMessage(body, blocks)
      setDraft('')
      setLinkedTaskId(null)
      setMentionMenuOpen(false)
    } finally {
      setSending(false)
    }
  }

  const activeTasks = props.tasks.filter(tk => tk.status !== 'deleted' && tk.status !== 'cancelled')

  return (
    <div
      data-testid="channel-view"
      style={{
        flex: 1,
        minWidth: 0,
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        background: 'var(--dsw-alias-bg-base)',
      }}
    >
      {!props.online && (
        <div
          data-testid={props.connecting ? 'connecting-room-banner' : 'offline-mirror-banner'}
          className="mp-hairline-b"
          style={{
            padding: '8px 18px',
            fontSize: '12px',
            background: 'var(--dsw-alias-bg-module-platform)',
            color: 'var(--dsw-alias-label-secondary)',
          }}
        >
          {props.t(props.connecting ? 'connectingBanner' : 'offlineReadonlyBanner')}
        </div>
      )}

      {/* Message Stream + In-stream Activity & Circuit-Breaker Banners */}
      <div
        data-testid="channel-message-list"
        className="mp-scroll"
        style={{
          flex: 1,
          padding: '16px 20px',
          display: 'flex',
          flexDirection: 'column',
          gap: '14px',
        }}
      >
        {channelMessages.length === 0 ? (
          <div style={{ color: 'var(--dsw-alias-label-tertiary)', fontSize: '13px', padding: '24px 0' }}>
            {props.t('noMessagesYet')}
          </div>
        ) : (
          channelMessages.map((msg) => {
            const sender = actorMap.get(msg.senderActorId)
            const isHuman = sender?.kind === 'human'
            const isCaptainSender = isHuman && props.captainNodeId && sender?.nodeId === props.captainNodeId
            const owner = sender?.ownerHumanActorId ? actorMap.get(sender.ownerHumanActorId) : undefined
            const attachedThread = msg.threadId ? threadsById.get(msg.threadId) : threadsByRootMsg.get(msg.messageId)
            const replies = attachedThread ? (replyCounts.get(attachedThread.threadId) ?? 0) : 0
            const isThreadOpen = Boolean(attachedThread && attachedThread.threadId === props.activeThreadId)
            const avatarText = actorAvatarLabel(sender?.handle ?? msg.senderActorId, sender?.kind ?? 'human')

            return (
              <div
                key={msg.messageId}
                data-testid={`msg-item-${msg.seq}`}
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '10px',
                  width: '100%',
                }}
              >
                {/* Avatar */}
                <div
                  className="mp-mono"
                  onClick={sender && !isHuman ? () => props.onOpenAgentDetail?.(sender.actorId) : undefined}
                  style={{
                    width: '28px',
                    height: '28px',
                    borderRadius: '999px',
                    flexShrink: 0,
                    cursor: sender && !isHuman && props.onOpenAgentDetail ? 'pointer' : 'default',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontSize: isHuman ? '12px' : '11px',
                    fontWeight: 500,
                    background: isHuman
                      ? 'var(--dsw-alias-button-primary-fill)'
                      : 'var(--dsw-alias-state-business-tertiary)',
                    color: isHuman
                      ? 'var(--dsw-alias-label-primary-foreground)'
                      : 'var(--dsw-alias-state-business-primary)',
                    border: isHuman
                      ? 'none'
                      : 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-state-business-primary)',
                  }}
                >
                  {avatarText}
                </div>

                {/* Body Column */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '5px', minWidth: 0, flex: 1, alignItems: 'flex-start' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <span
                      className="mp-mono"
                      onClick={sender && !isHuman ? () => props.onOpenAgentDetail?.(sender.actorId) : undefined}
                      style={{
                        fontSize: '12px',
                        fontWeight: 500,
                        lineHeight: '18px',
                        cursor: sender && !isHuman && props.onOpenAgentDetail ? 'pointer' : 'default',
                        color: sender && !isHuman && props.onOpenAgentDetail
                          ? 'var(--dsw-alias-state-business-primary)'
                          : 'var(--dsw-alias-label-primary)',
                      }}
                    >
                      @{sender?.handle ?? msg.senderActorId}
                    </span>

                    {isCaptainSender && <Tag tone="neutral">{props.t('roleCaptain')}</Tag>}

                    {sender && !isHuman && (
                      <Tag tone="info">
                        {owner ? `${props.t('ownerBadgePrefix')}${owner.handle}` : 'Agent'}
                      </Tag>
                    )}

                    {msg.wakeSuppressed && <Tag tone="warning">{props.t('wakeSuppressedTag')}</Tag>}

                    <span
                      className="mp-mono"
                      style={{
                        fontSize: '11px',
                        lineHeight: '16px',
                        color: 'var(--dsw-alias-label-caption)',
                      }}
                    >
                      {formatHHMM(msg.createdAt) || `#${msg.seq}`}
                    </span>
                  </div>

                  {isHuman ? (
                    <UserMessageBubble
                      style={{
                        borderRadius: 'var(--dsw-radius-xl, 20px)',
                        padding: '10px 14px',
                        maxWidth: '640px',
                      }}
                    >
                      <MessageContent
                        bodyMd={msg.bodyMd}
                        blocks={msg.blocks}
                        onSelectTask={props.onSelectTask}
                      />
                    </UserMessageBubble>
                  ) : (
                    <div
                      style={{
                        padding: '12px',
                        borderRadius: 'var(--dsw-radius-lg, 16px)',
                        border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                        background: 'var(--dsw-alias-card-fill)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '8px',
                        maxWidth: '640px',
                        width: '100%',
                      }}
                    >
                      <MessageContent
                        bodyMd={msg.bodyMd}
                        blocks={msg.blocks}
                        onSelectTask={props.onSelectTask}
                      />
                    </div>
                  )}

                  {/* Unified Thread Preview Strip (Figma Screen 5 / Phase 2) or Start-Thread trigger */}
                  {attachedThread ? (() => {
                    const latestReply = latestReplyByThread.get(attachedThread.threadId)
                    const latestSender = latestReply ? actorMap.get(latestReply.senderActorId) : undefined
                    const previewBody = latestReply ? stripMarkdownForPreview(latestReply.bodyMd) : ''
                    const participants = participantsByThread.get(attachedThread.threadId) ?? []
                    return (
                      <button
                        type="button"
                        data-testid={`open-thread-btn-${attachedThread.threadId}`}
                        onClick={() => props.onOpenThread(attachedThread.threadId)}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                          maxWidth: '640px',
                          width: '100%',
                          padding: '7px 12px 7px 10px',
                          borderRadius: 'var(--dsw-radius-md, 12px)',
                          border: isThreadOpen
                            ? '1px solid var(--dsw-alias-state-business-primary)'
                            : 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                          background: isThreadOpen
                            ? 'var(--dsw-alias-state-business-tertiary)'
                            : 'var(--dsw-alias-card-fill)',
                          cursor: 'pointer',
                          textAlign: 'left',
                          fontFamily: 'var(--dsw-font-family)',
                          fontSize: '12px',
                          lineHeight: '18px',
                          color: 'var(--dsw-alias-label-secondary)',
                        }}
                      >
                        {participants.length > 0 && (
                          <span style={{ display: 'inline-flex', alignItems: 'center', flexShrink: 0 }}>
                            {participants.map((p, idx) => {
                              const pHuman = p.kind === 'human'
                              return (
                                <span
                                  key={p.actorId}
                                  className={pHuman ? 'mp-mono' : undefined}
                                  style={{
                                    width: '20px',
                                    height: '20px',
                                    borderRadius: '999px',
                                    marginLeft: idx === 0 ? 0 : '-4px',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    fontSize: '9px',
                                    fontWeight: 500,
                                    background: pHuman
                                      ? 'var(--dsw-alias-button-primary-fill)'
                                      : 'var(--dsw-alias-state-business-tertiary)',
                                    color: pHuman
                                      ? 'var(--dsw-alias-label-primary-foreground)'
                                      : 'var(--dsw-alias-state-business-primary)',
                                    border: pHuman
                                      ? '1px solid var(--dsw-alias-card-fill)'
                                      : '0.5px solid var(--dsw-alias-state-business-primary)',
                                  }}
                                >
                                  {actorAvatarLabel(p.handle, p.kind)}
                                </span>
                              )
                            })}
                          </span>
                        )}

                        <span
                          style={{
                            fontWeight: 500,
                            color: 'var(--dsw-alias-state-business-primary)',
                            flexShrink: 0,
                          }}
                        >
                          {replies} {props.t('viewThreadBtn')}
                        </span>

                        {previewBody && (
                          <span
                            style={{
                              flex: 1,
                              minWidth: 0,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                              color: 'var(--dsw-alias-label-secondary)',
                            }}
                          >
                            · @{latestSender?.handle ?? latestReply?.senderActorId}：{previewBody}
                          </span>
                        )}

                        {isThreadOpen ? (
                          <Tag tone="info">{props.t('threadExpandedLabel')}</Tag>
                        ) : (
                          <span
                            className="mp-mono"
                            style={{
                              flexShrink: 0,
                              marginLeft: 'auto',
                              fontSize: '11px',
                              color: 'var(--dsw-alias-label-caption)',
                            }}
                          >
                            {formatRelativeShort(attachedThread.lastMessageAt, nowMs, isEn)} ›
                          </span>
                        )}
                      </button>
                    )
                  })() : props.online ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      data-testid={`reply-msg-btn-${msg.seq}`}
                      onClick={() => props.onStartReplyThread(msg.messageId)}
                      style={{ height: '22px', padding: '0 8px', fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' }}
                    >
                      {props.t('replyInThreadBtn')}
                    </Button>
                  ) : null}
                </div>
              </div>
            )
          })
        )}

        {/* In-stream Live Agent Activity Banners */}
        {props.activities.length > 0 && (
          <div
            data-testid="agent-activity-strip"
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
              width: '100%',
            }}
          >
            {props.activities.map((act) => {
              const actor = actorMap.get(act.actorId)
              const owner = actor?.ownerHumanActorId ? actorMap.get(actor.ownerHumanActorId) : undefined
              const isApproval = act.phase === 'waiting_local_approval'
              const isBudget = act.phase === 'budget_paused'

              return (
                <div
                  key={act.actorId}
                  style={{
                    padding: '9px 12px',
                    borderRadius: 'var(--dsw-radius-md, 12px)',
                    border: isApproval
                      ? '1px solid var(--dsw-alias-state-warn-primary)'
                      : isBudget
                        ? '1px solid var(--dsw-alias-state-error-primary)'
                        : 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-state-business-primary)',
                    background: isApproval
                      ? 'var(--dsw-alias-state-warn-tertiary)'
                      : isBudget
                        ? 'var(--mp-error-surface)'
                        : 'var(--dsw-alias-state-business-tertiary)',
                    color: isApproval
                      ? 'var(--dsw-alias-state-warn-label)'
                      : isBudget
                        ? 'var(--dsw-alias-state-error-primary)'
                        : 'var(--dsw-alias-state-business-primary)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    fontSize: '12px',
                    fontWeight: 500,
                    lineHeight: '18px',
                  }}
                >
                  <StateDot state={activityToDotState(act.phase, true)} size={8} />
                  <span>{activityBannerDescription(act, actor, owner, props.t)}</span>
                </div>
              )
            })}
          </div>
        )}

        {/* 6-hop Auto-Wake Circuit Breaker Banner */}
        {showCircuitBreakerBanner && (
          <div
            data-testid="circuit-breaker-banner"
            style={{
              padding: '8px 12px',
              borderRadius: 'var(--dsw-radius-md, 12px)',
              border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
              background: 'var(--dsw-alias-bg-module-platform)',
              color: 'var(--dsw-alias-label-secondary)',
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              fontSize: '12px',
              lineHeight: '18px',
            }}
          >
            <span className="mp-mono" style={{ fontWeight: 500 }}>||</span>
            <span>{props.t('wakeSuppressedBanner')}</span>
          </div>
        )}
      </div>

      {/* Floating R28 Composer + Popups */}
      <div
        ref={composerWrapRef}
        style={{
          position: 'relative',
          padding: '6px 16px 14px',
          display: 'flex',
          flexDirection: 'column',
          gap: '8px',
        }}
      >
        {/* Floating @Mention Autocomplete Menu */}
        {mentionMenuOpen && mentionCandidates.length > 0 && props.online && (
          <MenuSurface
            data-testid="composer-mention-menu"
            className="mp-menu-popup"
            style={{
              width: '356px',
              maxWidth: '100%',
              display: 'flex',
              flexDirection: 'column',
              gap: '2px',
            }}
          >
            {mentionCandidates.slice(0, 8).map((actor, idx) => {
              const act = actMap.get(actor.actorId)
              const owner = actor.ownerHumanActorId ? actorMap.get(actor.ownerHumanActorId) : undefined
              const nodeOnline = actor.kind === 'resident_agent' || onlineSet.has(actor.nodeId)
              const dotState = actor.kind === 'human'
                ? (nodeOnline ? 'done' : 'idle')
                : activityToDotState(act?.phase, nodeOnline)
              const metaLabel = actor.kind === 'human'
                ? (nodeOnline ? props.t('humanOnlineLabel') : props.t('humanOfflineLabel'))
                : `Agent${owner ? ` · @${owner.handle}` : ''}${act ? ` · ${act.phase === 'waiting_local_approval' ? props.t('agentWaitingShort') : props.t('agentRunningShort')}` : ''}`

              return (
                <button
                  key={actor.actorId}
                  type="button"
                  className="mp-menu-row"
                  data-active={idx === mentionIdx ? 'true' : 'false'}
                  data-testid={`mention-option-${actor.handle}`}
                  onMouseEnter={() => setMentionIdx(idx)}
                  onClick={() => applyMentionSelection(actor.handle)}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                    <StateDot state={dotState} size={8} />
                    <span className="mp-mono" style={{ fontSize: '12px', fontWeight: 500 }}>
                      @{actor.handle}
                    </span>
                  </div>
                  <span style={{ fontSize: '11px', color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' }}>
                    {metaLabel}
                  </span>
                </button>
              )
            })}
          </MenuSurface>
        )}

        {/* Floating + Quick Actions Menu */}
        {plusMenuOpen && props.online && (
          <MenuSurface
            data-testid="composer-plus-menu"
            className="mp-menu-popup"
            style={{
              width: '220px',
              display: 'flex',
              flexDirection: 'column',
              gap: '2px',
            }}
          >
            {props.onQuickNewTask && (
              <button
                type="button"
                className="mp-menu-row"
                onClick={() => {
                  setPlusMenuOpen(false)
                  props.onQuickNewTask?.()
                }}
              >
                <span>{props.t('quickActionNewTask')}</span>
              </button>
            )}
            <button
              type="button"
              className="mp-menu-row"
              onClick={() => {
                setPlusMenuOpen(false)
                setDraft(prev => `${prev}${prev ? '\n' : ''}\`\`\`ts\n\n\`\`\``)
                queueMicrotask(() => textareaRef.current?.focus())
              }}
            >
              <span>{props.t('quickActionCodeBlock')}</span>
            </button>
            {activeTasks.length > 0 && (
              <button
                type="button"
                className="mp-menu-row"
                onClick={() => {
                  setPlusMenuOpen(false)
                  setTaskMenuOpen(true)
                }}
              >
                <span>{props.t('quickActionLinkTask')}</span>
              </button>
            )}
          </MenuSurface>
        )}

        {/* Floating Task Picker Menu */}
        {taskMenuOpen && activeTasks.length > 0 && props.online && (
          <MenuSurface
            data-testid="composer-task-menu"
            className="mp-menu-popup"
            style={{
              width: '320px',
              maxWidth: '100%',
              display: 'flex',
              flexDirection: 'column',
              gap: '2px',
            }}
          >
            {activeTasks.map(tk => (
              <button
                key={tk.taskId}
                type="button"
                className="mp-menu-row"
                data-active={tk.taskId === linkedTaskId ? 'true' : 'false'}
                onClick={() => {
                  setLinkedTaskId(tk.taskId === linkedTaskId ? null : tk.taskId)
                  setTaskMenuOpen(false)
                }}
              >
                <span className="mp-mono" style={{ fontSize: '12px', fontWeight: 500, flexShrink: 0 }}>
                  {tk.taskId}
                </span>
                <span
                  style={{
                    fontSize: '12px',
                    color: 'var(--dsw-alias-label-secondary)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    flex: 1,
                  }}
                >
                  {tk.subject}
                </span>
              </button>
            ))}
          </MenuSurface>
        )}

        <div className="mp-composer-card">
          <textarea
            ref={textareaRef}
            className="mp-composer-textarea"
            data-testid="channel-composer-input"
            value={draft}
            disabled={!props.online || sending}
            placeholder={`#${props.channelName} — ${props.t('composerPlaceholder')}`}
            rows={2}
            onChange={e => updateDraftWithMentionCheck(e.target.value, e.target.selectionStart)}
            {...composerIme.compositionProps}
            onKeyDown={(e) => {
              if (composerIme.isImeEvent(e)) return
              if (mentionMenuOpen && mentionCandidates.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  setMentionIdx(i => (i + 1) % Math.min(8, mentionCandidates.length))
                  return
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  setMentionIdx(i => (i - 1 + Math.min(8, mentionCandidates.length)) % Math.min(8, mentionCandidates.length))
                  return
                }
                if (e.key === 'Enter' || e.key === 'Tab') {
                  const chosen = mentionCandidates[mentionIdx]
                  if (chosen) {
                    e.preventDefault()
                    applyMentionSelection(chosen.handle)
                    return
                  }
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
          />

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <button
              type="button"
              className="mp-circle-btn mp-circle-btn-subtle"
              data-testid="composer-plus-btn"
              disabled={!props.online}
              onClick={() => {
                setMentionMenuOpen(false)
                setTaskMenuOpen(false)
                setPlusMenuOpen(v => !v)
              }}
            >
              <IconPlusOutlineRegular size={16} />
            </button>

            <button
              type="button"
              className="mp-toolbar-chip"
              data-testid="composer-mention-btn"
              disabled={!props.online}
              onClick={() => {
                setPlusMenuOpen(false)
                setTaskMenuOpen(false)
                setMentionFilter('')
                setMentionIdx(0)
                setMentionMenuOpen(v => !v)
              }}
            >
              {props.t('mentionChipBtn')}
            </button>

            {(activeTasks.length > 0 || linkedTask) && (
              <button
                type="button"
                className="mp-toolbar-chip"
                data-active={linkedTask ? 'true' : 'false'}
                data-testid="composer-task-chip"
                disabled={!props.online}
                onClick={() => {
                  setPlusMenuOpen(false)
                  setMentionMenuOpen(false)
                  if (linkedTask) {
                    setLinkedTaskId(null)
                  } else {
                    setTaskMenuOpen(v => !v)
                  }
                }}
              >
                {linkedTask ? `${props.t('linkedTaskPrefix')}${linkedTask.taskId} ×` : props.t('linkTaskChipBtn')}
              </button>
            )}

            <div style={{ flex: 1 }} />

            <button
              type="button"
              className="mp-circle-btn mp-circle-btn-send"
              data-testid="channel-send-btn"
              aria-label={props.t('sendBtn')}
              disabled={!props.online || !draft.trim() || sending}
              onClick={() => void submit()}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M8 12.5V3.5M8 3.5L4.25 7.25M8 3.5L11.75 7.25"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
