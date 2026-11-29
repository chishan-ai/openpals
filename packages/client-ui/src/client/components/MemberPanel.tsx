import { Button, StateDot, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ActorView, AgentActivityState, NodeId, NodeView } from '@dsh-multiplayer/protocol'
import type { MultiplayerLocaleKey } from '../i18n.js'

export function MemberPanel(props: {
  readonly nodes: readonly NodeView[]
  readonly actors: readonly ActorView[]
  readonly onlineNodeIds: readonly NodeId[]
  readonly activities: readonly AgentActivityState[]
  readonly localNodeId: NodeId | null
  readonly isCaptain: boolean
  readonly online: boolean
  readonly onKickNode: (nodeId: NodeId) => Promise<void>
  readonly onClose: () => void
  readonly t: (k: MultiplayerLocaleKey) => string
}) {
  const onlineSet = new Set(props.onlineNodeIds)
  const actMap = new Map(props.activities.map(a => [a.actorId, a]))
  const activeNodes = props.nodes.filter(n => n.status === 'active')

  return (
    <aside
      data-testid="member-panel-pane"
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
        }}
      >
        <strong style={{ fontSize: '13px' }}>{props.t('inspectorToggleMembers')} ({activeNodes.length})</strong>
        <Button size="sm" variant="ghost" onClick={props.onClose}>✕</Button>
      </div>

      <div style={{ flex: 1, overflowY: 'auto', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
        {activeNodes.map((node) => {
          const isOnline = props.online && onlineSet.has(node.nodeId)
          const isSelf = node.nodeId === props.localNodeId
          const nodeActors = props.actors.filter(a => a.nodeId === node.nodeId && a.enabled)
          const humanActor = nodeActors.find(a => a.kind === 'human')
          const agentActors = nodeActors.filter(a => a.kind === 'member_agent')

          return (
            <div
              key={node.nodeId}
              data-testid={`member-node-${node.nodeId}`}
              style={{
                padding: '10px',
                borderRadius: '10px',
                background: 'var(--dsw-color-bg-primary)',
                border: '1px solid var(--dsw-color-border-subtle)',
                display: 'flex',
                flexDirection: 'column',
                gap: '6px',
                fontSize: '12px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <StateDot state={isOnline ? 'done' : 'idle'} size={8} />
                  <strong>{humanActor ? `@${humanActor.handle}` : node.displayName}</strong>
                  <Tag tone={node.role === 'captain' ? 'info' : 'neutral'}>
                    {node.role === 'captain' ? props.t('roleCaptain') : props.t('roleMember')}
                  </Tag>
                  {isSelf && <Tag tone="outline">{props.t('youBadge')}</Tag>}
                </div>

                {props.isCaptain && props.online && node.role !== 'captain' && (
                  <Button
                    size="sm"
                    variant="ghost"
                    data-testid={`kick-node-btn-${node.nodeId}`}
                    onClick={() => void props.onKickNode(node.nodeId)}
                  >
                    {props.t('kickMemberBtn')}
                  </Button>
                )}
              </div>

              {agentActors.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', paddingLeft: '10px', borderLeft: '2px solid var(--dsw-color-border-subtle)' }}>
                  {agentActors.map((ag) => {
                    const act = actMap.get(ag.actorId)
                    const actLabel = !act || act.phase === 'idle'
                      ? undefined
                      : act.phase === 'thinking'
                        ? props.t('activityThinking')
                        : act.phase === 'running_tool'
                          ? props.t('activityRunningTool')
                          : act.phase === 'waiting_local_approval'
                            ? props.t('activityWaitingApproval')
                            : props.t('activityBudgetPaused')
                    return (
                      <div key={ag.actorId} style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <span>@{ag.handle}</span>
                          <Tag tone="quiet">AI</Tag>
                          {act && actLabel && (
                            <Tag tone={act.phase === 'waiting_local_approval' ? 'warning' : act.phase === 'budget_paused' ? 'danger' : 'info'}>
                              {actLabel}
                            </Tag>
                          )}
                        </div>
                        {ag.roleSummary && (
                          <span style={{ color: 'var(--dsw-color-text-secondary)', fontSize: '11px' }}>{ag.roleSummary}</span>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </aside>
  )
}
