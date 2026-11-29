import { useState } from 'react'
import { Button, Input, StateDot, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ActorId, ChannelId, LocalAgentBinding, RoomId } from '@dsh-multiplayer/protocol'
import type { MultiplayerLocaleKey } from '../i18n.js'
import type { ActiveRoomViewState } from '../model.js'

export function RoomSidebar(props: {
  readonly roomId: RoomId
  readonly room: ActiveRoomViewState
  readonly activeChannelId: ChannelId
  readonly bindings: readonly LocalAgentBinding[]
  readonly online: boolean
  readonly onSelectChannel: (channelId: ChannelId) => void
  readonly onCreateChannel: (name: string) => Promise<void>
  readonly onOpenBindAgent: () => void
  readonly onUnbindAgent: (actorId: ActorId) => void
  readonly onOpenAgentSession?: (actorId: ActorId) => void
  readonly t: (k: MultiplayerLocaleKey) => string
}) {
  const [newChannel, setNewChannel] = useState('')
  const [creating, setCreating] = useState(false)

  const roomBindings = props.bindings.filter(b => b.roomId === props.roomId)
  const onlineSet = new Set(props.room.onlineNodeIds)
  const actMap = new Map(props.room.agentActivities.map(a => [a.actorId, a]))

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

  return (
    <aside
      data-testid="room-sidebar"
      style={{
        width: '236px',
        flexShrink: 0,
        borderRight: '1px solid var(--dsw-color-border-subtle)',
        background: 'var(--dsw-color-bg-secondary)',
        display: 'flex',
        flexDirection: 'column',
        padding: '12px',
        gap: '16px',
        overflowY: 'auto',
      }}
    >
      {/* 1. Channels */}
      <section style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
        <div style={{ fontSize: '11px', fontWeight: 600, color: 'var(--dsw-color-text-secondary)', textTransform: 'uppercase' }}>
          {props.t('channelsTitle')}
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
          {props.room.channels.filter(c => !c.archived).map((ch) => {
            const selected = ch.channelId === props.activeChannelId
            return (
              <button
                key={ch.channelId}
                type="button"
                data-testid={`channel-item-${ch.name}`}
                onClick={() => props.onSelectChannel(ch.channelId)}
                style={{
                  textAlign: 'left',
                  padding: '6px 10px',
                  borderRadius: '8px',
                  border: 'none',
                  cursor: 'pointer',
                  fontSize: '13px',
                  fontWeight: selected ? 600 : 400,
                  background: selected ? 'var(--dsw-color-bg-primary)' : 'transparent',
                  color: 'var(--dsw-color-text-primary)',
                }}
              >
                # {ch.name}
              </button>
            )
          })}
        </div>
        {props.online && (
          <div style={{ display: 'flex', gap: '4px', marginTop: '4px' }}>
            <Input
              value={newChannel}
              data-testid="new-channel-input"
              placeholder={props.t('newChannelPlaceholder')}
              onChange={e => setNewChannel(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void handleAddChannel()
                }
              }}
            />
            <Button size="sm" variant="outline" data-testid="add-channel-btn" disabled={!newChannel.trim() || creating} onClick={() => void handleAddChannel()}>
              {props.t('addChannelBtn')}
            </Button>
          </div>
        )}
      </section>

      {/* 2. Local Bound Agents */}
      <section style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <span style={{ fontSize: '11px', fontWeight: 600, color: 'var(--dsw-color-text-secondary)' }}>
            {props.t('myAgentsTitle')} ({roomBindings.length})
          </span>
          <Button size="sm" variant="outline" data-testid="sidebar-bind-agent-btn" disabled={!props.online} onClick={props.onOpenBindAgent}>
            + {props.t('bindAgentBtn')}
          </Button>
        </div>
        {roomBindings.length === 0 ? (
          <div style={{ fontSize: '12px', color: 'var(--dsw-color-text-secondary)' }}>
            {props.t('noBoundAgents')}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {roomBindings.map((b) => {
              const act = actMap.get(b.actorId)
              const needsApproval = act?.phase === 'waiting_local_approval'
              const dirParts = b.workspacePath.replace(/[\\/]+$/, '').split(/[\\/]/)
              const dirLabel = dirParts[dirParts.length - 1] || b.workspacePath
              const phaseLabel = !act || act.phase === 'idle'
                ? props.t('standbyBadge')
                : act.phase === 'thinking'
                  ? props.t('activityThinking')
                  : act.phase === 'running_tool'
                    ? props.t('activityRunningTool')
                    : act.phase === 'waiting_local_approval'
                      ? props.t('sidebarApprovalBadge')
                      : props.t('activityBudgetPaused')
              const phaseTone = needsApproval
                ? 'warning'
                : act?.phase === 'budget_paused'
                  ? 'danger'
                  : act && act.phase !== 'idle'
                    ? 'info'
                    : 'quiet'

              return (
                <div
                  key={b.actorId}
                  data-testid={`bound-agent-${b.handle}`}
                  style={{
                    padding: '10px',
                    borderRadius: 'var(--dsw-radius-md, 8px)',
                    border: needsApproval
                      ? '1px solid var(--dsw-alias-state-warn-primary, #d97706)'
                      : '0.5px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.12))',
                    background: needsApproval
                      ? 'var(--dsw-alias-state-warn-tertiary, rgba(245, 158, 11, 0.08))'
                      : 'var(--dsw-alias-bg-layer-1, #ffffff)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '5px',
                    fontSize: '12px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '4px' }}>
                    <strong style={{ fontFamily: 'var(--dsw-font-markdown-code-block, ui-monospace, SFMono-Regular, Menlo, monospace)' }}>
                      @{b.handle}
                    </strong>
                    {props.online && <Tag tone={phaseTone}>{phaseLabel}</Tag>}
                  </div>
                  {b.roleSummary && (
                    <div style={{ fontSize: '11px', color: 'var(--dsw-alias-label-secondary, #52525b)', lineHeight: 1.4 }}>
                      {b.roleSummary}
                    </div>
                  )}
                  <div
                    title={b.workspacePath}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '5px',
                      fontSize: '11px',
                      color: 'var(--dsw-alias-label-tertiary, #71717a)',
                      fontFamily: 'var(--dsw-font-markdown-code-block, ui-monospace, SFMono-Regular, Menlo, monospace)',
                    }}
                  >
                    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
                      <path
                        d="M2 4.5C2 3.67 2.67 3 3.5 3H6.17C6.57 3 6.95 3.16 7.23 3.44L8.06 4.27C8.34 4.55 8.72 4.7 9.12 4.7H12.5C13.33 4.7 14 5.37 14 6.2V11.5C14 12.33 13.33 13 12.5 13H3.5C2.67 13 2 12.33 2 11.5V4.5Z"
                        stroke="currentColor"
                        strokeWidth="1.35"
                      />
                    </svg>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{dirLabel}</span>
                    {b.sharedWorkspace && <Tag tone="warning">{props.t('sharedWorkspaceWarn')}</Tag>}
                  </div>
                  <div style={{ display: 'flex', gap: '6px', marginTop: '2px' }}>
                    {props.onOpenAgentSession && (
                      <Button
                        size="sm"
                        variant={needsApproval ? 'primary' : 'outline'}
                        data-testid={`open-agent-session-${b.handle}`}
                        onClick={() => props.onOpenAgentSession?.(b.actorId)}
                      >
                        {needsApproval ? props.t('approveLocalBtn') : props.t('openSessionBtn')}
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" data-testid={`unbind-agent-${b.handle}`} onClick={() => props.onUnbindAgent(b.actorId)}>
                      {props.t('unbindAgentBtn')}
                    </Button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* 3. Room Roster Summary */}
      <section style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
        <div style={{ fontSize: '11px', fontWeight: 600, color: 'var(--dsw-color-text-secondary)', textTransform: 'uppercase' }}>
          {props.t('membersPreviewTitle')} ({props.room.actors.filter(a => a.enabled).length})
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
          {props.room.actors.filter(a => a.enabled).map((actor) => {
            const isOnline = props.online && (actor.kind === 'resident_agent' || onlineSet.has(actor.nodeId))
            return (
              <div
                key={actor.actorId}
                style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: 'var(--dsw-color-text-primary)' }}
              >
                <StateDot state={isOnline ? 'done' : 'idle'} size={8} />
                <span>@{actor.handle}</span>
                {actor.kind !== 'human' && <Tag tone="quiet">AI</Tag>}
              </div>
            )
          })}
        </div>
      </section>
    </aside>
  )
}
