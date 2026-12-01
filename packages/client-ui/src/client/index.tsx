import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { DEFAULT_GENERAL_CHANNEL_ID, type MessageId } from 'openpals-protocol'
import { ChannelView } from './components/ChannelView.js'
import { EmptyState } from './components/EmptyState.js'
import { MemberPanel } from './components/MemberPanel.js'
import { RoomHeader } from './components/RoomHeader.js'
import { RoomRail } from './components/RoomRail.js'
import { RoomSidebar } from './components/RoomSidebar.js'
import { TaskBoard } from './components/TaskBoard.js'
import { ThreadPane } from './components/ThreadPane.js'
import { RoomDialogs } from './dialogs/RoomDialogs.js'
import { en, zh, type MultiplayerLocaleKey } from './i18n.js'
import { ClientRoomModel, type ClientRoomUiSnapshot } from './model.js'
import { suggestAgentHandle } from './dialogs/BindAgentDialog.js'

export { ClientRoomModel, suggestAgentHandle, type ClientRoomUiSnapshot, type MultiplayerLocaleKey }

interface UiWorkspaceBridge {
  openSession(sessionId: string): void
  pickDirectory?(): Promise<string | null>
}

const NS = 'multiplayer'
const PANEL_ID = 'multiplayer' as MainPanelId

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    multiplayer: MultiplayerLocaleKey
  }
}

