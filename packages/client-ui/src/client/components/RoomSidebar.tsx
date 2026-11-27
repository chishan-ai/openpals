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

      {/* 2. Local Bound Private Agents */}
      <section style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <span style={{ fontSize: '11px', fontWeight: 600, color: 'var(--dsw-color-text-secondary)', textTransform: 'uppercase' }}>
            {props.t('myAgentsTitle')}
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
              return (
                <div
                  key={b.actorId}
                  data-testid={`bound-agent-${b.handle}`}
                  style={{
                    padding: '8px',
                    borderRadius: '8px',
                    border: '1px solid var(--dsw-color-border-subtle)',
                    background: 'var(--dsw-color-bg-primary)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '4px',
                    fontSize: '12px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '4px' }}>
                    <strong>@{b.handle}</strong>
                    {act && <Tag tone={act.phase === 'waiting_local_approval' ? 'warning' : 'info'}>{act.phase}</Tag>}
                  </div>
                  {b.sharedWorkspace && (
                    <Tag tone="warning">{props.t('sharedWorkspaceWarn')}</Tag>
                  )}
                  <div style={{ display: 'flex', gap: '6px', marginTop: '2px' }}>
                    {props.onOpenAgentSession && (
                      <Button size="sm" variant="outline" data-testid={`open-agent-session-${b.handle}`} onClick={() => props.onOpenAgentSession?.(b.actorId)}>
                        {props.t('openSessionBtn')}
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
