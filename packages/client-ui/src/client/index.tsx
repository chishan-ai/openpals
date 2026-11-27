import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { ConnectionHandle, ConnectionWebSocket } from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import { Button, Pill } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { P0ServerFrameSchema } from '@dsh-multiplayer/protocol'

const NS = 'multiplayer'
const PANEL_ID = 'multiplayer' as MainPanelId

const zh = {
  panel: '团队房间',
  title: '团队房间（P0 技术验证）',
  subtitle: '独立仓库构建的前端插件已加载，并通过 /multiplayer/ws 与本机 DSH Host 联通。',
  wsConnected: '通道已连接',
  wsConnecting: '通道连接中',
  pingButton: '发送 Ping',
  wakeButton: '唤醒本地测试 Agent',
  rttLabel: '最近 Ping 往返',
  sqliteLabel: 'SQLite L1 表结构与中文检索',
  workerLabel: '单文件 hub-worker 监听端口',
  sessionLabel: '绑定专用会话',
  sessionNone: '尚未绑定',
} as const

const en: Record<keyof typeof zh, string> = {
  panel: 'Rooms',
  title: 'Team rooms (P0 verification)',
  subtitle: 'Standalone client bundle loaded and connected to local DSH Host over /multiplayer/ws.',
  wsConnected: 'Channel connected',
  wsConnecting: 'Channel connecting',
  pingButton: 'Send ping',
  wakeButton: 'Wake local test agent',
  rttLabel: 'Last ping RTT',
  sqliteLabel: 'SQLite L1 schema and FTS',
  workerLabel: 'Single-file hub-worker port',
  sessionLabel: 'Bound room session',
  sessionNone: 'None bound yet',
}

export type MultiplayerLocaleKey = keyof typeof zh

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    multiplayer: MultiplayerLocaleKey
  }
}

export interface RoomP0Snapshot {
  readonly connected: boolean
  readonly lastRttMs: number | null
  readonly pongCount: number
  readonly sqliteOk: boolean
  readonly workerPort: number
  readonly boundSessionId: string | null
  readonly unreadMentions: number
  readonly activities: readonly string[]
  readonly lastError?: string
}

class ClientP0Model {
  private snapshot: RoomP0Snapshot = Object.freeze({
    connected: false,
    lastRttMs: null,
    pongCount: 0,
    sqliteOk: false,
    workerPort: 0,
    boundSessionId: null,
    unreadMentions: 0,
    activities: [],
  })

  private readonly listeners = new Set<() => void>()
  private socket: ConnectionWebSocket | undefined
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private disposed = false

  readonly observable: HostObservable<RoomP0Snapshot> = {
    getSnapshot: () => this.snapshot,
    subscribe: (listener) => {
      this.listeners.add(listener)
      return () => {
        this.listeners.delete(listener)
      }
    },
  }

  constructor(private readonly openSocket: (path: string) => ConnectionWebSocket) {
    if (typeof window !== 'undefined') {
      this.connect()
    }
  }

  private update(patch: Partial<RoomP0Snapshot>): void {
    this.snapshot = Object.freeze({ ...this.snapshot, ...patch })
    for (const listener of [...this.listeners]) listener()
  }

  connect(): void {
    if (this.disposed) return
    const ws = this.openSocket('/multiplayer/ws')
    this.socket = ws
    ws.addEventListener('open', () => {
      this.update({ connected: true })
      this.sendPing()
    })
    ws.addEventListener('message', (ev) => {
      if (typeof ev.data !== 'string') return
      let raw: unknown
      try {
        raw = JSON.parse(ev.data)
      } catch {
        return
      }
      const parsed = P0ServerFrameSchema.safeParse(raw)
      if (!parsed.success) return
      const frame = parsed.data
      if (frame.kind === 'p0.pong') {
        this.update({
          lastRttMs: Math.max(0, Date.now() - frame.ts),
          pongCount: this.snapshot.pongCount + 1,
        })
      } else if (frame.kind === 'p0.snapshot') {
        this.update({
          sqliteOk: frame.sqliteOk,
          workerPort: frame.workerPort,
          boundSessionId: frame.boundSessionId,
          unreadMentions: frame.unreadMentions,
          activities: frame.activities,
          lastError: frame.lastError,
        })
      }
    })
    ws.addEventListener('close', () => {
      this.update({ connected: false })
      if (!this.disposed) {
        if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer)
        this.reconnectTimer = setTimeout(() => this.connect(), 1500)
      }
    })
  }

  sendPing(): void {
    if (this.socket?.readyState === 1) {
      this.socket.send(JSON.stringify({ kind: 'p0.ping', id: `ping_${Date.now()}`, ts: Date.now() }))
    }
  }

  triggerWakeup(): void {
    if (this.socket?.readyState === 1) {
      this.socket.send(JSON.stringify({
        kind: 'p0.trigger_wakeup',
        mode: 'followup',
        text: '@test-agent 请回复一条 P0 联通确认消息',
        triggerSeq: 1,
      }))
    }
  }

  dispose(): void {
    this.disposed = true
    if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer)
    this.socket?.close()
  }
}