function MultiplayerSidebarIcon({ size }: PropsRuntime<'sidebar.panellist'>) {
  return (
    <svg data-testid="multiplayer-sidebar-icon" width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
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

function MultiplayerSidebarTrailing({ useRoomState }: TrailingProps) {
  const count = useRoomState(s => s.totalMentions)
  if (count <= 0) return null
  return <span data-testid="multiplayer-unread-badge">{count}</span>
}

interface WorkspaceInjected {
  readonly hooks: { readonly roomState: HostObservable<ClientRoomUiSnapshot> }
  readonly model: ClientRoomModel
  readonly getUiWorkspace: () => UiWorkspaceBridge | undefined
}

type WorkspaceProps = PropsRuntime<'main'> & InjectFace<WorkspaceInjected> & PropsLocale<'multiplayer'>

function RoomWorkspacePage({ useRoomState, model, getUiWorkspace, t }: WorkspaceProps) {
  const state = useRoomState(s => s)
  const uiWorkspace = getUiWorkspace()
  const activeSummary = state.rooms.find(r => r.roomId === state.activeRoomId)
  const activeRoom = state.activeRoom
  const online = activeSummary?.connection === 'hosting' || activeSummary?.connection === 'connected'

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

  const handleStartReplyThread = (rootMessageId: MessageId) => {
    const existing = activeRoom?.threads.find(th => th.rootMessageId === rootMessageId)
    if (existing) {
      model.selectThread(existing.threadId)
      return
    }
    model.startDraftThread(rootMessageId)
  }

  return (
    <div
      data-testid="multiplayer-workspace-page"
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        color: 'var(--dsw-color-text-primary)',
        background: 'var(--dsw-color-bg-primary)',
        overflow: 'hidden',
      }}
    >
      {state.lastError && (
        <div
          data-testid="multiplayer-error-banner"
          style={{
            padding: '6px 16px',
            background: 'var(--dsw-color-bg-secondary)',
            borderBottom: '1px solid var(--dsw-color-border-subtle)',
            color: 'var(--dsw-color-text-danger, #dc2626)',
            fontSize: '12px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <span>{state.lastError}</span>
          <Button size="sm" variant="ghost" onClick={() => model.clearError()}>
            {t('dismissErrorBtn')}
          </Button>
        </div>
      )}

      <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
        <RoomRail
          rooms={state.rooms}
          activeRoomId={state.activeRoomId}
          onSelectRoom={id => model.selectRoom(id)}
          onOpenHost={() => model.openDialog({ kind: 'host' })}
          onOpenJoin={() => model.openDialog({ kind: 'join' })}
          t={t}
        />

        {!activeSummary || !activeRoom ? (
          <EmptyState
            onOpenHost={() => model.openDialog({ kind: 'host' })}
            onOpenQuickTunnelHost={() =>
              model.openDialog({
                kind: 'host',
                initialMode: 'tunnel',
                initialName: t('defaultQuickRoomName'),
              })}
            onOpenJoin={() => model.openDialog({ kind: 'join' })}
            t={t}
          />
        ) : (
          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
            <RoomHeader
              summary={activeSummary}
              inspectorTab={state.inspectorTab}
              onOpenInvite={() => model.openDialog({ kind: 'invite', roomId: activeSummary.roomId })}
              onOpenPairing={() => model.openDialog({ kind: 'pairing', roomId: activeSummary.roomId })}
              onLeaveOrStop={() => void model.leaveOrStopRoom(activeSummary.roomId)}
              onResumeHosting={() => void model.resumeHostingRoom(activeSummary)}
              onToggleInspector={tab => model.setInspectorTab(tab)}
              t={t}
            />

            <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
              <RoomSidebar
                roomId={activeSummary.roomId}
                room={activeRoom}
                activeChannelId={channelId}
                bindings={state.bindings}
                online={online}
                onSelectChannel={cid => model.selectChannel(cid)}
                onCreateChannel={name => model.createChannel(name)}
                onOpenBindAgent={() => model.openDialog({ kind: 'bind_agent', roomId: activeSummary.roomId })}
                onUnbindAgent={actorId => void model.unbindAgent(activeSummary.roomId, actorId)}
                onOpenAgentSession={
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

              <ChannelView
                channelId={channelId}
                channelName={channelName}
                messages={channelMessages}
                threads={activeRoom.threads}
                actors={activeRoom.actors}
                activities={activeRoom.agentActivities}
                online={online}
                onSendMessage={bodyMd => model.sendMessage({ channelId, bodyMd })}
                onOpenThread={tid => model.selectThread(tid)}
                onStartReplyThread={handleStartReplyThread}
                t={t}
              />

              {(activeThread || draftRootMessage) && (
                <ThreadPane
                  thread={activeThread}
                  draftRootMessage={draftRootMessage}
                  messages={channelMessages}
                  actors={activeRoom.actors}
                  online={online}
                  onReply={bodyMd =>
                    activeThread
                      ? model.sendMessage({ channelId, threadId: activeThread.threadId, bodyMd })
                      : model.sendMessage({ channelId, replyToMessageId: draftRootMessage!.messageId, bodyMd })
                  }
                  onToggleStatus={activeThread ? next => model.setThreadStatus(activeThread.threadId, next) : undefined}
                  onClose={() => model.selectThread(null)}
                  t={t}
                />
              )}

              {state.inspectorTab === 'tasks' && (
                <TaskBoard
                  tasks={activeRoom.tasks}
                  taskDeps={activeRoom.taskDeps}
                  actors={activeRoom.actors}
                  online={online}
                  onCreateTask={input => model.createTask(input)}
                  onTransitionTask={(taskId, rev, tr) => model.transitionTask(taskId, rev, tr)}
                  onClose={() => model.setInspectorTab(null)}
                  t={t}
                />
              )}

              {state.inspectorTab === 'members' && (
                <MemberPanel
                  nodes={activeRoom.nodes}
                  actors={activeRoom.actors}
                  onlineNodeIds={activeRoom.onlineNodeIds}
                  activities={activeRoom.agentActivities}
                  localNodeId={state.localNodeId}
                  isCaptain={activeSummary.role === 'captain'}
                  online={online}
                  onKickNode={nodeId => model.kickNode(activeSummary.roomId, nodeId)}
                  onClose={() => model.setInspectorTab(null)}
                  t={t}
                />
              )}
            </div>
          </div>
        )}
      </div>

      <RoomDialogs
        dialog={state.dialog}
        rooms={state.rooms}
        localWorkspaces={state.localWorkspaces}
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
        boundWorkspacePaths={state.bindings.map(b => b.workspacePath)}
        onClose={() => model.closeDialog()}
        onHostRoom={input => model.hostRoom(input)}
        onJoinRoom={input => model.joinRoom(input)}
        onCreateInvite={roomId => model.createInvite(roomId)}
        onRevokeInvites={(roomId, rotatePsk) => model.revokeInvites(roomId, rotatePsk)}
        onDecidePairing={(roomId, nodeId, approve) => model.decidePairing(roomId, nodeId, approve)}
        onBindAgent={input => model.bindAgent(input)}
        onPickDirectory={uiWorkspace?.pickDirectory ? () => uiWorkspace.pickDirectory!() : undefined}
        t={t}
      />
    </div>
  )
}

export const inject = ['slots', 'locale', 'connection']

export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'multiplayer-ui: dictionaries')
  const t = ctx.locale.bind(NS)
  const connection = (ctx as ClientContext & { readonly connection: ConnectionHandle }).connection

  let uiWorkspaceRef: UiWorkspaceBridge | undefined
  const model = new ClientRoomModel(path => connection.openWebSocket(path))
  ctx.effect(() => () => model.dispose(), 'multiplayer-ui: ws model')

  ctx.inject(['uiWorkspace'], (wsCtx) => {
    uiWorkspaceRef = (wsCtx as unknown as { readonly uiWorkspace?: UiWorkspaceBridge }).uiWorkspace
    model.setUiWorkspaceAvailable(Boolean(uiWorkspaceRef))
    wsCtx.effect(() => () => {
      uiWorkspaceRef = undefined
      model.setUiWorkspaceAvailable(false)
    })
  })

  ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: 15,
    locale: NS,
    label: () => t('panel'),
  }, MultiplayerSidebarIcon)), 'multiplayer-ui: panellist icon')

  ctx.effect(() => ctx.slots.inject('sidebar.panellist.trailing', () => ctx.slots.register({
    name: 'sidebar.panellist.trailing',
    id: PANEL_ID,
    inject: (): TrailingInjected => ({ hooks: { roomState: model.observable } }),
  }, MultiplayerSidebarTrailing)), 'multiplayer-ui: panellist badge')

  ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_ID,
    locale: NS,
    inject: (): WorkspaceInjected => ({
      hooks: { roomState: model.observable },
      model,
      getUiWorkspace: () => uiWorkspaceRef,
    }),
  }, RoomWorkspacePage)), 'multiplayer-ui: main page')
}
