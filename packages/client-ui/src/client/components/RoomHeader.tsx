import { useRef, useState } from 'react'
import {
  Button,
  IconSearchOutlineRegular,
  Input,
  MenuSurface,
  Pill,
  StateDot,
  useDismissOnOutsidePointer,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ActorView,
  ChannelId,
  ChannelView,
  LocalRoomSummary,
  MessageView,
  ThreadId,
} from 'openpals-protocol'
import type { OpenPalsLocaleKey } from '../i18n.js'
import { useImeCompositionGuard } from '../ime-utils.js'
import type { InspectorTab } from '../model.js'
import { connectionToDotState, formatHHMM } from '../styles.js'

function connectionLabelKey(
  conn: LocalRoomSummary['connection'],
  role: LocalRoomSummary['role'],
): OpenPalsLocaleKey {
  switch (conn) {
    case 'hosting':
      return 'statusHosting'
    case 'connected':
      return 'statusConnected'
    case 'connecting':
      return 'statusConnecting'
    case 'host_offline':
      return 'statusHostOffline'
    case 'idle':
      return role === 'captain' ? 'statusIdle' : 'statusDisconnected'
  }
}

export function RoomHeader(props: {
  readonly summary: LocalRoomSummary
  readonly channelName: string
  readonly lastAppliedSeq: number
  readonly inspectorTab: InspectorTab
  readonly searchQuery: string
  readonly searchResults: readonly MessageView[] | null
  readonly searchBusy: boolean
  readonly actors: readonly ActorView[]
  readonly channels: readonly ChannelView[]
  readonly onSearch: (query: string) => Promise<unknown>
  readonly onClearSearch: () => void
  readonly onJumpToMessage: (channelId: ChannelId, threadId?: ThreadId) => void
  readonly onOpenInvite: () => void
  readonly onLeaveOrStop: () => void
  readonly onResumeHosting?: () => void
  readonly onOpenInspector: (tab: 'tasks' | 'members') => void
  readonly t: (k: OpenPalsLocaleKey) => string
}) {
  const { summary, t } = props
  const [searchOpen, setSearchOpen] = useState(false)
  const [localQuery, setLocalQuery] = useState(props.searchQuery)
  const searchWrapRef = useRef<HTMLDivElement | null>(null)
  const searchIme = useImeCompositionGuard()
  useDismissOnOutsidePointer(searchWrapRef, searchOpen, setSearchOpen)

  const online = summary.connection === 'hosting' || summary.connection === 'connected'
  const statusPillText = online
    ? `${t(connectionLabelKey(summary.connection, summary.role))} · seq ${props.lastAppliedSeq}`
    : t(connectionLabelKey(summary.connection, summary.role))

  const actorMap = new Map(props.actors.map(a => [a.actorId, a]))
  const channelMap = new Map(props.channels.map(c => [c.channelId, c]))

  return (
    <header style={{ display: 'flex', flexDirection: 'column', flexShrink: 0 }}>
      <div
        data-testid="room-header"
        data-connection={summary.connection}
        className="mp-hairline-b"
        style={{
          height: '52px',
          padding: '0 18px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '10px',
          background: 'var(--dsw-alias-bg-base)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0, overflow: 'hidden' }}>
          <span
            className="mp-mono"
            data-testid="header-channel-name"
            style={{
              fontSize: '15px',
              fontWeight: 500,
              lineHeight: '22px',
              color: 'var(--dsw-alias-label-primary)',
              whiteSpace: 'nowrap',
              flexShrink: 0,
            }}
          >
            # {props.channelName}
          </span>

          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              height: '24px',
              padding: '0 10px',
              borderRadius: '999px',
              background: 'var(--dsw-alias-bg-module-platform)',
              color: 'var(--dsw-alias-label-secondary)',
              fontSize: '12px',
              lineHeight: '18px',
              minWidth: 0,
              overflow: 'hidden',
            }}
          >
            <StateDot state={connectionToDotState(summary.connection)} size={6} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{statusPillText}</span>
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
          {/* When Inspector is collapsed, surface re-open pills here so toggle-tasks-btn is always accessible */}
          {props.inspectorTab === null && (
            <>
              <Pill data-testid="toggle-tasks-btn" onClick={() => props.onOpenInspector('tasks')}>
                {t('inspectorToggleTasks')}
              </Pill>
              <Pill data-testid="toggle-members-btn" onClick={() => props.onOpenInspector('members')}>
                {t('inspectorToggleMembers')}
              </Pill>
            </>
          )}

          {/* Room Search Popover */}
          <div ref={searchWrapRef} style={{ position: 'relative' }}>
            <Button
              size="sm"
              variant="outline"
              data-testid="header-search-btn"
              icon={<IconSearchOutlineRegular size={14} />}
              onClick={() => setSearchOpen(v => !v)}
            >
              {t('searchBtn')}
            </Button>

            {searchOpen && (
              <MenuSurface
                data-testid="room-search-popover"
                className="mp-menu-popup"
                style={{
                  position: 'absolute',
                  top: 'calc(100% + 6px)',
                  right: 0,
                  width: '360px',
                  zIndex: 50,
                  padding: '10px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '8px',
                }}
              >
                <div style={{ display: 'flex', gap: '6px' }}>
                  <Input
                    data-testid="room-search-input"
                    value={localQuery}
                    placeholder={t('searchPlaceholder')}
                    onChange={(e) => {
                      const v = e.target.value
                      setLocalQuery(v)
                      if (!v.trim()) props.onClearSearch()
                    }}
                    {...searchIme.compositionProps}
                    onKeyDown={(e) => {
                      if (searchIme.isImeEvent(e)) return
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        void props.onSearch(localQuery)
                      } else if (e.key === 'Escape') {
                        setSearchOpen(false)
                      }
                    }}
                  />
                  <Button
                    size="sm"
                    variant="primary"
                    data-testid="room-search-submit"
                    disabled={!localQuery.trim() || props.searchBusy}
                    onClick={() => void props.onSearch(localQuery)}
                  >
                    {t('searchBtn')}
                  </Button>
                </div>

                {props.searchBusy ? (
                  <div style={{ fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)', padding: '6px 4px' }}>
                    {t('searchLoading')}
                  </div>
                ) : props.searchResults !== null ? (
                  props.searchResults.length === 0 ? (
                    <div style={{ fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)', padding: '6px 4px' }}>
                      {t('searchEmpty')}
                    </div>
                  ) : (
                    <div className="mp-scroll" style={{ maxHeight: '260px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      {props.searchResults.map((hit) => {
                        const sender = actorMap.get(hit.senderActorId)
                        const ch = channelMap.get(hit.channelId)
                        return (
                          <button
                            key={hit.messageId}
                            type="button"
                            className="mp-menu-row"
                            style={{ flexDirection: 'column', alignItems: 'flex-start', gap: '2px' }}
                            onClick={() => {
                              props.onJumpToMessage(hit.channelId, hit.threadId)
                              setSearchOpen(false)
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', width: '100%', fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' }}>
                              <span className="mp-mono" style={{ color: 'var(--dsw-alias-label-primary)', fontWeight: 500 }}>
                                @{sender?.handle ?? hit.senderActorId}
                              </span>
                              <span className="mp-mono">#{ch?.name ?? 'general'}</span>
                              <div style={{ flex: 1 }} />
                              <span className="mp-mono">{formatHHMM(hit.createdAt)}</span>
                            </div>
                            <div
                              style={{
                                fontSize: '12px',
                                color: 'var(--dsw-alias-label-secondary)',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                                width: '100%',
                              }}
                            >
                              {hit.bodyMd}
                            </div>
                          </button>
                        )
                      })}
                    </div>
                  )
                ) : null}
              </MenuSurface>
            )}
          </div>

          {summary.role === 'captain' && summary.connection === 'hosting' && (
            <Button size="sm" variant="outline" data-testid="header-invite-btn" onClick={props.onOpenInvite}>
              {t('inviteBtn')}
            </Button>
          )}

          {summary.role === 'captain' && summary.connection === 'idle' ? (
            <Button size="sm" variant="primary" data-testid="header-resume-btn" onClick={props.onResumeHosting}>
              {t('resumeHostingBtn')}
            </Button>
          ) : (
            <Button size="sm" variant="ghost" data-testid="header-leave-btn" onClick={props.onLeaveOrStop}>
              {summary.role === 'captain' ? t('stopHostingBtn') : t('leaveRoomBtn')}
            </Button>
          )}
        </div>
      </div>
    </header>
  )
}
