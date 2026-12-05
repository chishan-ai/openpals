import { useState } from 'react'
import { Button, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ActorId,
  AgentActivityPhase,
  ChannelId,
  LocalAgentBinding,
  LocalRoomSummary,
  NodeId,
  RoomId,
} from 'openpals-protocol'
import type { OpenPalsLocaleKey } from '../i18n.js'
import { useImeCompositionGuard } from '../ime-utils.js'
import type { ActiveRoomViewState } from '../model.js'
import { activityToDotState } from '../styles.js'
import { RoomSwitcher } from './RoomSwitcher.js'

function shortPhaseText(phase: AgentActivityPhase | undefined, t: (k: OpenPalsLocaleKey) => string): string {
  switch (phase) {
    case 'thinking':
    case 'running_tool':
      return t('agentRunningShort')
    case 'waiting_local_approval':
      return t('agentWaitingShort')
    case 'budget_paused':
      return t('agentBudgetShort')
    case 'idle':
    case undefined:
      return t('agentIdleShort')
  }
}

export function RoomSidebar(props: {
  readonly rooms: readonly LocalRoomSummary[]
  readonly activeSummary: LocalRoomSummary
  readonly roomId: RoomId
  readonly room: ActiveRoomViewState
  readonly localNodeId: NodeId | null
  readonly activeChannelId: ChannelId
  readonly activeAgentId?: ActorId | null
  readonly channelUnread: Readonly<Record<string, number>>
  readonly bindings: readonly LocalAgentBinding[]
  readonly online: boolean
  readonly width?: number
  readonly topClearance?: boolean
  readonly isOverlay?: boolean
  readonly onCloseOverlay?: () => void
  readonly onSelectRoom: (roomId: RoomId) => void
  readonly onOpenHost: () => void
  readonly onOpenJoin: () => void
  readonly onLeaveOrStop: () => void
  readonly onSelectChannel: (channelId: ChannelId) => void
  readonly onCreateChannel: (name: string) => Promise<void>
  readonly onOpenBindAgent: () => void
  readonly onUnbindAgent: (actorId: ActorId) => void
  readonly onOpenAgentSession?: (actorId: ActorId) => void
  readonly onOpenAgentDetail?: (actorId: ActorId) => void
  readonly t: (k: OpenPalsLocaleKey) => string
}) {
  const [newChannel, setNewChannel] = useState('')
  const [creating, setCreating] = useState(false)
  const newChannelIme = useImeCompositionGuard()

  const roomBindings = props.bindings.filter(b => b.roomId === props.roomId)
  const sharedBindings = roomBindings.filter(b => b.sharedWorkspace)
  const onlineSet = new Set(props.room.onlineNodeIds)
  const actMap = new Map(props.room.agentActivities.map(a => [a.actorId, a]))
  const actorMap = new Map(props.room.actors.map(a => [a.actorId, a]))
  const enabledActors = props.room.actors.filter(a => a.enabled)
  const onlineActorCount = enabledActors.filter(
    a => props.online && (a.kind === 'resident_agent' || onlineSet.has(a.nodeId)),
  ).length

  const handleAddChannel = async () => {
    const clean = newChannel.trim().replace(/^#+/, '').toLowerCase()
    if (!clean || creating) return
    setCreating(true)
    try {
      await props.onCreateChannel(clean)
      setNewChannel('')
    } finally {
      setCreating(false)
    }
  }

  const sidebarWidth = props.width ?? 220

  return (
    <aside
      data-testid="room-sidebar"
      data-overlay={props.isOverlay ? 'true' : 'false'}
      className={`mp-hairline-r mp-scroll${props.isOverlay ? ' mp-overlay-drawer-left' : ''}`}
      style={{
        width: `${sidebarWidth}px`,
        flexShrink: 0,
        background: 'var(--dsw-specific-sidebar-fill)',
        display: 'flex',
        flexDirection: 'column',
        padding: '12px',
        paddingTop: props.topClearance ? 'max(12px, var(--dsh-frame-top-clearance, 0px))' : '12px',
        gap: '14px',
        height: '100%',
      }}
    >
      {props.isOverlay && props.onCloseOverlay && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'flex-end',
            marginTop: '-6px',
            marginBottom: '-6px',
          }}
        >
          <button
            type="button"
            className="mp-icon-close-btn"
            data-testid="close-sidebar-overlay-btn"
            aria-label={props.t('closeSidebarDrawer')}
            onClick={props.onCloseOverlay}
          >
            ×
          </button>
        </div>
      )}

      {/* Top Multi-Room Switcher */}
      <RoomSwitcher
        rooms={props.rooms}
        activeSummary={props.activeSummary}
        onlineCount={onlineActorCount}
        onSelectRoom={props.onSelectRoom}
        onOpenHost={props.onOpenHost}
        onOpenJoin={props.onOpenJoin}
        onLeaveOrStop={props.onLeaveOrStop}
        t={props.t}
      />

      <div className="mp-hairline-b" style={{ width: '100%' }} />

      {/* 1. Channels */}
      <section style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
        <div
          style={{
            fontSize: '11px',
            fontWeight: 500,
            lineHeight: '16px',
            color: 'var(--dsw-alias-label-tertiary)',
            padding: '0 4px',
          }}
        >
          {props.t('channelsTitle')}
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
          {props.room.channels.filter(c => !c.archived).map((ch) => {
            const selected = ch.channelId === props.activeChannelId
            const unread = props.channelUnread[ch.channelId] ?? 0
            return (
              <button
                key={ch.channelId}
                type="button"
                className="mp-channel-row"
                data-active={selected ? 'true' : 'false'}
                data-testid={`channel-item-${ch.name}`}
                onClick={() => props.onSelectChannel(ch.channelId)}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  # {ch.name}
                </span>
                {unread > 0 && !selected && (
                  <span
                    data-testid={`channel-unread-${ch.name}`}
                    style={{
                      padding: '1px 6px',
                      borderRadius: '999px',
                      background: 'var(--dsw-alias-state-business-tertiary)',
                      color: 'var(--dsw-alias-state-business-primary)',
                      fontFamily: 'var(--dsw-font-family)',
                      fontSize: '11px',
                      fontWeight: 500,
                      lineHeight: '15px',
                      flexShrink: 0,
                    }}
                  >
                    {unread}
                  </span>
                )}
              </button>
            )
          })}
        </div>

        {props.online && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '4px',
              padding: '2px 6px 2px 10px',
              borderRadius: 'var(--dsw-radius-md, 12px)',
            }}
          >
            <span style={{ fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)', flexShrink: 0 }}>+</span>
            <input
              type="text"
              value={newChannel}
              data-testid="new-channel-input"
              placeholder={props.t('newChannelPlaceholder')}
              onChange={e => setNewChannel(e.target.value)}
              {...newChannelIme.compositionProps}
              onKeyDown={(e) => {
                if (newChannelIme.isImeEvent(e)) return
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void handleAddChannel()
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
                padding: '2px 0',
              }}
            />
            {newChannel.trim().length > 0 && (
              <Button
                size="sm"
                variant="outline"
                data-testid="add-channel-btn"
                disabled={creating}
                onClick={() => void handleAddChannel()}
              >
                {props.t('addChannelBtn')}
              </Button>
            )}
          </div>
        )}
      </section>

      <div className="mp-hairline-b" style={{ width: '100%' }} />

      {/* 2. Local Bound Private Agents */}
      <section style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
        <div
          style={{
            fontSize: '11px',
            fontWeight: 500,
            lineHeight: '16px',
            color: 'var(--dsw-alias-label-tertiary)',
            padding: '0 4px',
          }}
        >
          {props.t('myAgentsTitle')} ({roomBindings.length})
        </div>

        {roomBindings.length === 0 ? (
          <div style={{ fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)', padding: '0 4px' }}>
            {props.t('noBoundAgents')}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {roomBindings.map((b) => {
              const act = actMap.get(b.actorId)
              const needsApproval = act?.phase === 'waiting_local_approval'
              const rawDir = b.workspacePath ?? ''
              const dirParts = rawDir ? rawDir.replace(/[\\/]+$/, '').split(/[\\/]/) : []
              const dirLabel = dirParts[dirParts.length - 1] || rawDir || props.t('discussionOnlyLabel')
              const roleLabel = b.roleSummary || dirLabel
              const isSelectedAgent = props.activeAgentId === b.actorId
              return (
                <div
                  key={b.actorId}
                  data-testid={`bound-agent-${b.handle}`}
                  onClick={() => props.onOpenAgentDetail?.(b.actorId)}
                  style={{
                    padding: '8px',
                    borderRadius: 'var(--dsw-radius-md, 12px)',
                    cursor: props.onOpenAgentDetail ? 'pointer' : 'default',
                    border: isSelectedAgent
                      ? '1px solid var(--dsw-alias-state-business-primary)'
                      : needsApproval
                        ? '1px solid var(--dsw-alias-state-warn-primary, #d97706)'
                        : 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                    background: isSelectedAgent
                      ? 'var(--dsw-alias-state-business-tertiary, rgba(65, 118, 230, 0.08))'
                      : needsApproval
                        ? 'var(--dsw-alias-state-warn-tertiary, rgba(245, 158, 11, 0.08))'
                        : 'var(--dsw-alias-bg-layer-1)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '3px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
                    <StateDot state={activityToDotState(act?.phase, props.online)} size={8} />
                    <span
                      className="mp-mono"
                      style={{
                        fontSize: '12px',
                        fontWeight: 500,
                        lineHeight: '18px',
                        color: isSelectedAgent ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-label-primary)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      @{b.handle}
                    </span>
                    <div style={{ flex: 1 }} />
                    {props.onOpenAgentSession && (
                      <button
                        type="button"
                        data-testid={`open-agent-session-${b.handle}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          props.onOpenAgentSession?.(b.actorId)
                        }}
                        style={{
                          border: 'none',
                          background: 'transparent',
                          padding: 0,
                          cursor: 'pointer',
                          color: needsApproval
                            ? 'var(--dsw-alias-state-warn-primary, #d97706)'
                            : 'var(--dsw-alias-state-business-primary)',
                          fontFamily: 'var(--dsw-font-family)',
                          fontSize: '11px',
                          fontWeight: needsApproval ? 600 : 500,
                          lineHeight: '16px',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {needsApproval ? props.t('approveLocalBtn') : props.t('viewExecutionBtn')}
                      </button>
                    )}
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
                    <span
                      style={{
                        fontSize: '11px',
                        lineHeight: '16px',
                        color: 'var(--dsw-alias-label-secondary)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {roleLabel} · {shortPhaseText(act?.phase, props.t)}
                    </span>
                    <button
                      type="button"
                      data-testid={`unbind-agent-${b.handle}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        props.onUnbindAgent(b.actorId)
                      }}
                      style={{
                        border: 'none',
                        background: 'transparent',
                        padding: 0,
                        cursor: 'pointer',
                        color: 'var(--dsw-alias-label-tertiary)',
                        fontFamily: 'var(--dsw-font-family)',
                        fontSize: '11px',
                        lineHeight: '16px',
                        flexShrink: 0,
                      }}
                    >
                      {props.t('unbindAgentBtn')}
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {sharedBindings.length > 0 && (
          <div
            style={{
              padding: '8px',
              borderRadius: 'var(--dsw-radius-sm, 8px)',
              border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-state-warn-primary)',
              background: 'var(--dsw-alias-state-warn-tertiary)',
              color: 'var(--dsw-alias-state-warn-label)',
              fontSize: '11px',
              fontWeight: 500,
              lineHeight: '16px',
            }}
          >
            ⚠ {sharedBindings.map(b => `@${b.handle}`).join(', ')} {props.t('sharedWorkspaceWarn')}
          </div>
        )}

        <Button
          size="sm"
          variant="outline"
          data-testid="sidebar-bind-agent-btn"
          disabled={!props.online}
          onClick={props.onOpenBindAgent}
          style={{ width: '100%', justifyContent: 'center' }}
        >
          + {props.t('bindAgentBtn')}
        </Button>
      </section>

      <div className="mp-hairline-b" style={{ width: '100%' }} />

      {/* 3. Online Roster Summary */}
      <section style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
        <div
          style={{
            fontSize: '11px',
            fontWeight: 500,
            lineHeight: '16px',
            color: 'var(--dsw-alias-label-tertiary)',
            padding: '0 4px',
          }}
        >
          {props.t('membersPreviewTitle')} ({enabledActors.length})
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
          {enabledActors.map((actor) => {
            const nodeOnline = props.online && (actor.kind === 'resident_agent' || onlineSet.has(actor.nodeId))
            const act = actMap.get(actor.actorId)
            const isSelfHuman = actor.kind === 'human' && actor.nodeId === props.localNodeId
            const isCaptainHuman = actor.kind === 'human' && actor.nodeId === props.room.room?.captainNodeId
            const owner = actor.ownerHumanActorId ? actorMap.get(actor.ownerHumanActorId) : undefined

            const dotState = actor.kind === 'human'
              ? (nodeOnline ? 'done' : 'idle')
              : activityToDotState(act?.phase, nodeOnline)

            let rightMeta: string
            if (actor.kind === 'human') {
              if (isCaptainHuman && isSelfHuman) {
                rightMeta = `${props.t('roleCaptain')} · ${props.t('youBadge')}`
              } else if (isCaptainHuman) {
                rightMeta = props.t('roleCaptain')
              } else if (isSelfHuman) {
                rightMeta = `${props.t('roleMember')} · ${props.t('youBadge')}`
              } else {
                rightMeta = nodeOnline ? props.t('humanOnlineLabel') : props.t('humanOfflineLabel')
              }
            } else {
              const phaseStr = shortPhaseText(act?.phase, props.t)
              rightMeta = owner ? `of @${owner.handle} · ${phaseStr}` : phaseStr
            }

            const isWarn = act?.phase === 'waiting_local_approval'

            const isAgent = actor.kind !== 'human'
            const isSelectedAgent = isAgent && props.activeAgentId === actor.actorId
            return (
              <div
                key={actor.actorId}
                onClick={isAgent ? () => props.onOpenAgentDetail?.(actor.actorId) : undefined}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '3px 6px',
                  borderRadius: '6px',
                  fontSize: '12px',
                  minWidth: 0,
                  cursor: isAgent && props.onOpenAgentDetail ? 'pointer' : 'default',
                  background: isSelectedAgent ? 'var(--dsw-alias-state-business-tertiary, rgba(65, 118, 230, 0.08))' : 'transparent',
                }}
              >
                <StateDot state={dotState} size={8} />
                <span
                  className="mp-mono"
                  style={{
                    fontWeight: 500,
                    color: 'var(--dsw-alias-label-primary)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  @{actor.handle}
                </span>
                <div style={{ flex: 1 }} />
                <span
                  style={{
                    fontSize: '11px',
                    lineHeight: '16px',
                    color: isWarn ? 'var(--dsw-alias-state-warn-label)' : 'var(--dsw-alias-label-tertiary)',
                    whiteSpace: 'nowrap',
                    flexShrink: 0,
                  }}
                >
                  {rightMeta}
                </span>
              </div>
            )
          })}
        </div>
      </section>
    </aside>
  )
}
