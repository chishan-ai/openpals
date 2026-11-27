import { homedir } from 'node:os'
import { join } from 'node:path'
import { type Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  P0ClientFrameSchema,
  type LocalAgentBinding,
  type LocalRoomSummary,
  type P0ServerFrame,
} from '@dsh-multiplayer/protocol'
import { WebSocketServer, type WebSocket } from 'ws'
import { isOwnerPeer } from './compat.js'
import { mountRoomSlashCommand } from './entry/slash-command.js'
import { verifyHubSchema } from './hub/schema.js'
import { RoomManager, type Observable } from './node/room-manager.js'
import { ensurePrivateDir } from './storage/local-files.js'

export * from './compat.js'
export * from './hub/schema.js'
export * from './hub/rate-limit.js'
export * from './hub/auth.js'
export * from './hub/tasks.js'
export * from './hub/wakes.js'
export * from './hub/room-hub.js'
export * from './storage/local-files.js'
export * from './storage/bindings.js'
export * from './node/mirror-store.js'
export * from './transport/ws-duplex.js'
export * from './transport/direct-transport.js'
export * from './transport/relay-transport.js'
export * from './hub-worker/supervisor.js'
export * from './node/sync-session.js'
export * from './node/room-node.js'
export * from './bridge/tools.js'
export * from './bridge/agent-bridge.js'
export * from './node/room-manager.js'
export * from './entry/slash-command.js'

export const name = 'multiplayer-host'

const HOST_INJECT = [
  'agents',
  'sessions',
  'sessionPersistence',
  'tools',
  'systemPrompt',
  'workspaceRegistry',
  'approval',
]

export interface Config {
  hostRoom?: string
  joinInvite?: string
  relayUrl?: string
  listenHost?: string
  listenPort: number
  tunnel: 'none' | 'cloudflared' | 'ssh'
  displayName?: string
  dataDir?: string
  coalesceWindowMs?: number
}

const HostConfigSchema: z<Config> = z.object({
  hostRoom: z.string(),
  joinInvite: z.string(),
  relayUrl: z.string(),
  listenHost: z.string(),
  listenPort: z.natural().default(0),
  tunnel: z.union(['none', 'cloudflared', 'ssh'] as const).default('none'),
  displayName: z.string(),
  dataDir: z.string(),
  coalesceWindowMs: z.natural(),
})

declare module '@deepseek-ai/cordis' {
  interface Context {
    multiplayer: MultiplayerHostService
  }
}

/**
 * Cordis Host service wrapping `RoomManager` (`ctx.multiplayer`, L2 §2.2).
 * Retains temporary P0 `/multiplayer/ws` snapshot fallback until M6a mounts full `BrowserChannel`.
 */
export class MultiplayerHostService extends Service {
  static inject = HOST_INJECT
  static Config = HostConfigSchema

  readonly manager: RoomManager
  readonly dataDir: string
  private readonly wsClients = new Set<WebSocket>()
  sqliteOk = false
  sqliteFtsHits = 0
  lastSlashCommand = ''

  constructor(ctx: Context, public readonly config: Config) {
    super(ctx, 'multiplayer')
    this.dataDir = config.dataDir ?? join(process.env['DSH_HOME'] ?? join(homedir(), '.dsh'), 'multiplayer')
    ensurePrivateDir(this.dataDir)
    this.manager = new RoomManager({
      ctx,
      dataDir: this.dataDir,
      displayName: config.displayName,
      listenHost: config.listenHost,
      listenPort: config.listenPort,
      hostRoom: config.hostRoom,
      joinInvite: config.joinInvite,
      relayUrl: config.relayUrl,
      coalesceWindowMs: config.coalesceWindowMs,
    })
  }

  get rooms(): Observable<readonly LocalRoomSummary[]> {
    return this.manager.rooms
  }

  get bindings(): Observable<readonly LocalAgentBinding[]> {
    return this.manager.bindings
  }

  get hostRoom() {
    return this.manager.hostRoom.bind(this.manager)
  }

  get joinRoom() {
    return this.manager.joinRoom.bind(this.manager)
  }

