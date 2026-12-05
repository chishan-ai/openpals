import { useEffect, useMemo, useState } from 'react'
import { Button, StateDot, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ActorId,
  ActorView,
  AgentActivityState,
  AgentAvatarSpec,
  AgentDetailPayload,
  AgentPresetOption,
  AgentSecurityMode,
  ApprovalDecision,
  ChannelId,
  ChannelView,
  ExecutionDiffSummary,
  ExecutionRunView,
  ExecutionStreamEvent,
  LocalAgentBinding,
  LocalRepoMount,
  LocalSkillSource,
  MemoryDocView,
  MessageView,
  NodeId,
  PendingApprovalView,
  RepoKey,
  RoomId,
  SkillId,
  TaskId,
  TaskView,
  ThreadId,
} from 'openpals-protocol'
import type { OpenPalsLocaleKey } from '../i18n.js'
import type { AgentDetailTab } from '../model.js'
import { activityToDotState, formatHHMM, formatTokenCompact } from '../styles.js'
import { ExecutionDrawer } from './ExecutionDrawer.js'
import { MessageContent } from './MessageContent.js'

const AVATAR_PALETTE: ReadonlyArray<{ id: string; bg: string; fg: string; label: string }> = [
  { id: 'indigo', bg: 'var(--dsw-alias-state-business-tertiary, #e4edfd)', fg: 'var(--dsw-alias-state-business-primary, #4176e6)', label: 'Blue' },
  { id: 'emerald', bg: 'var(--dsw-alias-state-success-tertiary, #e6faed)', fg: 'var(--dsw-alias-state-success-primary, #16a34a)', label: 'Green' },
  { id: 'amber', bg: 'var(--dsw-alias-state-warn-tertiary, #fef5e7)', fg: 'var(--dsw-alias-state-warn-label, #d97706)', label: 'Amber' },
  { id: 'rose', bg: 'var(--dsw-alias-state-error-tertiary, #fee2e2)', fg: 'var(--dsw-alias-state-error-primary, #dc2626)', label: 'Rose' },
  { id: 'slate', bg: 'var(--dsw-alias-bg-module, #f1f3f6)', fg: 'var(--dsw-alias-label-primary, #0f1115)', label: 'Slate' },
]

function resolveAvatarColors(avatar?: AgentAvatarSpec, isOwner?: boolean): { bg: string; fg: string } {
  const key = avatar?.color ?? (isOwner ? 'indigo' : 'emerald')
  const match = AVATAR_PALETTE.find(p => p.id === key) ?? AVATAR_PALETTE[0]!
  return { bg: match.bg, fg: match.fg }
}

