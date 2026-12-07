import { useEffect, useRef, useState } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { ILayout, MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { DEFAULT_GENERAL_CHANNEL_ID, type MessageId, type TaskId } from 'openpals-protocol'
import { AgentDetailPage } from './components/AgentDetailPage.js'
import { ChannelView } from './components/ChannelView.js'
import { EmptyState } from './components/EmptyState.js'
import { ExecutionDrawer } from './components/ExecutionDrawer.js'
import { MemberPanel } from './components/MemberPanel.js'
import { RoomHeader } from './components/RoomHeader.js'
import { RoomSidebar } from './components/RoomSidebar.js'
import { TaskBoard } from './components/TaskBoard.js'
import { ThreadPane } from './components/ThreadPane.js'
import { RoomDialogs } from './dialogs/RoomDialogs.js'
import { en, formatUiError, zh, type OpenPalsLocaleKey } from './i18n.js'
import {
  clampDrawerWidth,
  CONTEXT_DRAWER_DEFAULT_WIDTH,
  CONTEXT_DRAWER_MAX_WIDTH,
  CONTEXT_DRAWER_MIN_WIDTH,
  detectHostSidebarState,
  loadSavedDrawerWidth,
  resolveLayoutTier,
  resolveSidebarWidth,
  saveDrawerWidth,
  type HostSidebarState,
  type LayoutTier,
} from './layout-utils.js'
import { ClientRoomModel, type ClientRoomUiSnapshot } from './model.js'
import { installCompanionSurfaces } from './companion.js'
import { suggestAgentHandle } from './dialogs/BindAgentDialog.js'
import { extractInviteUri, formatTeamInviteMessage, getSoloSandboxPreset } from './invite-share-utils.js'
import { installOpenPalsStyles } from './styles.js'

export {
  ClientRoomModel,
  clampDrawerWidth,
  CONTEXT_DRAWER_DEFAULT_WIDTH,
  CONTEXT_DRAWER_MAX_WIDTH,
  CONTEXT_DRAWER_MIN_WIDTH,
  extractInviteUri,
  formatTeamInviteMessage,
  formatUiError,
  getSoloSandboxPreset,
  resolveLayoutTier,
  resolveSidebarWidth,
  suggestAgentHandle,
  type ClientRoomUiSnapshot,
  type LayoutTier,
  type OpenPalsLocaleKey,
}

interface UiWorkspaceBridge {
  openSession(sessionId: string): void
  pickDirectory?(): Promise<string | null>
}

const NS = 'openpals'
const PANEL_ID = 'openpals' as MainPanelId

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    openpals: OpenPalsLocaleKey
  }
}

