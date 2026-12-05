import { useEffect, useState } from 'react'
import { StateDot, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ActorId,
  ActorView,
  AgentActivityState,
  LocalAgentBinding,
  NodeId,
  NodeView,
  RoomId,
} from 'openpals-protocol'
import type { OpenPalsLocaleKey } from '../i18n.js'
import {
  activityToDotState,
  computeBrowserPubKeyShortFp,
  formatShortFingerprint,
  formatTokenCompact,
} from '../styles.js'

export function MemberPanel(props: {
  readonly roomId: RoomId
  readonly nodes: readonly NodeView[]
  readonly actors: readonly ActorView[]
  readonly bindings: readonly LocalAgentBinding[]
  readonly onlineNodeIds: readonly NodeId[]
  readonly activities: readonly AgentActivityState[]
  readonly localNodeId: NodeId | null
  readonly isCaptain: boolean
  readonly online: boolean
  readonly activeAgentId?: ActorId | null
  readonly onKickNode: (nodeId: NodeId) => Promise<void>
  readonly onOpenAgentDetail?: (actorId: ActorId) => void
  readonly t: (k: OpenPalsLocaleKey) => string
}) {
  const [fpMap, setFpMap] = useState<Record<string, string>>({})
  const onlineSet = new Set(props.onlineNodeIds)
  const actMap = new Map(props.activities.map(a => [a.actorId, a]))
  const actorMap = new Map(props.actors.map(a => [a.actorId, a]))
  const roomBindingMap = new Map(
    props.bindings.filter(b => b.roomId === props.roomId).map(b => [b.actorId, b]),
  )

  const activeNodes = props.nodes.filter(n => n.status === 'active')
  const agentActors = props.actors.filter(a => a.enabled && a.kind !== 'human')

  useEffect(() => {
    let cancelled = false
    for (const node of activeNodes) {
      if (fpMap[node.nodeId]) continue
      void computeBrowserPubKeyShortFp(node.publicKeyB64).then((fp) => {
        if (!cancelled && fp) {
          setFpMap(prev => (prev[node.nodeId] ? prev : { ...prev, [node.nodeId]: fp }))
        }
      })
    }
    return () => {
      cancelled = true
    }
  }, [activeNodes, fpMap])

  return (
    <div
      data-testid="member-panel-pane"
      className="mp-scroll"
      style={{
        flex: 1,
        padding: '12px 14px',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
      }}
    >
      {/* Section 1: HUMAN PEERS */}
      <div
        style={{
          fontSize: '11px',
          fontWeight: 500,
          lineHeight: '16px',
          color: 'var(--dsw-alias-label-tertiary)',
        }}
      >
        {props.t('memberHumansSection')} ({activeNodes.length})
      </div>

      {activeNodes.map((node) => {
        const isOnline = props.online && onlineSet.has(node.nodeId)
        const isSelf = node.nodeId === props.localNodeId
        const nodeActors = props.actors.filter(a => a.nodeId === node.nodeId && a.enabled)
        const humanActor = nodeActors.find(a => a.kind === 'human')
        const mountedAgentCount = nodeActors.filter(a => a.kind !== 'human').length
        const shortFp = fpMap[node.nodeId] ?? formatShortFingerprint(node.nodeId)
        const roleTagLabel = node.role === 'captain'
          ? (isSelf ? `${props.t('roleCaptain')} · ${props.t('youBadge')}` : props.t('roleCaptain'))
          : (isSelf ? `${props.t('roleMember')} · ${props.t('youBadge')}` : props.t('roleMember'))

        return (
          <div
            key={node.nodeId}
            data-testid={`member-node-${node.nodeId}`}
            style={{
              padding: '10px',
              borderRadius: 'var(--dsw-radius-lg, 16px)',
              border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
              background: 'var(--dsw-alias-bg-layer-1)',
              display: 'flex',
              flexDirection: 'column',
              gap: '5px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
              <StateDot state={isOnline ? 'done' : 'idle'} size={8} />
              <span
                className="mp-mono"
                style={{ fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' }}
              >
                {humanActor ? `@${humanActor.handle}` : node.displayName}
              </span>
              <Tag tone={node.role === 'captain' ? 'success' : 'neutral'}>{roleTagLabel}</Tag>
              <div style={{ flex: 1 }} />

              {props.isCaptain && props.online && node.role !== 'captain' ? (
                <button
                  type="button"
                  className="mp-danger-outline-btn"
                  data-testid={`kick-node-btn-${node.nodeId}`}
                  onClick={() => void props.onKickNode(node.nodeId)}
                >
                  {props.t('kickMemberBtn')}
                </button>
              ) : isSelf ? (
                <span style={{ fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' }}>
                  {node.role === 'captain' ? props.t('memberLocalHostLabel') : props.t('memberLocalPeerLabel')}
                </span>
              ) : null}
            </div>

            <div
              className="mp-mono"
              style={{
                fontSize: '11px',
                lineHeight: '16px',
                color: 'var(--dsw-alias-label-secondary)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {shortFp} · {props.t('memberMountedAgentsPrefix')} {mountedAgentCount} {props.t('memberMountedAgentsSuffix')}
            </div>
          </div>
        )
      })}

      {/* Section 2: LOCAL & TEAMMATE PRIVATE AGENTS (Local Sovereignty Preserved) */}
      {agentActors.length > 0 && (
        <>
          <div
            style={{
              fontSize: '11px',
              fontWeight: 500,
              lineHeight: '16px',
              color: 'var(--dsw-alias-label-tertiary)',
              marginTop: '4px',
            }}
          >
            {props.t('memberAgentsSection')} ({agentActors.length})
          </div>

          {agentActors.map((ag) => {
            const act = actMap.get(ag.actorId)
            const owner = ag.ownerHumanActorId ? actorMap.get(ag.ownerHumanActorId) : undefined
            const nodeOnline = props.online && (ag.kind === 'resident_agent' || onlineSet.has(ag.nodeId))
            const localBinding = roomBindingMap.get(ag.actorId)

            const phaseTone = act?.phase === 'budget_paused'
              ? 'danger'
              : act?.phase === 'waiting_local_approval'
                ? 'warning'
                : act?.phase === 'thinking' || act?.phase === 'running_tool'
                  ? 'info'
                  : 'neutral'
            const phaseText = act?.phase === 'budget_paused'
              ? props.t('agentBudgetShort')
              : act?.phase === 'waiting_local_approval'
                ? props.t('agentWaitingShort')
                : act?.phase === 'thinking' || act?.phase === 'running_tool'
                  ? props.t('agentRunningShort')
                  : props.t('agentIdleShort')

            const usedToday = localBinding?.tokensUsedToday ?? 0
            const dailyCap = localBinding?.dailyTokenLimit
            const pct = dailyCap ? Math.min(100, Math.round((usedToday / dailyCap) * 100)) : 0
            const isOverCap = Boolean(dailyCap && usedToday >= dailyCap)

            const isSelectedAgent = props.activeAgentId === ag.actorId
            return (
              <div
                key={ag.actorId}
                data-testid={`member-agent-${ag.handle}`}
                onClick={() => props.onOpenAgentDetail?.(ag.actorId)}
                style={{
                  padding: '10px',
                  borderRadius: 'var(--dsw-radius-lg, 16px)',
                  cursor: props.onOpenAgentDetail ? 'pointer' : 'default',
                  border: isSelectedAgent
                    ? '1px solid var(--dsw-alias-state-business-primary)'
                    : 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                  background: isSelectedAgent
                    ? 'var(--dsw-alias-state-business-tertiary, rgba(65, 118, 230, 0.08))'
                    : 'var(--dsw-alias-bg-layer-1)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '6px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
                  <StateDot state={activityToDotState(act?.phase, nodeOnline)} size={8} />
                  <span
                    className="mp-mono"
                    style={{ fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' }}
                  >
                    @{ag.handle}
                  </span>
                  {owner && (
                    <span className="mp-mono" style={{ fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' }}>
                      of @{owner.handle}
                    </span>
                  )}
                  <div style={{ flex: 1 }} />
                  <Tag tone={phaseTone}>
                    {isOverCap ? `${phaseText} 100%` : phaseText}
                  </Tag>
                </div>

                {ag.roleSummary && (
                  <div style={{ fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)' }}>
                    {ag.roleSummary}
                  </div>
                )}

                {localBinding ? (
                  <>
                    <div
                      className="mp-mono"
                      style={{
                        fontSize: '11px',
                        lineHeight: '16px',
                        color: localBinding.sharedWorkspace
                          ? 'var(--dsw-alias-state-warn-label)'
                          : 'var(--dsw-alias-state-success-primary)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {localBinding.workspacePath
                        ? (localBinding.sharedWorkspace
                            ? `${props.t('memberSharedWorkspacePrefix')}${localBinding.workspacePath}`
                            : `${props.t('memberDedicatedWorktreePrefix')}${localBinding.workspacePath}`)
                        : props.t('discussionOnlyLabel')}
                    </div>

                    {dailyCap ? (
                      <>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '11px' }}>
                          <span style={{ color: 'var(--dsw-alias-label-tertiary)' }}>
                            {props.t('memberDailyBudgetLabel')}
                          </span>
                          <span
                            className="mp-mono"
                            style={{
                              color: isOverCap
                                ? 'var(--dsw-alias-state-error-primary)'
                                : 'var(--dsw-alias-state-business-primary)',
                            }}
                          >
                            {pct}% · {formatTokenCompact(usedToday)} / {formatTokenCompact(dailyCap)}
                          </span>
                        </div>
                        <div className="mp-progress-track">
                          <div
                            className="mp-progress-fill"
                            style={{
                              width: `${pct}%`,
                              background: isOverCap
                                ? 'var(--dsw-alias-state-error-primary)'
                                : 'var(--dsw-alias-state-business-primary)',
                            }}
                          />
                        </div>
                      </>
                    ) : (
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '11px' }}>
                        <span style={{ color: 'var(--dsw-alias-label-tertiary)' }}>
                          {props.t('memberDailyBudgetUnlimited')}
                        </span>
                        <span className="mp-mono" style={{ color: 'var(--dsw-alias-label-secondary)' }}>
                          {formatTokenCompact(usedToday)} tokens
                        </span>
                      </div>
                    )}
                  </>
                ) : (
                  <div style={{ fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary)' }}>
                    {props.t('memberRemoteSovereigntyHint')}
                  </div>
                )}
              </div>
            )
          })}
        </>
      )}
    </div>
  )
}