export function AgentDetailPage(props: {
  readonly roomId: RoomId
  readonly channelName: string
  readonly actor: ActorView
  readonly ownerActor?: ActorView
  readonly actors: readonly ActorView[]
  readonly channels: readonly ChannelView[]
  readonly tasks: readonly TaskView[]
  readonly memoryDocs: readonly MemoryDocView[]
  readonly messagesByChannel: Readonly<Record<string, readonly MessageView[]>>
  readonly onlineNodeIds: readonly NodeId[]
  readonly activity?: AgentActivityState
  readonly online: boolean
  readonly localBinding?: LocalAgentBinding
  readonly detail?: AgentDetailPayload
  readonly mounts: readonly LocalRepoMount[]
  readonly executions: readonly ExecutionRunView[]
  readonly pendingApprovals: readonly PendingApprovalView[]
  readonly selectedRunId: string | null
  readonly streamByRunId: Readonly<Record<string, readonly ExecutionStreamEvent[]>>
  readonly agentPresets: readonly AgentPresetOption[]
  readonly uiWorkspaceAvailable: boolean
  readonly activeTab: AgentDetailTab
  readonly onBack: () => void
  readonly onSelectTab: (tab: AgentDetailTab) => void
  readonly onMentionInChannel: (prefill: string) => void
  readonly onJumpToTask: (taskId: TaskId) => void
  readonly onJumpToMessage: (channelId: ChannelId, threadId?: ThreadId) => void
  readonly onOpenManageMounts: () => void
  readonly onLoadDetail: () => Promise<void>
  readonly onUpdateConfig: (patch: {
    displayName?: string
    roleSummary?: string
    capabilities?: string[]
    avatar?: AgentAvatarSpec | null
    starterPrompts?: string[]
    customInstructions?: string
    agentPreset?: string | null
    allowedRepoKeys?: RepoKey[] | null
    securityMode?: AgentSecurityMode
    dailyTokenLimit?: number | null
    enabledSkillIds?: SkillId[]
    publishedSkillIds?: SkillId[]
    disabledTools?: string[]
  }) => Promise<AgentDetailPayload>
  readonly onWriteMemory: (contentMd: string) => Promise<void>
  readonly onSetEnabled: (enabled: boolean) => Promise<void>
  readonly onUnbindAgent: () => Promise<void>
  readonly onSelectRun: (runId: string) => void
  readonly onDecideApproval: (approvalId: string, decision: ApprovalDecision) => Promise<void>
  readonly onStopTurn: (runId: string) => Promise<boolean>
  readonly onResetSession: (runId: string) => Promise<ExecutionRunView | undefined>
  readonly onCleanupWorktree: (runId: string, force?: boolean) => Promise<{ cleaned: boolean; dirty: boolean; reason?: string }>
  readonly onGetDiff: (runId: string) => Promise<ExecutionDiffSummary>
  readonly onEditMount: (mount: LocalRepoMount) => void
  readonly onRemoveMount: (repoKey: RepoKey) => Promise<boolean>
  readonly onOpenLegacySession?: (actorId: ActorId) => void
  readonly t: (k: OpenPalsLocaleKey) => string
}) {
  const isOwner = Boolean(props.localBinding)
  const isResident = props.actor.kind === 'resident_agent'
  const nodeOnline = props.online && (isResident || props.onlineNodeIds.includes(props.actor.nodeId))
  const effectiveTab: AgentDetailTab = !isOwner && (props.activeTab === 'activity' || props.activeTab === 'settings')
    ? 'overview'
    : props.activeTab

  const agentRuns = useMemo(
    () => props.executions.filter(r => r.actorId === props.actor.actorId),
    [props.executions, props.actor.actorId],
  )
  const agentApprovals = useMemo(
    () => props.pendingApprovals.filter(a => a.actorId === props.actor.actorId),
    [props.pendingApprovals, props.actor.actorId],
  )
  const activeRunningRun = agentRuns.find(r => r.status === 'running' || r.status === 'waiting_approval')

  const relatedTasks = useMemo(
    () =>
      props.tasks
        .filter(
          tk =>
            tk.status !== 'deleted'
            && (tk.ownerActorId === props.actor.actorId || tk.reviewerActorId === props.actor.actorId),
        )
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 8),
    [props.tasks, props.actor.actorId],
  )

  const recentMessages = useMemo(() => {
    const channelMap = new Map(props.channels.map(c => [c.channelId, c.name]))
    const list: Array<{ msg: MessageView; channelName: string }> = []
    for (const [cid, msgs] of Object.entries(props.messagesByChannel)) {
      const chName = channelMap.get(cid as ChannelId) ?? 'general'
      for (const m of msgs) {
        if (m.senderActorId === props.actor.actorId) {
          list.push({ msg: m, channelName: chName })
        }
      }
    }
    return list.sort((a, b) => b.msg.createdAt - a.msg.createdAt).slice(0, 5)
  }, [props.messagesByChannel, props.channels, props.actor.actorId])

  // Skills filter & preview state
  const [skillFilter, setSkillFilter] = useState<'all' | LocalSkillSource>('all')
  const [previewSkillId, setPreviewSkillId] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState(false)
  const [statusNotice, setStatusNotice] = useState<string | null>(null)
  const [errorNotice, setErrorNotice] = useState<string | null>(null)
  const [needsResetBanner, setNeedsResetBanner] = useState(false)

  // Memory editor state
  const [memoryEditing, setMemoryEditing] = useState(false)
  const [memoryDraft, setMemoryDraft] = useState(props.detail?.memoryContent ?? '')
  useEffect(() => {
    if (!memoryEditing && props.detail) {
      setMemoryDraft(props.detail.memoryContent)
    }
  }, [props.detail, memoryEditing])

  // Settings form state
  const [avatarColor, setAvatarColor] = useState(props.localBinding?.avatar?.color ?? props.actor.profile?.avatar?.color ?? 'indigo')
  const [displayName, setDisplayName] = useState(props.actor.displayName)
  const [roleSummary, setRoleSummary] = useState(props.actor.roleSummary)
  const [capabilitiesText, setCapabilitiesText] = useState(props.actor.capabilities.join(', '))
  const [promptsText, setPromptsText] = useState((props.actor.profile?.starterPrompts ?? props.localBinding?.starterPrompts ?? []).join('\n'))
  const [agentPreset, setAgentPreset] = useState(props.localBinding?.agentPreset ?? '')
  const [customInstructions, setCustomInstructions] = useState(props.localBinding?.customInstructions ?? '')
  const [securityMode, setSecurityMode] = useState<AgentSecurityMode>(props.localBinding?.securityMode ?? 'standard')
  const [repoScopeMode, setRepoScopeMode] = useState<'all' | 'none' | 'custom'>(
    props.localBinding?.allowedRepoKeys === undefined
      ? 'all'
      : props.localBinding.allowedRepoKeys.length === 0
        ? 'none'
        : 'custom',
  )
  const [selectedRepos, setSelectedRepos] = useState<RepoKey[]>(props.localBinding?.allowedRepoKeys ?? [])
  const [budgetText, setBudgetText] = useState(props.localBinding?.dailyTokenLimit ? String(props.localBinding.dailyTokenLimit) : '')

  useEffect(() => {
    setAvatarColor(props.localBinding?.avatar?.color ?? props.actor.profile?.avatar?.color ?? 'indigo')
    setDisplayName(props.actor.displayName)
    setRoleSummary(props.actor.roleSummary)
    setCapabilitiesText(props.actor.capabilities.join(', '))
    setPromptsText((props.actor.profile?.starterPrompts ?? props.localBinding?.starterPrompts ?? []).join('\n'))
    setAgentPreset(props.localBinding?.agentPreset ?? '')
    setCustomInstructions(props.localBinding?.customInstructions ?? '')
    setSecurityMode(props.localBinding?.securityMode ?? 'standard')
    setRepoScopeMode(
      props.localBinding?.allowedRepoKeys === undefined
        ? 'all'
        : props.localBinding.allowedRepoKeys.length === 0
          ? 'none'
          : 'custom',
    )
    setSelectedRepos(props.localBinding?.allowedRepoKeys ?? [])
    setBudgetText(props.localBinding?.dailyTokenLimit ? String(props.localBinding.dailyTokenLimit) : '')
    setNeedsResetBanner(false)
    setStatusNotice(null)
    setErrorNotice(null)
  }, [props.actor.actorId, props.localBinding?.actorId])

  useEffect(() => {
    if (isOwner && !props.detail) {
      void props.onLoadDetail().catch(() => {})
    }
  }, [isOwner, props.actor.actorId, props.detail, props.onLoadDetail])

  const phase = props.activity?.phase
  const phaseTone = phase === 'budget_paused'
    ? 'danger'
    : phase === 'waiting_local_approval'
      ? 'warning'
      : phase === 'thinking' || phase === 'running_tool'
        ? 'info'
        : 'neutral'
  const phaseLabel = phase === 'budget_paused'
    ? props.t('agentBudgetShort')
    : phase === 'waiting_local_approval'
      ? props.t('agentWaitingShort')
      : phase === 'thinking' || phase === 'running_tool'
        ? props.t('agentRunningShort')
        : props.t('agentIdleShort')

  const avatarSpec = props.localBinding?.avatar ?? props.actor.profile?.avatar
  const avatarColors = resolveAvatarColors(avatarSpec, isOwner)
  const avatarChar = (props.actor.handle.slice(0, 1) || 'A').toUpperCase()

  const starterPrompts = props.actor.profile?.starterPrompts ?? props.localBinding?.starterPrompts ?? []
  const publishedSkills = props.actor.profile?.publishedSkills ?? []
  const localSkills = props.detail?.skills ?? []
  const localTools = props.detail?.tools ?? []
  const enabledSkillCount = isOwner ? localSkills.filter(s => s.enabled).length : publishedSkills.length

  const usedToday = props.localBinding?.tokensUsedToday ?? 0
  const dailyCap = props.localBinding?.dailyTokenLimit
  const budgetPct = dailyCap ? Math.min(100, Math.round((usedToday / dailyCap) * 100)) : 0

  const handleToggleSkill = async (skillId: SkillId, nextEnabled: boolean) => {
    if (!props.detail) return
    setBusyAction(true)
    setStatusNotice(null)
    setErrorNotice(null)
    try {
      const nextEnabledIds = props.detail.skills
        .filter(s => (s.id === skillId ? nextEnabled : s.enabled))
        .map(s => s.id)
      const nextPublishedIds = props.detail.skills
        .filter(s => (s.id === skillId ? (nextEnabled && s.published) : (s.enabled && s.published)))
        .map(s => s.id)
      const updated = await props.onUpdateConfig({
        enabledSkillIds: nextEnabledIds,
        publishedSkillIds: nextPublishedIds,
      })
      if (updated.needsSessionReset) setNeedsResetBanner(true)
    } catch (err) {
      setErrorNotice(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyAction(false)
    }
  }

  const handleToggleSkillPublish = async (skillId: SkillId, nextPublished: boolean) => {
    if (!props.detail) return
    setBusyAction(true)
    setStatusNotice(null)
    setErrorNotice(null)
    try {
      const nextPublishedIds = props.detail.skills
        .filter(s => s.enabled && (s.id === skillId ? nextPublished : s.published))
        .map(s => s.id)
      await props.onUpdateConfig({ publishedSkillIds: nextPublishedIds })
    } catch (err) {
      setErrorNotice(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyAction(false)
    }
  }

  const handleToggleTool = async (toolName: string, nextEnabled: boolean) => {
    const curDisabled = new Set(props.localBinding?.disabledTools ?? [])
    if (nextEnabled) curDisabled.delete(toolName)
    else curDisabled.add(toolName)
    setBusyAction(true)
    setStatusNotice(null)
    setErrorNotice(null)
    try {
      const updated = await props.onUpdateConfig({ disabledTools: [...curDisabled] })
      if (updated.needsSessionReset) setNeedsResetBanner(true)
    } catch (err) {
      setErrorNotice(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyAction(false)
    }
  }

  const handleSaveMemory = async () => {
    setBusyAction(true)
    setStatusNotice(null)
    setErrorNotice(null)
    try {
      await props.onWriteMemory(memoryDraft)
      setMemoryEditing(false)
      setStatusNotice(props.t('agentDetailMemorySavedMsg'))
    } catch (err) {
      setErrorNotice(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyAction(false)
    }
  }

  const handleSaveSettings = async () => {
    setBusyAction(true)
    setStatusNotice(null)
    setErrorNotice(null)
    try {
      const parsedCaps = capabilitiesText
        .split(/[,，]/)
        .map(s => s.trim())
        .filter(Boolean)
        .slice(0, 32)
      const parsedPrompts = promptsText
        .split('\n')
        .map(s => s.trim())
        .filter(Boolean)
        .slice(0, 6)
      const parsedBudget = budgetText.trim() ? Number.parseInt(budgetText.trim(), 10) : null
      const allowedRepoKeys: RepoKey[] | null = repoScopeMode === 'all'
        ? null
        : repoScopeMode === 'none'
          ? []
          : selectedRepos

      const updated = await props.onUpdateConfig({
        displayName: displayName.trim() || props.actor.handle,
        roleSummary: roleSummary.trim(),
        capabilities: parsedCaps,
        avatar: { kind: 'initials', color: avatarColor },
        starterPrompts: parsedPrompts,
        customInstructions: customInstructions.trim(),
        agentPreset: agentPreset.trim() || null,
        allowedRepoKeys,
        securityMode,
        dailyTokenLimit: parsedBudget && Number.isFinite(parsedBudget) && parsedBudget > 0 ? parsedBudget : null,
      })
      setNeedsResetBanner(Boolean(updated.needsSessionReset))
      setStatusNotice(props.t('agentDetailConfigSavedMsg'))
    } catch (err) {
      setErrorNotice(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyAction(false)
    }
  }

  const securityModeLabel = (mode?: AgentSecurityMode): string => {
    if (mode === 'read_only') return props.t('agentDetailSecurityReadOnlyTitle')
    if (mode === 'strict') return props.t('agentDetailSecurityStrictTitle')
    return props.t('agentDetailSecurityStandardTitle')
  }

  const filteredSkills = localSkills.filter(s => skillFilter === 'all' || s.source === skillFilter)
  const tabs: Array<{ id: AgentDetailTab; label: string; count?: number }> = isOwner
    ? [
        { id: 'overview', label: props.t('agentDetailTabOverview') },
        { id: 'skills', label: props.t('agentDetailTabSkills'), count: enabledSkillCount },
        { id: 'memory', label: props.t('agentDetailTabMemory') },
        { id: 'activity', label: props.t('agentDetailTabActivity'), count: agentApprovals.length || agentRuns.length },
        { id: 'settings', label: props.t('agentDetailTabSettings') },
      ]
    : [
        { id: 'overview', label: props.t('agentDetailTabOverview') },
        { id: 'skills', label: props.t('agentDetailTabSkills'), count: publishedSkills.length },
        { id: 'memory', label: props.t('agentDetailTabMemory') },
      ]

  return (
    <div
      data-testid="agent-detail-page"
      style={{
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--dsw-alias-bg-base)',
      }}
    >
      {/* Top Breadcrumb & Quick Actions */}
      <div
        className="mp-hairline-b"
        style={{
          padding: '10px 20px',
          display: 'flex',
          alignItems: 'center',
          gap: '8px',
          flexShrink: 0,
        }}
      >
        <Button size="sm" variant="ghost" data-testid="agent-detail-back-btn" onClick={props.onBack}>
          {`${props.t('agentDetailBackPrefix')}${props.channelName}`}
        </Button>
        <div style={{ flex: 1 }} />
        <Button
          size="sm"
          variant="outline"
          data-testid="agent-detail-mention-btn"
          onClick={() => props.onMentionInChannel(`@${props.actor.handle} `)}
        >
          {props.t('agentDetailMentionBtn')}
        </Button>
        {isOwner && activeRunningRun && (
          <Button
            size="sm"
            variant="outline"
            data-testid="agent-detail-stop-btn"
            onClick={() => void props.onStopTurn(activeRunningRun.runId)}
          >
            {props.t('executionStopTurnBtn')}
          </Button>
        )}
      </div>

      {/* Hero Header + Pinned Approval Banner + Tabs */}
      <div
        className="mp-hairline-b"
        style={{
          padding: '18px 24px 0',
          display: 'flex',
          flexDirection: 'column',
          gap: '14px',
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
          <div
            style={{
              width: '48px',
              height: '48px',
              borderRadius: '14px',
              background: avatarColors.bg,
              color: avatarColors.fg,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: '18px',
              fontWeight: 600,
              flexShrink: 0,
            }}
          >
            {avatarChar}
          </div>
          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '4px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span className="mp-mono" style={{ fontSize: '16px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }}>
                @{props.actor.handle}
              </span>
              {props.actor.displayName && props.actor.displayName !== props.actor.handle && (
                <span style={{ fontSize: '14px', color: 'var(--dsw-alias-label-secondary)' }}>
                  {props.actor.displayName}
                </span>
              )}
              <Tag tone={isOwner ? 'info' : isResident ? 'neutral' : 'success'}>
                {isOwner
                  ? props.t('agentDetailMyBadge')
                  : isResident
                    ? props.t('agentDetailResidentBadge')
                    : props.t('agentDetailPeerBadge')}
              </Tag>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                <StateDot state={activityToDotState(phase, nodeOnline)} size={8} />
                <Tag tone={phaseTone}>{phaseLabel}</Tag>
              </span>
            </div>
            <div style={{ fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', lineHeight: '18px' }}>
              {props.actor.roleSummary || props.t('agentDetailNoRoleSummary')}
              {props.ownerActor ? ` · of @${props.ownerActor.handle}` : ''}
            </div>
          </div>
        </div>

        {/* Owner-Only Inline Approval Banner */}
        {isOwner && agentApprovals.length > 0 && (
          <div
            data-testid="agent-detail-approval-banner"
            style={{
              padding: '10px 14px',
              borderRadius: '10px',
              background: 'var(--dsw-alias-state-warn-tertiary, rgba(245, 158, 11, 0.08))',
              border: '1px solid var(--dsw-alias-state-warn-primary, #f59e0b)',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              flexWrap: 'wrap',
            }}
          >
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-state-warn-label, #d97706)' }}>
                {props.t('inlineApprovalTitle')} ({agentApprovals.length}) · {agentApprovals[0]!.toolName}
              </div>
              {agentApprovals[0]!.argsSummary && (
                <div className="mp-mono" style={{ fontSize: '11px', color: 'var(--dsw-alias-label-primary)', marginTop: '2px', wordBreak: 'break-all' }}>
                  {agentApprovals[0]!.argsSummary}
                </div>
              )}
            </div>
            <Button size="sm" onClick={() => void props.onDecideApproval(agentApprovals[0]!.approvalId, 'allow_once')}>
              {props.t('approveOnceBtn')}
            </Button>
            <Button size="sm" variant="outline" onClick={() => void props.onDecideApproval(agentApprovals[0]!.approvalId, 'allow_task')}>
              {props.t('approveTaskBtn')}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void props.onDecideApproval(agentApprovals[0]!.approvalId, 'deny')}>
              {props.t('denyBtn')}
            </Button>
          </div>
        )}

        {isOwner && needsResetBanner && agentRuns[0] && (
          <div
            style={{
              padding: '8px 12px',
              borderRadius: '10px',
              background: 'var(--dsw-alias-state-business-tertiary, rgba(65, 118, 230, 0.08))',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              fontSize: '12px',
              color: 'var(--dsw-alias-state-business-primary)',
            }}
          >
            <span style={{ flex: 1 }}>{props.t('agentDetailResetNeededMsg')}</span>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                void props.onResetSession(agentRuns[0]!.runId)
                setNeedsResetBanner(false)
              }}
            >
              {props.t('executionResetSessionBtn')}
            </Button>
          </div>
        )}

        {errorNotice && (
          <div
            data-testid="agent-detail-error-banner"
            style={{
              padding: '8px 12px',
              borderRadius: '8px',
              background: 'var(--mp-error-surface, rgba(236, 19, 19, 0.08))',
              color: 'var(--dsw-alias-state-error-primary)',
              fontSize: '12px',
            }}
          >
            {errorNotice}
          </div>
        )}

        {statusNotice && (
          <div style={{ fontSize: '12px', color: 'var(--dsw-alias-state-success-primary)' }}>
            {statusNotice}
          </div>
        )}

        {/* Tab Bar */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '20px' }}>
          {tabs.map((tb) => {
            const active = effectiveTab === tb.id
            return (
              <button
                key={tb.id}
                type="button"
                data-testid={`agent-detail-tab-${tb.id}`}
                onClick={() => props.onSelectTab(tb.id)}
                style={{
                  border: 'none',
                  background: 'transparent',
                  padding: '6px 0 10px',
                  cursor: 'pointer',
                  fontSize: '13px',
                  fontWeight: active ? 600 : 400,
                  color: active ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-label-secondary)',
                  borderBottom: active ? '2px solid var(--dsw-alias-state-business-primary)' : '2px solid transparent',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                }}
              >
                <span>{tb.label}</span>
                {tb.count !== undefined && tb.count > 0 && (
                  <span className="mp-mono" style={{ fontSize: '11px', opacity: 0.8 }}>
                    ({tb.count})
                  </span>
                )}
              </button>
            )
          })}
        </div>
      </div>

      {/* Tab Content Area */}
      <div
        className="mp-scroll"
        style={{
          flex: 1,
          minHeight: 0,
          padding: '20px 24px',
          display: 'flex',
          flexDirection: 'column',
          gap: '16px',
        }}
      >
        {/* ==================== TAB 1: OVERVIEW ==================== */}
        {effectiveTab === 'overview' && (
          <>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '16px' }}>
              {/* Left Card: Public Profile & Starter Prompts */}
              <div
                style={{
                  padding: '16px',
                  borderRadius: '14px',
                  background: 'var(--dsw-alias-bg-layer-1)',
                  border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                }}
              >
                <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }}>
                  {props.t('agentDetailCollabCardTitle')}
                </div>
                <div style={{ fontSize: '12px', lineHeight: '19px', color: 'var(--dsw-alias-label-secondary)' }}>
                  {props.actor.roleSummary || props.t('agentDetailNoRoleSummary')}
                </div>
                {(publishedSkills.length > 0 || props.actor.capabilities.length > 0) && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                    {publishedSkills.slice(0, 6).map(sk => (
                      <Tag key={sk.id} tone="info">{`skill: ${sk.name}`}</Tag>
                    ))}
                    {props.actor.capabilities.map(cap => (
                      <Tag key={cap} tone="neutral">{cap}</Tag>
                    ))}
                  </div>
                )}
                <div style={{ fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)', marginTop: '2px' }}>
                  {props.t('agentDetailStarterPromptsLabel')}
                </div>
                {starterPrompts.length === 0 ? (
                  <div style={{ fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)' }}>
                    {props.t('agentDetailNoStarterPrompts')}
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    {starterPrompts.map((p, idx) => (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => props.onMentionInChannel(`@${props.actor.handle} ${p}`)}
                        style={{
                          textAlign: 'left',
                          padding: '8px 10px',
                          borderRadius: '8px',
                          background: 'var(--dsw-alias-bg-base)',
                          border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)',
                          color: 'var(--dsw-alias-label-primary)',
                          fontSize: '12px',
                          cursor: 'pointer',
                        }}
                      >
                        ↗ {p}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Right Card: Owner Runtime & Sovereignty OR Teammate Isolation Shield */}
              {isOwner ? (
                <div
                  data-testid="agent-detail-owner-sovereignty-card"
                  style={{
                    padding: '16px',
                    borderRadius: '14px',
                    background: 'var(--dsw-alias-bg-layer-1)',
                    border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '10px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }}>
                      {props.t('agentDetailSovereigntyTitle')}
                    </span>
                    <span style={{ fontSize: '11px', color: 'var(--dsw-alias-state-business-primary)' }}>
                      {props.t('agentDetailOwnerOnlyHint')}
                    </span>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: '96px 1fr', rowGap: '8px', columnGap: '8px', fontSize: '12px' }}>
                    <span style={{ color: 'var(--dsw-alias-label-tertiary)' }}>{props.t('agentDetailSecurityModeLabel')}</span>
                    <span style={{ color: 'var(--dsw-alias-label-primary)', fontWeight: 500 }}>{securityModeLabel(props.localBinding?.securityMode)}</span>
                    <span style={{ color: 'var(--dsw-alias-label-tertiary)' }}>{props.t('agentDetailAllowedReposLabel')}</span>
                    <span className="mp-mono" style={{ color: 'var(--dsw-alias-label-primary)' }}>
                      {props.localBinding?.allowedRepoKeys === undefined
                        ? props.t('agentDetailAllReposLabel')
                        : props.localBinding.allowedRepoKeys.length === 0
                          ? props.t('discussionOnlyLabel')
                          : props.localBinding.allowedRepoKeys.join(', ')}
                    </span>
                    <span style={{ color: 'var(--dsw-alias-label-tertiary)' }}>{props.t('agentDetailActiveModelLabel')}</span>
                    <span style={{ color: 'var(--dsw-alias-label-primary)' }}>{props.detail?.activeModelLabel ?? 'DSH Default'}</span>
                    <span style={{ color: 'var(--dsw-alias-label-tertiary)' }}>{props.t('agentDetailActiveRunsLabel')}</span>
                    <span style={{ color: 'var(--dsw-alias-label-primary)' }}>{agentRuns.length}</span>
                  </div>
                  <div style={{ marginTop: '4px', display: 'flex', flexDirection: 'column', gap: '5px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px' }}>
                      <span style={{ color: 'var(--dsw-alias-label-tertiary)' }}>{props.t('agentDetailTokenBudgetLabel')}</span>
                      <span className="mp-mono" style={{ color: 'var(--dsw-alias-label-primary)' }}>
                        {dailyCap
                          ? `${formatTokenCompact(usedToday)} / ${formatTokenCompact(dailyCap)} (${budgetPct}%)`
                          : `${formatTokenCompact(usedToday)} tokens`}
                      </span>
                    </div>
                    {dailyCap && (
                      <div className="mp-progress-track">
                        <div className="mp-progress-fill" style={{ width: `${budgetPct}%`, background: 'var(--dsw-alias-state-business-primary)' }} />
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <div
                  data-testid="agent-detail-peer-shield-card"
                  style={{
                    padding: '16px',
                    borderRadius: '14px',
                    background: 'var(--dsw-alias-bg-module, var(--dsw-alias-bg-layer-1))',
                    border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '8px',
                  }}
                >
                  <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }}>
                    {props.t('agentDetailPeerShieldTitle')}
                  </div>
                  <div style={{ fontSize: '12px', lineHeight: '19px', color: 'var(--dsw-alias-label-secondary)' }}>
                    {props.t('agentDetailPeerShieldDesc')}
                  </div>
                </div>
              )}
            </div>

            {/* Bottom Activity Row: Tasks & Recent Messages */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '16px' }}>
              <div
                style={{
                  padding: '16px',
                  borderRadius: '14px',
                  background: 'var(--dsw-alias-bg-layer-1)',
                  border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                }}
              >
                <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }}>
                  {props.t('agentDetailTasksTitle')} ({relatedTasks.length})
                </div>
                {relatedTasks.length === 0 ? (
                  <div style={{ fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)' }}>
                    {props.t('agentDetailNoTasks')}
                  </div>
                ) : (
                  relatedTasks.map(tk => (
                    <button
                      key={tk.taskId}
                      type="button"
                      onClick={() => props.onJumpToTask(tk.taskId)}
                      style={{
                        textAlign: 'left',
                        padding: '10px 12px',
                        borderRadius: '10px',
                        background: 'var(--dsw-alias-bg-base)',
                        border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '4px',
                        cursor: 'pointer',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <span className="mp-mono" style={{ fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' }}>{tk.taskId}</span>
                        <Tag tone={tk.status === 'in_progress' ? 'warning' : tk.status === 'completed' ? 'success' : 'info'}>{tk.status}</Tag>
                      </div>
                      <div style={{ fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' }}>{tk.subject}</div>
                      {tk.gitRef.branch && (
                        <div className="mp-mono" style={{ fontSize: '11px', color: 'var(--dsw-alias-state-business-primary)' }}>
                          ⎇ {tk.gitRef.branch}
                        </div>
                      )}
                    </button>
                  ))
                )}
              </div>

              <div
                style={{
                  padding: '16px',
                  borderRadius: '14px',
                  background: 'var(--dsw-alias-bg-layer-1)',
                  border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                }}
              >
                <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }}>
                  {props.t('agentDetailRecentMsgsTitle')}
                </div>
                {recentMessages.length === 0 ? (
                  <div style={{ fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)' }}>
                    {props.t('agentDetailNoRecentMsgs')}
                  </div>
                ) : (
                  recentMessages.map(({ msg, channelName }) => (
                    <button
                      key={msg.messageId}
                      type="button"
                      onClick={() => props.onJumpToMessage(msg.channelId, msg.threadId)}
                      style={{
                        textAlign: 'left',
                        padding: '10px 12px',
                        borderRadius: '10px',
                        background: 'var(--dsw-alias-bg-base)',
                        border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '4px',
                        cursor: 'pointer',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11px' }}>
                        <span style={{ color: 'var(--dsw-alias-state-business-primary)', fontWeight: 500 }}>#{channelName}</span>
                        <span style={{ color: 'var(--dsw-alias-label-tertiary)' }}>{formatHHMM(msg.createdAt)}</span>
                      </div>
                      <div style={{ fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', lineHeight: '18px' }}>
                        {msg.bodyMd.slice(0, 140)}{msg.bodyMd.length > 140 ? '…' : ''}
                      </div>
                    </button>
                  ))
                )}
              </div>
            </div>
          </>
        )}

        {/* ==================== TAB 2: CAPABILITIES & SKILLS ==================== */}
        {effectiveTab === 'skills' && (
          <>
            {isOwner ? (
              <>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                  <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }}>
                    {props.t('agentDetailSkillsSectionTitle')} ({localSkills.length})
                  </div>
                  <div style={{ display: 'flex', gap: '6px' }}>
                    {(['all', 'agent_local', 'repo', 'global'] as const).map(f => (
                      <Button
                        key={f}
                        size="sm"
                        variant={skillFilter === f ? 'primary' : 'outline'}
                        onClick={() => setSkillFilter(f)}
                      >
                        {f === 'all'
                          ? props.t('agentDetailSkillFilterAll')
                          : f === 'agent_local'
                            ? props.t('agentDetailSkillFilterLocal')
                            : f === 'repo'
                              ? props.t('agentDetailSkillFilterRepo')
                              : props.t('agentDetailSkillFilterGlobal')}
                      </Button>
                    ))}
                  </div>
                </div>

                {filteredSkills.length === 0 ? (
                  <div
                    style={{
                      padding: '16px',
                      borderRadius: '12px',
                      background: 'var(--dsw-alias-bg-layer-1)',
                      fontSize: '12px',
                      color: 'var(--dsw-alias-label-tertiary)',
                    }}
                  >
                    {props.t('agentDetailSkillsEmpty')}
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    {filteredSkills.map((sk) => (
                      <div
                        key={sk.id}
                        data-testid={`agent-skill-row-${sk.id}`}
                        style={{
                          padding: '12px 14px',
                          borderRadius: '12px',
                          background: 'var(--dsw-alias-bg-layer-1)',
                          border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '8px',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <span className="mp-mono" style={{ fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }}>
                            {sk.id}
                          </span>
                          <Tag tone={sk.source === 'agent_local' ? 'success' : sk.source === 'repo' ? 'info' : 'neutral'}>
                            {sk.sourceLabel ?? sk.source}
                          </Tag>
                          <div style={{ flex: 1 }} />
                          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '12px', cursor: 'pointer' }}>
                            <input
                              type="checkbox"
                              checked={sk.enabled}
                              disabled={busyAction}
                              onChange={e => void handleToggleSkill(sk.id, e.target.checked)}
                            />
                            {props.t('agentDetailSkillEnabledToggle')}
                          </label>
                          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '12px', cursor: sk.enabled ? 'pointer' : 'not-allowed', opacity: sk.enabled ? 1 : 0.5 }}>
                            <input
                              type="checkbox"
                              checked={sk.published}
                              disabled={busyAction || !sk.enabled || !props.online}
                              onChange={e => void handleToggleSkillPublish(sk.id, e.target.checked)}
                            />
                            {props.t('agentDetailSkillPublishToggle')}
                          </label>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => setPreviewSkillId(prev => (prev === sk.id ? null : sk.id))}
                          >
                            {previewSkillId === sk.id ? props.t('agentDetailSkillHidePreviewBtn') : props.t('agentDetailSkillPreviewBtn')}
                          </Button>
                        </div>
                        {sk.description && (
                          <div style={{ fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' }}>
                            {sk.description}
                          </div>
                        )}
                        {previewSkillId === sk.id && sk.bodyPreview && (
                          <pre
                            className="mp-mono"
                            style={{
                              margin: 0,
                              padding: '10px',
                              borderRadius: '8px',
                              background: 'var(--dsw-alias-bg-base)',
                              border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)',
                              fontSize: '11px',
                              whiteSpace: 'pre-wrap',
                              maxHeight: '240px',
                              overflow: 'auto',
                            }}
                          >
                            {sk.bodyPreview}
                          </pre>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {/* Tools & MCP Restrictions */}
                <div
                  style={{
                    padding: '16px',
                    borderRadius: '14px',
                    background: 'var(--dsw-alias-bg-layer-1)',
                    border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '10px',
                  }}
                >
                  <div>
                    <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }}>
                      {props.t('agentDetailToolsSectionTitle')}
                    </div>
                    <div style={{ fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)', marginTop: '2px' }}>
                      {props.t('agentDetailToolsHint')}
                    </div>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    {localTools.map(tool => (
                      <div
                        key={tool.name}
                        style={{
                          padding: '8px 10px',
                          borderRadius: '8px',
                          background: 'var(--dsw-alias-bg-base)',
                          border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '8px',
                        }}
                      >
                        <span className="mp-mono" style={{ fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' }}>
                          {tool.name}
                        </span>
                        <Tag tone={tool.category === 'room' ? 'info' : tool.category === 'shell' ? 'warning' : 'neutral'}>
                          {tool.category}
                        </Tag>
                        <div style={{ flex: 1, fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {tool.description ?? ''}
                        </div>
                        {tool.locked ? (
                          <span style={{ fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' }}>
                            {props.t('agentDetailToolLockedLabel')}
                          </span>
                        ) : (
                          <input
                            type="checkbox"
                            checked={tool.enabled}
                            disabled={busyAction}
                            onChange={e => void handleToggleTool(tool.name, e.target.checked)}
                          />
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              </>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }}>
                  {props.t('agentDetailSkillsPeerTitle')} ({publishedSkills.length})
                </div>
                {publishedSkills.length === 0 ? (
                  <div style={{ fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)' }}>
                    {props.t('agentDetailSkillsPeerEmpty')}
                  </div>
                ) : (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '10px' }}>
                    {publishedSkills.map(sk => (
                      <div
                        key={sk.id}
                        style={{
                          padding: '12px 14px',
                          borderRadius: '12px',
                          background: 'var(--dsw-alias-bg-layer-1)',
                          border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '4px',
                        }}
                      >
                        <div className="mp-mono" style={{ fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }}>
                          {sk.name}
                        </div>
                        <div style={{ fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' }}>
                          {sk.description}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {/* ==================== TAB 3: MEMORY ==================== */}
        {effectiveTab === 'memory' && (
          <>
            {isOwner && (
              <div
                data-testid="agent-detail-local-memory-card"
                style={{
                  padding: '16px',
                  borderRadius: '14px',
                  background: 'var(--dsw-alias-bg-layer-1)',
                  border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }}>
                    {props.t('agentDetailMemoryLocalTitle')}
                  </span>
                  <Tag tone="neutral">
                    {`${((props.detail?.memoryBytes ?? 0) / 1024).toFixed(1)} / 16 KiB`}
                  </Tag>
                  <div style={{ flex: 1 }} />
                  <Button size="sm" variant="outline" onClick={() => setMemoryEditing(v => !v)}>
                    {memoryEditing ? props.t('agentDetailMemoryPreviewBtn') : props.t('agentDetailMemoryEditBtn')}
                  </Button>
                  {memoryEditing && (
                    <Button size="sm" data-testid="agent-memory-save-btn" disabled={busyAction} onClick={() => void handleSaveMemory()}>
                      {props.t('agentDetailMemorySaveBtn')}
                    </Button>
                  )}
                </div>
                <div style={{ fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' }}>
                  {props.t('agentDetailMemoryLocalHint')}
                </div>
                {memoryEditing ? (
                  <textarea
                    data-testid="agent-memory-textarea"
                    value={memoryDraft}
                    onChange={e => setMemoryDraft(e.target.value)}
                    rows={10}
                    style={{
                      width: '100%',
                      boxSizing: 'border-box',
                      padding: '10px',
                      borderRadius: '8px',
                      border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)',
                      background: 'var(--dsw-alias-bg-base)',
                      color: 'var(--dsw-alias-label-primary)',
                      fontFamily: 'var(--dsw-font-mono, monospace)',
                      fontSize: '12px',
                      lineHeight: '18px',
                    }}
                  />
                ) : (
                  <div
                    style={{
                      padding: '12px',
                      borderRadius: '8px',
                      background: 'var(--dsw-alias-bg-base)',
                      border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                      fontSize: '12px',
                    }}
                  >
                    {memoryDraft.trim() ? (
                      <MessageContent bodyMd={memoryDraft} />
                    ) : (
                      <span style={{ color: 'var(--dsw-alias-label-tertiary)' }}>
                        {props.t('agentDetailMemoryEmpty')}
                      </span>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Shared Room Memory Docs (Visible to all) */}
            <div
              style={{
                padding: '16px',
                borderRadius: '14px',
                background: 'var(--dsw-alias-bg-layer-1)',
                border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
              }}
            >
              <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }}>
                {props.t('agentDetailMemorySharedTitle')} ({props.memoryDocs.length})
              </div>
              {props.memoryDocs.length === 0 ? (
                <div style={{ fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)' }}>
                  {props.t('agentDetailMemorySharedEmpty')}
                </div>
              ) : (
                props.memoryDocs.map(doc => (
                  <div
                    key={doc.docSlug}
                    style={{
                      padding: '10px 12px',
                      borderRadius: '10px',
                      background: 'var(--dsw-alias-bg-base)',
                      border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '4px',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span style={{ fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }}>
                        {doc.title}
                      </span>
                      <span className="mp-mono" style={{ fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' }}>
                        {doc.docSlug}
                      </span>
                      {doc.pinnedInPrompt && (
                        <Tag tone="info">{props.t('agentDetailMemoryPinnedBadge')}</Tag>
                      )}
                    </div>
                    <div style={{ fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' }}>
                      {doc.contentMd.slice(0, 200)}{doc.contentMd.length > 200 ? '…' : ''}
                    </div>
                  </div>
                ))
              )}
            </div>
          </>
        )}

        {/* ==================== TAB 4: ACTIVITY & RUNS (OWNER ONLY) ==================== */}
        {effectiveTab === 'activity' && isOwner && (
          <div
            style={{
              flex: 1,
              minHeight: '420px',
              borderRadius: '14px',
              border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
              overflow: 'hidden',
              display: 'flex',
              flexDirection: 'column',
            }}
          >
            <ExecutionDrawer
              runs={agentRuns}
              mounts={props.mounts}
              approvals={agentApprovals}
              selectedRunId={
                agentRuns.some(r => r.runId === props.selectedRunId)
                  ? props.selectedRunId
                  : (agentRuns[0]?.runId ?? null)
              }
              streamByRunId={props.streamByRunId}
              onSelectRun={props.onSelectRun}
              onDecideApproval={props.onDecideApproval}
              onStopTurn={props.onStopTurn}
              onResetSession={props.onResetSession}
              onCleanupWorktree={props.onCleanupWorktree}
              onGetDiff={props.onGetDiff}
              onAddMount={props.onOpenManageMounts}
              onEditMount={props.onEditMount}
              onRemoveMount={props.onRemoveMount}
              onOpenLegacySession={props.onOpenLegacySession}
              t={props.t}
            />
          </div>
        )}

        {/* ==================== TAB 5: SETTINGS (OWNER ONLY) ==================== */}
        {effectiveTab === 'settings' && isOwner && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', maxWidth: '720px' }}>
            {/* 1. Identity & Public Profile */}
            <div
              style={{
                padding: '16px',
                borderRadius: '14px',
                background: 'var(--dsw-alias-bg-layer-1)',
                border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                display: 'flex',
                flexDirection: 'column',
                gap: '12px',
              }}
            >
              <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }}>
                {props.t('agentDetailSettingsIdentityTitle')}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span style={{ fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' }}>
                  {props.t('agentDetailSettingsAvatarColorLabel')}:
                </span>
                {AVATAR_PALETTE.map(p => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => setAvatarColor(p.id)}
                    style={{
                      width: '24px',
                      height: '24px',
                      borderRadius: '8px',
                      background: p.bg,
                      color: p.fg,
                      border: avatarColor === p.id ? `2px solid ${p.fg}` : '1px solid var(--dsw-alias-border-l2)',
                      fontSize: '11px',
                      fontWeight: 600,
                      cursor: 'pointer',
                    }}
                  >
                    {avatarChar}
                  </button>
                ))}
              </div>
              <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
                <span style={{ color: 'var(--dsw-alias-label-secondary)' }}>{props.t('agentDetailSettingsDisplayNameLabel')}</span>
                <input
                  type="text"
                  value={displayName}
                  onChange={e => setDisplayName(e.target.value)}
                  className="mp-input"
                />
              </label>
              <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
                <span style={{ color: 'var(--dsw-alias-label-secondary)' }}>{props.t('agentDetailSettingsRoleLabel')}</span>
                <input
                  type="text"
                  value={roleSummary}
                  onChange={e => setRoleSummary(e.target.value)}
                  className="mp-input"
                />
              </label>
              <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
                <span style={{ color: 'var(--dsw-alias-label-secondary)' }}>{props.t('agentDetailSettingsCapsLabel')}</span>
                <input
                  type="text"
                  value={capabilitiesText}
                  onChange={e => setCapabilitiesText(e.target.value)}
                  className="mp-input"
                />
              </label>
              <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
                <span style={{ color: 'var(--dsw-alias-label-secondary)' }}>{props.t('agentDetailSettingsPromptsLabel')}</span>
                <textarea
                  rows={3}
                  value={promptsText}
                  onChange={e => setPromptsText(e.target.value)}
                  className="mp-input"
                  style={{ resize: 'vertical' }}
                />
              </label>
            </div>

            {/* 2. Persona & Standing Instructions */}
            <div
              style={{
                padding: '16px',
                borderRadius: '14px',
                background: 'var(--dsw-alias-bg-layer-1)',
                border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                display: 'flex',
                flexDirection: 'column',
                gap: '12px',
              }}
            >
              <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }}>
                {props.t('agentDetailSettingsPersonaTitle')}
              </div>
              <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
                <span style={{ color: 'var(--dsw-alias-label-secondary)' }}>{props.t('agentDetailSettingsPresetLabel')}</span>
                <select
                  value={agentPreset}
                  onChange={e => setAgentPreset(e.target.value)}
                  className="mp-input"
                >
                  <option value="">Default</option>
                  {props.agentPresets.map(p => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </select>
              </label>
              <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' }}>
                <span style={{ color: 'var(--dsw-alias-label-secondary)' }}>
                  {props.t('agentDetailSettingsInstructionsLabel')} ({customInstructions.length} / 4000)
                </span>
                <textarea
                  rows={5}
                  maxLength={4000}
                  value={customInstructions}
                  placeholder={props.t('agentDetailSettingsInstructionsPlaceholder')}
                  onChange={e => setCustomInstructions(e.target.value)}
                  className="mp-input"
                  style={{ resize: 'vertical' }}
                />
              </label>
            </div>

            {/* 3. Repository Access Scope */}
            <div
              style={{
                padding: '16px',
                borderRadius: '14px',
                background: 'var(--dsw-alias-bg-layer-1)',
                border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }}>
                  {props.t('agentDetailSettingsReposTitle')}
                </span>
                <Button size="sm" variant="outline" onClick={props.onOpenManageMounts}>
                  {props.t('agentDetailSettingsManageMountsBtn')}
                </Button>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12px' }}>
                {(['all', 'none', 'custom'] as const).map(mode => (
                  <label key={mode} style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                    <input
                      type="radio"
                      name="repoScopeMode"
                      checked={repoScopeMode === mode}
                      onChange={() => setRepoScopeMode(mode)}
                    />
                    {mode === 'all'
                      ? props.t('agentDetailSettingsReposAll')
                      : mode === 'none'
                        ? props.t('agentDetailSettingsReposDiscussion')
                        : props.t('agentDetailSettingsReposCustom')}
                  </label>
                ))}
              </div>
              {repoScopeMode === 'custom' && props.mounts.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', paddingLeft: '18px' }}>
                  {props.mounts.map(m => {
                    const checked = selectedRepos.includes(m.repoKey)
                    return (
                      <label key={m.repoKey} style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '12px' }}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={e =>
                            setSelectedRepos(prev =>
                              e.target.checked ? [...prev, m.repoKey] : prev.filter(k => k !== m.repoKey),
                            )
                          }
                        />
                        <span className="mp-mono">{m.repoKey}</span>
                      </label>
                    )
                  })}
                </div>
              )}
            </div>

            {/* 4. Security Mode & Budget */}
            <div
              style={{
                padding: '16px',
                borderRadius: '14px',
                background: 'var(--dsw-alias-bg-layer-1)',
                border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
              }}
            >
              <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }}>
                {props.t('agentDetailSettingsSecurityTitle')}
              </div>
              {([
                ['read_only', props.t('agentDetailSecurityReadOnlyTitle'), props.t('agentDetailSecurityReadOnlyDesc')],
                ['standard', props.t('agentDetailSecurityStandardTitle'), props.t('agentDetailSecurityStandardDesc')],
                ['strict', props.t('agentDetailSecurityStrictTitle'), props.t('agentDetailSecurityStrictDesc')],
              ] as const).map(([mode, title, desc]) => {
                const selected = securityMode === mode
                return (
                  <button
                    key={mode}
                    type="button"
                    data-testid={`security-mode-${mode}`}
                    onClick={() => setSecurityMode(mode)}
                    style={{
                      textAlign: 'left',
                      padding: '10px 12px',
                      borderRadius: '10px',
                      background: selected ? 'var(--dsw-alias-state-business-tertiary, #e4edfd)' : 'var(--dsw-alias-bg-base)',
                      border: selected
                        ? '1px solid var(--dsw-alias-state-business-primary, #4176e6)'
                        : 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '3px',
                      cursor: 'pointer',
                    }}
                  >
                    <div style={{ fontSize: '12px', fontWeight: 600, color: selected ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-label-primary)' }}>
                      {selected ? '● ' : '○ '}{title}
                    </div>
                    <div style={{ fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' }}>{desc}</div>
                  </button>
                )
              })}
              <label style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px', marginTop: '4px' }}>
                <span style={{ color: 'var(--dsw-alias-label-secondary)' }}>{props.t('agentDetailSettingsBudgetLabel')}</span>
                <input
                  type="number"
                  min={1}
                  value={budgetText}
                  onChange={e => setBudgetText(e.target.value)}
                  className="mp-input"
                />
              </label>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <Button data-testid="agent-settings-save-btn" disabled={busyAction} onClick={() => void handleSaveSettings()}>
                {props.t('agentDetailSaveConfigBtn')}
              </Button>
            </div>

            {/* 5. Danger Zone */}
            <div
              style={{
                padding: '14px 16px',
                borderRadius: '14px',
                background: 'var(--dsw-alias-bg-layer-1)',
                border: '1px solid var(--dsw-alias-state-error-tertiary, rgba(236, 19, 19, 0.25))',
                display: 'flex',
                alignItems: 'center',
                gap: '10px',
                flexWrap: 'wrap',
              }}
            >
              <span style={{ fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-state-error-primary)' }}>
                {props.t('agentDetailDangerTitle')}
              </span>
              <div style={{ flex: 1 }} />
              <Button
                size="sm"
                variant="outline"
                disabled={busyAction || !props.online}
                onClick={async () => {
                  setBusyAction(true)
                  setErrorNotice(null)
                  try {
                    await props.onSetEnabled(!props.actor.enabled)
                  } catch (err) {
                    setErrorNotice(err instanceof Error ? err.message : String(err))
                  } finally {
                    setBusyAction(false)
                  }
                }}
              >
                {props.actor.enabled ? props.t('agentDetailDisableBtn') : props.t('agentDetailEnableBtn')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busyAction}
                onClick={async () => {
                  setBusyAction(true)
                  setErrorNotice(null)
                  try {
                    await props.onUnbindAgent()
                  } catch (err) {
                    setErrorNotice(err instanceof Error ? err.message : String(err))
                  } finally {
                    setBusyAction(false)
                  }
                }}
              >
                {props.t('agentDetailRemoveBtn')}
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