function OpenPalsSidebarIcon({ size }: PropsRuntime<'sidebar.panellist'>) {
  return (
    <svg data-testid="openpals-sidebar-icon" width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="5.5" cy="5.5" r="2.25" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="11" cy="6" r="1.85" stroke="currentColor" strokeWidth="1.3" />
      <path d="M2.2 13c0-1.9 1.5-3.3 3.3-3.3s3.3 1.4 3.3 3.3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <path d="M9.2 13c.2-1.4 1.2-2.5 2.6-2.5 1.1 0 2 .6 2.4 1.7" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  )
}

interface TrailingInjected {
  readonly hooks: { readonly roomState: HostObservable<ClientRoomUiSnapshot> }
}

type TrailingProps = PropsRuntime<'sidebar.panellist.trailing'> & InjectFace<TrailingInjected>

function OpenPalsSidebarTrailing({ useRoomState }: TrailingProps) {
  const count = useRoomState(s => s.totalMentions)
  if (count <= 0) return null
  return <span data-testid="openpals-unread-badge">{count}</span>
}

interface WorkspaceInjected {
  readonly hooks: { readonly roomState: HostObservable<ClientRoomUiSnapshot> }
  readonly model: ClientRoomModel
  readonly getUiWorkspace: () => UiWorkspaceBridge | undefined
  readonly getLayout: () => ILayout | undefined
}

type WorkspaceProps = PropsRuntime<'main'> & InjectFace<WorkspaceInjected> & PropsLocale<'openpals'>

function RoomWorkspacePage({ useRoomState, model, getUiWorkspace, getLayout, t }: WorkspaceProps) {
  const state = useRoomState(s => s)
  const [creatingTaskOpen, setCreatingTaskOpen] = useState(false)
  const [highlightedTaskId, setHighlightedTaskId] = useState<TaskId | null>(null)
  const [containerWidth, setContainerWidth] = useState<number>(() =>
    typeof window !== 'undefined' && Number.isFinite(window.innerWidth) ? window.innerWidth : 1440,
  )
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(true)
  const [drawerWidth, setDrawerWidth] = useState<number>(() => loadSavedDrawerWidth())
  const [draggingDrawer, setDraggingDrawer] = useState<boolean>(false)
  const [hostSidebar, setHostSidebar] = useState<HostSidebarState>({
    found: false,
    frameEl: null,
    collapsed: false,
    drawer: false,
  })

  const rootRef = useRef<HTMLDivElement | null>(null)
  const autoCollapsedRef = useRef<boolean>(false)
  const prevTierRef = useRef<LayoutTier | null>(null)
  const dragOriginRef = useRef<{ readonly startX: number; readonly startWidth: number } | null>(null)

  const uiWorkspace = getUiWorkspace()
  const activeSummary = state.rooms.find(r => r.roomId === state.activeRoomId)
  const activeRoom = state.activeRoom
  const inRoom = Boolean(activeSummary && activeRoom)
  const online = activeSummary?.connection === 'hosting' || activeSummary?.connection === 'connected'

  const tier = resolveLayoutTier(containerWidth)
  const sidebarIsOverlay = tier === 'narrow'
  const rightDrawerIsOverlay = tier !== 'wide'

  // Measure workspace container width via ResizeObserver for 3-tier responsive layout
  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const updateWidth = () => {
      const rect = el.getBoundingClientRect()
      if (rect.width > 0) setContainerWidth(Math.round(rect.width))
    }
    updateWidth()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => updateWidth())
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Observe DSH AppFrame sidebar collapsed/drawer attributes for macOS clearance & idempotent auto-collapse
  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const syncHostState = () => setHostSidebar(detectHostSidebarState(el))
    syncHostState()
    const detected = detectHostSidebarState(el)
    if (!detected.frameEl || typeof MutationObserver === 'undefined') return
    const mo = new MutationObserver(() => syncHostState())
    mo.observe(detected.frameEl, {
      attributes: true,
      attributeFilter: ['data-sidebar-collapsed', 'data-sidebar-drawer'],
    })
    return () => mo.disconnect()
  }, [inRoom])

  // Auto-collapse DSH host left sidebar once when entering a room (respecting manual reopen afterward)
  useEffect(() => {
    if (!inRoom) {
      autoCollapsedRef.current = false
      return
    }
    if (autoCollapsedRef.current) return
    autoCollapsedRef.current = true
    const layout = getLayout()
    if (!layout) return
    const detected = detectHostSidebarState(rootRef.current)
    if (detected.found && !detected.collapsed) {
      layout.toggleSidebar()
    }
  }, [inRoom, getLayout])

  // Apply responsive tier transitions (auto-collapse right drawer on < 1100px; overlay sidebar on < 800px)
  useEffect(() => {
    const prev = prevTierRef.current
    prevTierRef.current = tier
    if (prev === tier) return
    if (tier === 'narrow') {
      setSidebarOpen(false)
      model.setInspectorTab(null)
      model.selectThread(null)
    } else if (tier === 'medium') {
      if (prev === 'narrow') setSidebarOpen(true)
      model.setInspectorTab(null)
      model.selectThread(null)
    } else if (prev === 'narrow') {
      setSidebarOpen(true)
    }
  }, [tier, model])

  const activeChannel = activeRoom?.channels.find(c => c.channelId === state.activeChannelId)
  const channelId = activeChannel?.channelId ?? DEFAULT_GENERAL_CHANNEL_ID
  const channelName = activeChannel?.name ?? 'general'
  const channelMessages = activeRoom?.messagesByChannel[channelId] ?? []
  const activeThread = state.activeThreadId
    ? activeRoom?.threads.find(th => th.threadId === state.activeThreadId)
    : undefined
  const draftRootMessage = !activeThread && state.draftThreadRootMessageId
    ? channelMessages.find(m => m.messageId === state.draftThreadRootMessageId)
    : undefined
  const threadPaneOpen = Boolean(activeThread || draftRootMessage)
  const rightDrawerOpen = threadPaneOpen || state.inspectorTab !== null
  const hasOverlayBackdrop = (sidebarIsOverlay && sidebarOpen) || (rightDrawerIsOverlay && rightDrawerOpen)

  // Dismiss overlay drawers with Escape
  useEffect(() => {
    if (!hasOverlayBackdrop) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (sidebarIsOverlay && sidebarOpen) setSidebarOpen(false)
      if (rightDrawerIsOverlay && rightDrawerOpen) {
        model.setInspectorTab(null)
        model.selectThread(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [hasOverlayBackdrop, sidebarIsOverlay, sidebarOpen, rightDrawerIsOverlay, rightDrawerOpen, model])

  const sidebarWidth = resolveSidebarWidth(tier)
  const inlineSidebarWidth = sidebarOpen && !sidebarIsOverlay ? sidebarWidth : 0
  const effectiveDrawerWidth = rightDrawerIsOverlay
    ? Math.min(clampDrawerWidth(drawerWidth), Math.max(CONTEXT_DRAWER_MIN_WIDTH, Math.floor(containerWidth * 0.88)))
    : clampDrawerWidth(drawerWidth, containerWidth, inlineSidebarWidth)
  const hostNeedsClearance = hostSidebar.found && (hostSidebar.collapsed || hostSidebar.drawer)

  const lastInspectorLabel =
    state.lastInspectorTab === 'members'
      ? t('inspectorToggleMembers')
      : state.lastInspectorTab === 'execution'
        ? t('inspectorToggleExecution')
        : t('inspectorToggleTasks')

  const handleDrawerResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || rightDrawerIsOverlay) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    dragOriginRef.current = { startX: e.clientX, startWidth: effectiveDrawerWidth }
    setDraggingDrawer(true)
  }

  const handleDrawerResizePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current
    if (!origin) return
    const next = clampDrawerWidth(origin.startWidth + (origin.startX - e.clientX), containerWidth, inlineSidebarWidth)
    setDrawerWidth(next)
  }

  const handleDrawerResizePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current
    if (!origin) return
    dragOriginRef.current = null
    setDraggingDrawer(false)
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
    const finalW = clampDrawerWidth(origin.startWidth + (origin.startX - e.clientX), containerWidth, inlineSidebarWidth)
    setDrawerWidth(finalW)
    saveDrawerWidth(finalW)
  }

  const handleDrawerResizeDoubleClick = () => {
    setDrawerWidth(CONTEXT_DRAWER_DEFAULT_WIDTH)
    saveDrawerWidth(CONTEXT_DRAWER_DEFAULT_WIDTH)
  }

  const handleStartReplyThread = (rootMessageId: MessageId) => {
    const existing = activeRoom?.threads.find(th => th.rootMessageId === rootMessageId)
    if (existing) {
      model.selectThread(existing.threadId)
      return
    }
    model.startDraftThread(rootMessageId)
  }

  const handleSelectTaskFromMessage = (taskId: TaskId) => {
    model.openInspectorTab('tasks')
    setHighlightedTaskId(taskId)
  }

  const inspectorTaskCount = activeRoom?.tasks.filter(tk => tk.status !== 'deleted').length ?? 0
  const inspectorMemberCount = activeRoom?.actors.filter(a => a.enabled).length ?? 0
  const roomExecutions = activeSummary
    ? state.executions.filter(e => e.roomId === activeSummary.roomId)
    : []
  const roomMounts = activeSummary
    ? state.mounts.filter(m => m.roomId === activeSummary.roomId)
    : []
  const roomApprovals = activeSummary
    ? state.pendingApprovals.filter(a => a.roomId === activeSummary.roomId)
    : []

  const handleInspectLocalAgent = (actorId: string) => {
    const matching = roomExecutions.filter(e => e.actorId === actorId)
    const target =
      matching.find(e => e.status === 'waiting_approval') ??
      matching.find(e => e.status === 'running') ??
      matching[0]
    if (target) {
      model.selectExecutionRun(target.runId, false)
    }
    model.openAgentDetail(actorId as typeof state.activeAgentId & string, 'activity')
  }

  const activeDetailActor = state.activeAgentId
    ? activeRoom?.actors.find(a => a.actorId === state.activeAgentId)
    : undefined
  const activeDetailOwner = activeDetailActor?.ownerHumanActorId
    ? activeRoom?.actors.find(a => a.actorId === activeDetailActor.ownerHumanActorId)
    : undefined
  const activeDetailBinding = activeSummary && activeDetailActor
    ? state.bindings.find(b => b.roomId === activeSummary.roomId && b.actorId === activeDetailActor.actorId)
    : undefined
  const activeDetailPayload = activeSummary && activeDetailActor
    ? state.agentDetailByKey[`${activeSummary.roomId}::${activeDetailActor.actorId}`]
    : undefined

  return (
    <div
      ref={rootRef}
      data-testid="openpals-workspace-page"
      data-layout-tier={tier}
      className="mp-root"
    >
      {state.lastError && !state.dialog && (
        <div
          data-testid="openpals-error-banner"
          className="mp-hairline-b"
          style={{
            padding: '8px 16px',
            background: 'var(--mp-error-surface)',
            color: 'var(--dsw-alias-state-error-primary)',
            fontSize: '12px',
            lineHeight: 1.5,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            flexShrink: 0,
          }}
        >
          <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-word' }}>
            {formatUiError(state.lastError, t)}
          </span>
          <Button
            size="sm"
            variant="ghost"
            style={{ flexShrink: 0, whiteSpace: 'nowrap' }}
            onClick={() => model.clearError()}
          >
            {t('dismissErrorBtn')}
          </Button>
        </div>
      )}

      {!activeSummary || !activeRoom ? (
        <EmptyState
          rooms={state.rooms}
          onSelectRoom={id => model.selectRoom(id)}
          onOpenHost={() => model.openDialog({ kind: 'host' })}
          onOpenJoin={() => model.openDialog({ kind: 'join' })}
          onLaunchSoloSandbox={() => model.launchSoloSandboxRoom(t('localeCode') === 'en' ? 'en' : 'zh')}
          t={t}
        />
      ) : (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', position: 'relative', overflow: 'hidden' }}>
          {/* Backdrop Scrim for Overlay Drawers (medium / narrow breakpoints) */}
          {hasOverlayBackdrop && (
            <div
              data-testid="drawer-backdrop"
              className="mp-drawer-backdrop"
              onClick={() => {
                if (sidebarIsOverlay && sidebarOpen) setSidebarOpen(false)
                if (rightDrawerIsOverlay && rightDrawerOpen) {
                  model.setInspectorTab(null)
                  model.selectThread(null)
                }
              }}
            />
          )}

          {/* Column 1: Collapsible Slim RoomSidebar (inline on wide/medium, overlay drawer on narrow) */}
          {sidebarOpen && (
            <RoomSidebar
              rooms={state.rooms}
              activeSummary={activeSummary}
              roomId={activeSummary.roomId}
              room={activeRoom}
              localNodeId={state.localNodeId}
              activeChannelId={channelId}
              activeAgentId={state.activeAgentId}
              channelUnread={state.channelUnreadByRoom[activeSummary.roomId] ?? {}}
              bindings={state.bindings}
              online={online}
              width={sidebarWidth}
              topClearance={hostNeedsClearance}
              isOverlay={sidebarIsOverlay}
              onCloseOverlay={sidebarIsOverlay ? () => setSidebarOpen(false) : undefined}
              onSelectRoom={id => {
                model.selectRoom(id)
                if (sidebarIsOverlay) setSidebarOpen(false)
              }}
              onOpenHost={() => model.openDialog({ kind: 'host' })}
              onOpenJoin={() => model.openDialog({ kind: 'join' })}
              onLeaveOrStop={() => void model.leaveOrStopRoom(activeSummary.roomId)}
              onSelectChannel={cid => {
                model.selectChannel(cid)
                if (sidebarIsOverlay) setSidebarOpen(false)
              }}
              onCreateChannel={name => model.createChannel(name)}
              onOpenBindAgent={() => model.openDialog({ kind: 'bind_agent', roomId: activeSummary.roomId })}
              onUnbindAgent={actorId => void model.unbindAgent(activeSummary.roomId, actorId)}
              onOpenAgentSession={actorId => {
                handleInspectLocalAgent(actorId)
                if (sidebarIsOverlay) setSidebarOpen(false)
              }}
              onOpenAgentDetail={actorId => {
                model.openAgentDetail(actorId, 'overview')
                if (sidebarIsOverlay) setSidebarOpen(false)
              }}
              t={t}
            />
          )}

          {/* Column 2: RoomMain (RoomHeader + ChannelView) */}
          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
            <RoomHeader
              summary={activeSummary}
              channelName={channelName}
              lastAppliedSeq={activeRoom.lastAppliedSeq}
              inspectorTab={state.inspectorTab}
              rightDrawerOpen={rightDrawerOpen}
              sidebarOpen={sidebarOpen}
              leadingClearance={hostNeedsClearance && (!sidebarOpen || sidebarIsOverlay)}
              narrow={tier === 'narrow'}
              taskCount={inspectorTaskCount}
              memberCount={inspectorMemberCount}
              approvalCount={roomApprovals.length}
              searchQuery={state.searchQuery}
              searchResults={state.searchResults}
              searchBusy={state.searchBusy}
              actors={activeRoom.actors}
              channels={activeRoom.channels}
              onToggleSidebar={() => setSidebarOpen(v => !v)}
              onSearch={q => model.searchMessages(q)}
              onClearSearch={() => model.clearSearch()}
              onJumpToMessage={(cid, tid) => {
                model.selectChannel(cid)
                if (tid) model.selectThread(tid)
              }}
              onOpenInvite={() => model.openDialog({ kind: 'invite', roomId: activeSummary.roomId })}
              onLeaveOrStop={() => void model.leaveOrStopRoom(activeSummary.roomId)}
              onResumeHosting={() => void model.resumeHostingRoom(activeSummary)}
              onOpenInspector={tab => model.openInspectorTab(tab)}
              t={t}
            />

            {/* Inline Local Sovereignty Approval Bar (zero jump back to personal DSH workspace) */}
            {roomApprovals.length > 0 && (
              <div
                data-testid="inline-approval-banner"
                className="mp-hairline-b"
                style={{
                  padding: '8px 16px',
                  background: 'var(--dsw-alias-state-warn-tertiary, rgba(245, 158, 11, 0.08))',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '10px',
                  flexWrap: 'wrap',
                  flexShrink: 0,
                }}
              >
                <span style={{ fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-state-warn-primary, #d97706)' }}>
                  {t('inlineApprovalTitle')} ({roomApprovals.length})
                </span>
                <span className="mp-mono" style={{ fontSize: '12px', color: 'var(--dsw-alias-label-primary)' }}>
                  @{roomApprovals[0]!.handle}
                  {roomApprovals[0]!.taskId ? ` · ${roomApprovals[0]!.taskId}` : ''}
                  {` · ${roomApprovals[0]!.toolName}`}
                </span>
                <div style={{ flex: 1 }} />
                <Button
                  size="sm"
                  data-testid="banner-approve-once-btn"
                  onClick={() => void model.decideApproval(roomApprovals[0]!.approvalId, 'allow_once')}
                >
                  {t('approveOnceBtn')}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="banner-approve-task-btn"
                  onClick={() => void model.decideApproval(roomApprovals[0]!.approvalId, 'allow_task')}
                >
                  {t('approveTaskBtn')}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  data-testid="banner-deny-btn"
                  onClick={() => void model.decideApproval(roomApprovals[0]!.approvalId, 'deny')}
                >
                  {t('denyBtn')}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => model.selectExecutionRun(roomApprovals[0]!.runId, true)}
                >
                  {t('viewExecutionBtn')}
                </Button>
              </div>
            )}

            {activeDetailActor ? (
              <AgentDetailPage
                roomId={activeSummary.roomId}
                channelName={channelName}
                actor={activeDetailActor}
                ownerActor={activeDetailOwner}
                actors={activeRoom.actors}
                channels={activeRoom.channels}
                tasks={activeRoom.tasks}
                memoryDocs={activeRoom.memoryDocs}
                messagesByChannel={activeRoom.messagesByChannel}
                onlineNodeIds={activeRoom.onlineNodeIds}
                activity={activeRoom.agentActivities.find(a => a.actorId === activeDetailActor.actorId)}
                online={online}
                localBinding={activeDetailBinding}
                detail={activeDetailPayload}
                mounts={roomMounts}
                executions={roomExecutions}
                pendingApprovals={roomApprovals}
                selectedRunId={state.selectedRunId}
                streamByRunId={state.streamByRunId}
                agentPresets={state.agentPresets}
                uiWorkspaceAvailable={state.uiWorkspaceAvailable}
                activeTab={state.activeAgentTab}
                onBack={() => model.closeAgentDetail()}
                onSelectTab={tab => model.selectAgentDetailTab(tab)}
                onMentionInChannel={prefill => model.prefillMentionInChannel(prefill)}
                onJumpToTask={(tid) => {
                  model.closeAgentDetail()
                  handleSelectTaskFromMessage(tid)
                }}
                onJumpToMessage={(cid, tid) => {
                  model.selectChannel(cid)
                  if (tid) model.selectThread(tid)
                }}
                onOpenManageMounts={() => model.openDialog({ kind: 'mount_repo', roomId: activeSummary.roomId })}
                onLoadDetail={async () => {
                  await model.loadAgentDetail(activeSummary.roomId, activeDetailActor.actorId)
                }}
                onUpdateConfig={patch => model.updateAgentConfig(activeSummary.roomId, activeDetailActor.actorId, patch)}
                onWriteMemory={async (contentMd) => {
                  await model.writeAgentMemory(activeSummary.roomId, activeDetailActor.actorId, contentMd)
                }}
                onSetEnabled={enabled => model.setAgentEnabled(activeDetailActor.actorId, enabled)}
                onUnbindAgent={async () => {
                  await model.unbindAgent(activeSummary.roomId, activeDetailActor.actorId)
                  model.closeAgentDetail()
                }}
                onSelectRun={runId => model.selectExecutionRun(runId, false)}
                onDecideApproval={(id, d) => model.decideApproval(id, d)}
                onStopTurn={runId => model.stopExecutionTurn(runId)}
                onResetSession={runId => model.resetExecutionSession(runId)}
                onCleanupWorktree={(runId, force) => model.cleanupExecutionWorktree(runId, force)}
                onGetDiff={runId => model.getExecutionDiff(runId)}
                onEditMount={mount => model.openDialog({ kind: 'mount_repo', roomId: activeSummary.roomId, editingMount: mount })}
                onRemoveMount={repoKey => model.removeRepoMount(activeSummary.roomId, repoKey)}
                onOpenLegacySession={
                  uiWorkspace
                    ? (actorId) => {
                        void model.ensureAgentSession(activeSummary.roomId, actorId).then((sid) => {
                          getUiWorkspace()?.openSession(sid)
                        })
                      }
                    : undefined
                }
                t={t}
              />
            ) : (
              <ChannelView
                channelId={channelId}
                channelName={channelName}
                captainNodeId={activeRoom.room?.captainNodeId}
                onlineNodeIds={activeRoom.onlineNodeIds}
                activeThreadId={state.activeThreadId}
                messages={channelMessages}
                threads={activeRoom.threads}
                tasks={activeRoom.tasks}
                actors={activeRoom.actors}
                activities={activeRoom.agentActivities}
                online={online}
                connecting={activeSummary.connection === 'connecting'}
                draftPrefill={state.channelDraftPrefill}
                onConsumeDraftPrefill={() => model.clearChannelDraftPrefill()}
                onSendMessage={(bodyMd, blocks) => model.sendMessage({ channelId, bodyMd, blocks })}
                onOpenThread={tid => model.selectThread(tid)}
                onStartReplyThread={handleStartReplyThread}
                onSelectTask={handleSelectTaskFromMessage}
                onOpenAgentDetail={actorId => model.openAgentDetail(actorId, 'overview')}
                onQuickNewTask={() => {
                  model.openInspectorTab('tasks')
                  setCreatingTaskOpen(true)
                }}
                t={t}
              />
            )}
          </div>

          {/* Column 3: Mutually Exclusive Resizable ContextDrawer (ThreadPane OR RoomInspector) */}
          {rightDrawerOpen && (
            <>
              {!rightDrawerIsOverlay && (
                <div
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={t('resizeDrawerLabel')}
                  title={t('resizeDrawerLabel')}
                  data-testid="drawer-resize-handle"
                  data-dragging={draggingDrawer ? 'true' : 'false'}
                  className="mp-drawer-resize-handle"
                  onPointerDown={handleDrawerResizePointerDown}
                  onPointerMove={handleDrawerResizePointerMove}
                  onPointerUp={handleDrawerResizePointerUp}
                  onPointerCancel={handleDrawerResizePointerUp}
                  onDoubleClick={handleDrawerResizeDoubleClick}
                />
              )}
              <aside
                data-testid={threadPaneOpen ? 'context-drawer-thread' : 'room-inspector'}
                data-overlay={rightDrawerIsOverlay ? 'true' : 'false'}
                className={`mp-hairline-l${rightDrawerIsOverlay ? ' mp-overlay-drawer-right' : ''}`}
                style={{
                  width: `${effectiveDrawerWidth}px`,
                  flexShrink: 0,
                  background: 'var(--dsw-alias-card-fill)',
                  display: 'flex',
                  flexDirection: 'column',
                  height: '100%',
                }}
              >
                {threadPaneOpen ? (
                  <ThreadPane
                    thread={activeThread}
                    draftRootMessage={draftRootMessage}
                    messages={channelMessages}
                    tasks={activeRoom.tasks}
                    activities={activeRoom.agentActivities}
                    actors={activeRoom.actors}
                    online={online}
                    backToInspectorLabel={lastInspectorLabel}
                    onBackToInspector={() => model.openInspectorTab(state.lastInspectorTab)}
                    onReply={(bodyMd, opts) =>
                      activeThread
                        ? model.sendMessage({
                            channelId,
                            threadId: activeThread.threadId,
                            bodyMd,
                            ...(opts?.suppressImplicitWake ? { suppressImplicitWake: true } : {}),
                          })
                        : model.sendMessage({
                            channelId,
                            replyToMessageId: draftRootMessage!.messageId,
                            bodyMd,
                            ...(opts?.suppressImplicitWake ? { suppressImplicitWake: true } : {}),
                          })
                    }
                    onToggleStatus={activeThread ? next => model.setThreadStatus(activeThread.threadId, next) : undefined}
                    onSelectTask={handleSelectTaskFromMessage}
                    onClose={() => model.selectThread(null)}
                    t={t}
                  />
                ) : (
                  <>
                    <div
                      className="mp-hairline-b"
                      style={{
                        height: '52px',
                        padding: '0 14px',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                        flexShrink: 0,
                      }}
                    >
                      <div role="tablist" className="mp-segmented-track">
                        <button
                          type="button"
                          role="tab"
                          aria-selected={state.inspectorTab === 'tasks'}
                          className="mp-segmented-item"
                          data-active={state.inspectorTab === 'tasks' ? 'true' : 'false'}
                          data-testid="toggle-tasks-btn"
                          onClick={() => model.openInspectorTab('tasks')}
                        >
                          {t('inspectorToggleTasks')}
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={state.inspectorTab === 'members'}
                          className="mp-segmented-item"
                          data-active={state.inspectorTab === 'members' ? 'true' : 'false'}
                          data-testid="toggle-members-btn"
                          onClick={() => model.openInspectorTab('members')}
                        >
                          {t('inspectorToggleMembers')}
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={state.inspectorTab === 'execution'}
                          className="mp-segmented-item"
                          data-active={state.inspectorTab === 'execution' ? 'true' : 'false'}
                          data-testid="toggle-execution-btn"
                          onClick={() => model.openInspectorTab('execution')}
                        >
                          {t('inspectorToggleExecution')}
                          {roomApprovals.length > 0 ? ` (${roomApprovals.length})` : ''}
                        </button>
                      </div>

                      <span
                        className="mp-mono"
                        style={{ fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' }}
                      >
                        {state.inspectorTab === 'tasks'
                          ? inspectorTaskCount
                          : state.inspectorTab === 'members'
                            ? inspectorMemberCount
                            : roomExecutions.length}
                      </span>

                      <div style={{ flex: 1 }} />

                      {state.inspectorTab === 'tasks' && online && (
                        <Button
                          size="sm"
                          variant="outline"
                          data-testid="task-new-toggle-btn"
                          onClick={() => setCreatingTaskOpen(v => !v)}
                        >
                          {t('newTaskBtn')}
                        </Button>
                      )}

                      <button
                        type="button"
                        className="mp-icon-close-btn"
                        data-testid="inspector-collapse-btn"
                        aria-label={t('closeDialogLabel')}
                        onClick={() => model.setInspectorTab(null)}
                      >
                        ×
                      </button>
                    </div>

                    {state.inspectorTab === 'tasks' ? (
                      <TaskBoard
                        tasks={activeRoom.tasks}
                        taskDeps={activeRoom.taskDeps}
                        actors={activeRoom.actors}
                        online={online}
                        creatingOpen={creatingTaskOpen}
                        highlightedTaskId={highlightedTaskId}
                        onSetCreatingOpen={setCreatingTaskOpen}
                        onCreateTask={input => model.createTask(input)}
                        onTransitionTask={(taskId, rev, tr) => model.transitionTask(taskId, rev, tr)}
                        t={t}
                      />
                    ) : state.inspectorTab === 'members' ? (
                      <MemberPanel
                        roomId={activeSummary.roomId}
                        nodes={activeRoom.nodes}
                        actors={activeRoom.actors}
                        bindings={state.bindings}
                        onlineNodeIds={activeRoom.onlineNodeIds}
                        activities={activeRoom.agentActivities}
                        localNodeId={state.localNodeId}
                        isCaptain={activeSummary.role === 'captain'}
                        online={online}
                        activeAgentId={state.activeAgentId}
                        onKickNode={nodeId => model.kickNode(activeSummary.roomId, nodeId)}
                        onOpenAgentDetail={actorId => model.openAgentDetail(actorId, 'overview')}
                        t={t}
                      />
                    ) : (
                      <ExecutionDrawer
                        runs={roomExecutions}
                        mounts={roomMounts}
                        approvals={roomApprovals}
                        selectedRunId={state.selectedRunId}
                        streamByRunId={state.streamByRunId}
                        onSelectRun={runId => model.selectExecutionRun(runId, true)}
                        onDecideApproval={(id, d) => model.decideApproval(id, d)}
                        onStopTurn={runId => model.stopExecutionTurn(runId)}
                        onResetSession={runId => model.resetExecutionSession(runId)}
                        onCleanupWorktree={(runId, force) => model.cleanupExecutionWorktree(runId, force)}
                        onGetDiff={runId => model.getExecutionDiff(runId)}
                        onAddMount={() => model.openDialog({ kind: 'mount_repo', roomId: activeSummary.roomId })}
                        onEditMount={mount => model.openDialog({ kind: 'mount_repo', roomId: activeSummary.roomId, editingMount: mount })}
                        onRemoveMount={repoKey => model.removeRepoMount(activeSummary.roomId, repoKey)}
                        onOpenLegacySession={
                          uiWorkspace
                            ? (actorId) => {
                                void model.ensureAgentSession(activeSummary.roomId, actorId).then((sid) => {
                                  getUiWorkspace()?.openSession(sid)
                                })
                              }
                            : undefined
                        }
                        t={t}
                      />
                    )}
                  </>
                )}
              </aside>
            </>
          )}
        </div>
      )}

      <RoomDialogs
        dialog={state.dialog}
        rooms={state.rooms}
        activeRoom={activeRoom}
        localWorkspaces={state.localWorkspaces}
        agentPresets={state.agentPresets}
        inviteStatusByRoom={state.inviteStatusByRoom}
        latestTicketByRoom={state.latestTicketByRoom}
        ownerHandle={model.findLocalHumanActor()?.handle}
        existingHandles={new Set([
          ...(activeRoom?.actors.filter(a => a.enabled).map(a => a.handle) ?? []),
          ...state.bindings.filter(b => b.roomId === state.activeRoomId).map(b => b.handle),
        ])}
        takenByOthersHandles={new Set(
          (activeRoom?.actors ?? [])
            .filter(a => a.enabled && (a.kind !== 'member_agent' || (state.localNodeId !== null && a.nodeId !== state.localNodeId)))
            .map(a => a.handle),
        )}
        roomMounts={roomMounts}
        existingRoomAgentCount={state.bindings.filter(b => b.roomId === state.activeRoomId).length}
        onClose={() => {
          model.clearError()
          model.closeDialog()
        }}
        onManageMounts={(roomId, editingMount) => {
          model.openDialog({ kind: 'mount_repo', roomId, ...(editingMount ? { editingMount } : {}) })
        }}
        onHostRoom={input => model.hostRoom(input)}
        onJoinRoom={input => model.joinRoom(input)}
        onCreateInvite={roomId => model.createInvite(roomId)}
        onRevokeInvites={(roomId, rotatePsk) => model.revokeInvites(roomId, rotatePsk)}
        onBindAgent={input => model.bindAgent(input)}
        onUpsertMount={input => model.upsertRepoMount(input)}
        onPickDirectory={uiWorkspace?.pickDirectory ? () => uiWorkspace.pickDirectory!() : undefined}
        t={t}
      />
    </div>
  )
}

export const inject = ['slots', 'locale', 'connection', 'sidebarRightTabs', 'sidebarRight']

export function apply(ctx: ClientContext): void {
  ctx.effect(() => installOpenPalsStyles(), 'openpals-ui: styles')
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'openpals-ui: dictionaries')
  const t = ctx.locale.bind(NS)
  const connection = (ctx as ClientContext & { readonly connection: ConnectionHandle }).connection

  let uiWorkspaceRef: UiWorkspaceBridge | undefined
  let layoutRef: ILayout | undefined
  const model = new ClientRoomModel(path => connection.openWebSocket(path))
  ctx.effect(() => () => model.dispose(), 'openpals-ui: ws model')

  installCompanionSurfaces(ctx, model, t)

  ctx.inject(['uiWorkspace'], (wsCtx) => {
    uiWorkspaceRef = (wsCtx as unknown as { readonly uiWorkspace?: UiWorkspaceBridge }).uiWorkspace
    model.setUiWorkspaceAvailable(Boolean(uiWorkspaceRef))
    wsCtx.effect(() => () => {
      uiWorkspaceRef = undefined
      model.setUiWorkspaceAvailable(false)
    })
  })

  ctx.inject(['layout'], (layoutCtx) => {
    layoutRef = (layoutCtx as unknown as { readonly layout?: ILayout }).layout
    layoutCtx.effect(() => () => {
      layoutRef = undefined
    })
  })

  ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: 15,
    locale: NS,
    label: () => t('panel'),
  }, OpenPalsSidebarIcon)), 'openpals-ui: panellist icon')

  ctx.effect(() => ctx.slots.inject('sidebar.panellist.trailing', () => ctx.slots.register({
    name: 'sidebar.panellist.trailing',
    id: PANEL_ID,
    inject: (): TrailingInjected => ({ hooks: { roomState: model.observable } }),
  }, OpenPalsSidebarTrailing)), 'openpals-ui: panellist badge')

  ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_ID,
    locale: NS,
    inject: (): WorkspaceInjected => ({
      hooks: { roomState: model.observable },
      model,
      getUiWorkspace: () => uiWorkspaceRef,
      getLayout: () => layoutRef,
    }),
  }, RoomWorkspacePage)), 'openpals-ui: main page')
}
