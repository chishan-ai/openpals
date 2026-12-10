import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ReactElement } from 'react'
import type { RoomId, ThreadId } from 'openpals-protocol'
import { ThreadPane } from './components/ThreadPane.js'
import type { ClientRoomModel, ClientRoomUiSnapshot } from './model.js'
import type { OpenPalsLocaleKey } from './i18n.js'
import { pickCompanionThread, resolveBindingForSession } from './companion-utils.js'

/** Stable identity of the tab type and its body seat (P2.4). */
export const ROOM_THREAD_TAB_ID = 'openpals-client-ui/room-thread'
/** Kind the page tab is opened by (`ctx.sidebarRight.openTab`). */
export const ROOM_THREAD_TAB_KIND = 'room-thread'

declare module '@deepseek-ai/dsh-client-ui-sidebar-right/client' {
  interface SidebarRightTabParamsMap {
    /** Which room (and optionally which thread) the companion tab shows for this Session. */
    'room-thread': { readonly roomId: RoomId; readonly threadId?: ThreadId }
  }
}

/**
 * Both Session-scoped seats below receive `sessionId` at runtime (the shipped
 * `ExpandButton` reads it from the same scope family). `ui-slots` declares the
 * member empty and the package that fills it (`dsh-client-ui-session`) is not a
 * dependency of `openpals-client-ui`, so it is declared here with the exact
 * shape the host supplies.
 */
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SessionStandardProps {
    readonly sessionId: string
  }
}

interface RoomHookInjected {
  readonly hooks: { readonly roomState: HostObservable<ClientRoomUiSnapshot> }
}

type CompanionTabProps = PropsRuntime<'sidebar.right.pane.tab'> & PropsLocale<'openpals'> & InjectFace<RoomHookInjected>
type HeaderActionProps = PropsRuntime<'conversation.session.header.utilities'> & PropsLocale<'openpals'> & InjectFace<RoomHookInjected>

function CompanionEmpty(props: {
  readonly title: string
  readonly description: string
  readonly actionLabel?: string
  readonly onAction?: () => void
}): ReactElement {
  return (
    <div
      data-testid="room-thread-empty"
      style={{
        flex: 1,
        minWidth: 0,
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: '10px',
        padding: '24px',
        textAlign: 'center',
        background: 'var(--dsw-alias-bg-layer-1)',
      }}
    >
      <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' }}>
        {props.title}
      </span>
      <span style={{ fontSize: '12.5px', lineHeight: '19px', color: 'var(--dsw-alias-label-tertiary)' }}>
        {props.description}
      </span>
      {props.actionLabel && props.onAction && (
        <Button size="sm" variant="outline" data-testid="room-thread-empty-action" onClick={props.onAction}>
          {props.actionLabel}
        </Button>
      )}
    </div>
  )
}

/** Read the optional thread hint carried by the tab's navigation parameters. */
function requestedThreadIdOf(params: unknown): ThreadId | null {
  if (!params || typeof params !== 'object') return null
  const candidate = (params as { threadId?: unknown }).threadId
  return typeof candidate === 'string' && candidate.length > 0 ? (candidate as ThreadId) : null
}

/**
 * Register the P2.4 surfaces: the `room-thread` tab type, its body, and the
 * Session-header entry that opens it. Every registration sits inside its own
 * `ctx.effect`, so it lives exactly as long as the plugin.
 */