function MultiplayerSidebarIcon({ size }: PropsRuntime<'sidebar.panellist'>) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <circle cx="5.5" cy="5.5" r="2.25" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="11" cy="6" r="1.85" stroke="currentColor" strokeWidth="1.3" />
      <path d="M2.2 13c0-1.9 1.5-3.3 3.3-3.3s3.3 1.4 3.3 3.3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <path d="M9.2 13c.2-1.4 1.2-2.5 2.6-2.5 1.1 0 2 .6 2.4 1.7" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  )
}

interface TrailingInjected {
  readonly hooks: { readonly roomState: HostObservable<RoomP0Snapshot> }
}

type TrailingProps = PropsRuntime<'sidebar.panellist.trailing'> & InjectFace<TrailingInjected>

function MultiplayerSidebarTrailing({ useRoomState }: TrailingProps) {
  const count = useRoomState(s => s.unreadMentions)
  if (count <= 0) return null
  return (
    <span data-testid="multiplayer-unread-badge">
      {count}
    </span>
  )
}

interface WorkspaceInjected {
  readonly hooks: { readonly roomState: HostObservable<RoomP0Snapshot> }
  readonly onPing: () => void
  readonly onWake: () => void
}

type WorkspaceProps = PropsRuntime<'main'> & InjectFace<WorkspaceInjected> & PropsLocale<'multiplayer'>

function RoomWorkspacePage({ useRoomState, onPing, onWake, t }: WorkspaceProps) {
  const state = useRoomState(s => s)
  return (
    <div
      data-testid="multiplayer-p0-page"
      style={{
        padding: '24px 32px',
        color: 'var(--dsw-color-text-primary)',
        display: 'flex',
        flexDirection: 'column',
        gap: '16px',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
        <h1 style={{ margin: 0, fontSize: '18px', fontWeight: 600 }}>{t('title')}</h1>
        <Pill>{state.connected ? t('wsConnected') : t('wsConnecting')}</Pill>
      </div>
      <p style={{ margin: 0, color: 'var(--dsw-color-text-secondary)', fontSize: '13px' }}>
        {t('subtitle')}
      </p>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
          gap: '12px',
          padding: '16px',
          borderRadius: '12px',
          border: '1px solid var(--dsw-color-border-subtle)',
          background: 'var(--dsw-color-bg-secondary)',
          fontSize: '13px',
        }}
      >
        <div>
          <strong>{t('rttLabel')}: </strong>
          <span data-testid="multiplayer-p0-rtt">
            {state.lastRttMs === null ? '-' : `${state.lastRttMs} ms (#${state.pongCount})`}
          </span>
        </div>
        <div>
          <strong>{t('sqliteLabel')}: </strong>
          <span data-testid="multiplayer-p0-sqlite">{state.sqliteOk ? 'OK' : 'PENDING'}</span>
        </div>
        <div>
          <strong>{t('workerLabel')}: </strong>
          <span data-testid="multiplayer-p0-worker">{state.workerPort}</span>
        </div>
        <div>
          <strong>{t('sessionLabel')}: </strong>
          <span data-testid="multiplayer-p0-session">{state.boundSessionId ?? t('sessionNone')}</span>
        </div>
      </div>
      <div style={{ display: 'flex', gap: '10px' }}>
        <Button onClick={onPing}>{t('pingButton')}</Button>
        <Button onClick={onWake}>{t('wakeButton')}</Button>
      </div>
      {state.lastError !== undefined && state.lastError !== '' && (
        <div
          data-testid="multiplayer-p0-error"
          style={{ color: 'var(--dsw-color-text-danger, #dc2626)', fontSize: '12px' }}
        >
          {state.lastError}
        </div>
      )}
    </div>
  )
}

export const inject = ['slots', 'locale', 'connection']

export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'multiplayer-ui: dictionaries')
  const t = ctx.locale.bind(NS)
  const connection = (ctx as ClientContext & { readonly connection: ConnectionHandle }).connection

  const model = new ClientP0Model(path => connection.openWebSocket(path))
  ctx.effect(() => () => model.dispose(), 'multiplayer-ui: ws model')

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
      onPing: () => model.sendPing(),
      onWake: () => model.triggerWakeup(),
    }),
  }, RoomWorkspacePage)), 'multiplayer-ui: main page')
}