  get leaveOrStop() {
    return this.manager.leaveOrStop.bind(this.manager)
  }

  get createInvite() {
    return this.manager.createInvite.bind(this.manager)
  }

  get revokeInvites() {
    return this.manager.revokeInvites.bind(this.manager)
  }

  get decidePairing() {
    return this.manager.decidePairing.bind(this.manager)
  }

  get kickNode() {
    return this.manager.kickNode.bind(this.manager)
  }

  get bindAgent() {
    return this.manager.bindAgent.bind(this.manager)
  }

  get unbindAgent() {
    return this.manager.unbindAgent.bind(this.manager)
  }

  get ensureAgentSession() {
    return this.manager.ensureAgentSession.bind(this.manager)
  }

  get markRoomRead() {
    return this.manager.markRoomRead.bind(this.manager)
  }

  get command() {
    return this.manager.command.bind(this.manager)
  }

  get subscribe() {
    return this.manager.subscribe.bind(this.manager)
  }

  protected async [Service.init](): Promise<void> {
    const sqlResult = verifyHubSchema(join(this.dataDir, 'p0-verify.v1.sqlite'))
    this.sqliteOk = sqlResult.ok
    this.sqliteFtsHits = sqlResult.ftsHits

    await this.manager.start()
    this.ctx.effect(() => () => {
      void this.manager.close()
    })

    // Register `/room` slash command when `commands` is mounted (L2 §2.11)
    this.ctx.inject(['commands'], (cmdCtx) => {
      const disposeCmd = mountRoomSlashCommand(cmdCtx, this.manager, (cmd) => {
        this.lastSlashCommand = cmd
      })
      if (disposeCmd !== undefined) {
        cmdCtx.effect(() => disposeCmd)
      }
    })

    // Temporary P0 `/multiplayer/ws` bridge kept alive until M6a swaps in full `BrowserChannel`
    this.ctx.inject(['webServer'], (webCtx) => {
      const wss = new WebSocketServer({ noServer: true })
      webCtx.effect(() => webCtx.webServer.registerUpgrade({
        path: '/multiplayer/ws',
        auth: 'required',
        handler: (req, socket, head, peer) => {
          if (!isOwnerPeer(peer)) {
            socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 9\r\n\r\nforbidden')
            socket.destroy()
            return
          }
          wss.handleUpgrade(req, socket, head, ws => this.attachCompatBrowserSocket(ws))
        },
      }))
      webCtx.effect(() => () => {
        for (const client of this.wsClients) client.close()
        this.wsClients.clear()
        wss.close()
      })
    })
  }

  private snapshotFrame(lastError?: string): P0ServerFrame {
    const firstBinding = this.manager.bindings.current[0]
    const totalMentions = this.manager.rooms.current.reduce((sum, r) => sum + r.mentionCount, 0)
    return {
      kind: 'p0.snapshot',
      sqliteOk: this.sqliteOk,
      sqliteFtsHits: this.sqliteFtsHits,
      workerPort: this.manager.workerPort,
      boundSessionId: firstBinding?.sessionId ?? null,
      unreadMentions: totalMentions,
      activities: [],
      ...(lastError === undefined ? {} : { lastError }),
    }
  }

  private attachCompatBrowserSocket(ws: WebSocket): void {
    this.wsClients.add(ws)
    ws.send(JSON.stringify(this.snapshotFrame()))
    ws.on('message', (raw) => {
      try {
        const text = typeof raw === 'string' ? raw : Buffer.from(raw as ArrayBuffer).toString('utf8')
        const parsed = P0ClientFrameSchema.parse(JSON.parse(text))
        if (parsed.kind === 'p0.ping') {
          ws.send(JSON.stringify({ kind: 'p0.pong', id: parsed.id, ts: parsed.ts, serverTs: Date.now() }))
        } else {
          ws.send(JSON.stringify(this.snapshotFrame()))
        }
      } catch (err) {
        ws.send(JSON.stringify(this.snapshotFrame(err instanceof Error ? err.message : String(err))))
      }
    })
    ws.on('close', () => {
      this.wsClients.delete(ws)
    })
  }
}

export default MultiplayerHostService