export function installCompanionSurfaces(
  ctx: ClientContext,
  model: ClientRoomModel,
  t: (key: OpenPalsLocaleKey) => string,
): void {
  function RoomThreadTabBody({ sessionId, useRoomState, useTabInfo, t: translate }: CompanionTabProps): ReactElement {
    const tabInfo = useTabInfo()
    const binding = useRoomState(s => resolveBindingForSession(s.bindings, sessionId))
    const roomSummary = useRoomState(s => (binding ? s.rooms.find(r => r.roomId === binding.roomId) : undefined))
    const activeRoomId = useRoomState(s => s.activeRoomId)
    const activeRoom = useRoomState(s => (binding && s.activeRoomId === binding.roomId ? s.activeRoom : null))

    if (!binding) {
      return <CompanionEmpty title={translate('roomThreadUnboundTitle')} description={translate('roomThreadUnboundDesc')} />
    }

    if (activeRoomId !== binding.roomId) {
      return (
        <CompanionEmpty
          title={translate('roomThreadInactiveTitle')}
          description={translate('roomThreadInactiveDesc')}
          actionLabel={translate('roomThreadInactiveBtn')}
          onAction={() => model.selectRoom(binding.roomId)}
        />
      )
    }

    if (!activeRoom) {
      return <CompanionEmpty title={translate('roomThreadSyncingTitle')} description={translate('roomThreadSyncingDesc')} />
    }

    const thread = pickCompanionThread({
      threads: activeRoom.threads,
      tasks: activeRoom.tasks,
      ownerActorId: binding.actorId,
      requestedThreadId: requestedThreadIdOf(tabInfo.tab.navigation.params),
    })

    if (!thread) {
      return <CompanionEmpty title={translate('roomThreadEmptyTitle')} description={translate('roomThreadEmptyDesc')} />
    }

    const online = roomSummary?.connection === 'hosting' || roomSummary?.connection === 'connected'
    const messages = activeRoom.messagesByChannel[thread.channelId] ?? []

    return (
      <div style={{ height: '100%', display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        <ThreadPane
          thread={thread}
          messages={messages}
          tasks={activeRoom.tasks}
          activities={activeRoom.agentActivities}
          actors={activeRoom.actors}
          online={online}
          onReply={(bodyMd, opts) =>
            model.sendMessage({
              bodyMd,
              channelId: thread.channelId,
              threadId: thread.threadId,
              ...(opts?.suppressImplicitWake ? { suppressImplicitWake: true } : {}),
            })
          }
          onClose={() => tabInfo.tab.actions.close()}
          t={translate}
        />
      </div>
    )
  }

  function OpenRoomHeaderButton({ sessionId, useRoomState, t: translate }: HeaderActionProps): ReactElement | null {
    const binding = useRoomState(s => resolveBindingForSession(s.bindings, sessionId))
    if (!binding) return null
    return (
      <Button
        size="sm"
        variant="outline"
        data-testid="openpals-room-thread-btn"
        aria-label={translate('roomThreadBtnTooltip')}
        title={translate('roomThreadBtnTooltip')}
        onClick={() => {
          // Explicit user gesture: activate the room so the model starts syncing it, then open the tab.
          model.selectRoom(binding.roomId)
          ctx.sidebarRight.openTab(ROOM_THREAD_TAB_KIND, { params: { roomId: binding.roomId } })
        }}
      >
        {translate('roomThreadBtn')}
      </Button>
    )
  }

  ctx.effect(
    () =>
      ctx.sidebarRightTabs.register({
        id: ROOM_THREAD_TAB_ID,
        kind: ROOM_THREAD_TAB_KIND,
        title: () => t('roomThreadTabTitle'),
      }),
    'openpals-ui: room thread tab type',
  )

  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.right.pane.tab', () =>
        ctx.slots.register(
          {
            name: 'sidebar.right.pane.tab',
            key: ROOM_THREAD_TAB_ID,
            locale: 'openpals',
            inject: (): RoomHookInjected => ({ hooks: { roomState: model.observable } }),
          },
          RoomThreadTabBody,
        ),
      ),
    'openpals-ui: room thread tab body',
  )

  ctx.effect(
    () =>
      ctx.slots.inject('conversation.session.header.utilities', () =>
        ctx.slots.register(
          {
            name: 'conversation.session.header.utilities',
            id: 'openpals-client-ui/room-thread-header',
            order: 40,
            locale: 'openpals',
            inject: (): RoomHookInjected => ({ hooks: { roomState: model.observable } }),
          },
          OpenRoomHeaderButton,
        ),
      ),
    'openpals-ui: open-room header button',
  )
}
