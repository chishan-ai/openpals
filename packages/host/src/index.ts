import { homedir } from 'node:os'
import { join } from 'node:path'
import { type Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {
  LocalAgentBinding,
  LocalRoomSummary,
} from '@dsh-multiplayer/protocol'
import { BrowserChannel } from './entry/browser-channel.js'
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
export * from './entry/browser-channel.js'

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
  readonly browserChannel: BrowserChannel
  readonly dataDir: string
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
    this.browserChannel = new BrowserChannel(this.manager)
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
      this.browserChannel.close()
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

    // Mount multiplexed owner-only `/multiplayer/ws` `BrowserChannel` (L1 §5.4, L2 §2.10)
    this.ctx.inject(['webServer'], (webCtx) => {
      webCtx.effect(() => webCtx.webServer.registerUpgrade({
        path: '/multiplayer/ws',
        auth: 'required',
        handler: (req, socket, head, peer) => {
          this.browserChannel.handleUpgrade(req, socket, head, peer)
        },
      }))
    })
  }
}

export default MultiplayerHostService
