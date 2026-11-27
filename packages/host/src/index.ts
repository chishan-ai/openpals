import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { type Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  P0ClientFrameSchema,
  type ChannelId,
  type Handle,
  type P0ServerFrame,
  type RoomId,
} from '@dsh-multiplayer/protocol'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  buildRoomNoticeMessage,
  buildRoomUserMessage,
  createRoomSession,
  deliverToAgent,
  disableLocalTeam,
  installToolGuard,
  isOwnerPeer,
  lockMemberPermissions,
  lockResidentPermissions,
  observeTurnCausesAndUsage,
  onRoomAgentCreated,
  registerRoomPrompt,
  registerSlashCommand,
  restrictResidentTools,
  resumeRoomSession,
  type RoomAgentActivityPhase,
} from './compat.js'
import { verifyHubSchema } from './hub/schema.js'
import type { WorkerOutbound } from './hub-worker/worker-entry.js'

export * from './compat.js'
export * from './hub/schema.js'
export * from './hub/rate-limit.js'
export * from './hub/auth.js'
export * from './hub/tasks.js'
export * from './hub/wakes.js'
export * from './hub/room-hub.js'
export * from './storage/local-files.js'
export * from './node/mirror-store.js'
export * from './transport/ws-duplex.js'
export * from './transport/direct-transport.js'
export * from './hub-worker/supervisor.js'
export * from './node/sync-session.js'
export * from './node/room-node.js'
export * from './storage/bindings.js'
export * from './bridge/tools.js'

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
}

const HostConfigSchema: z<Config> = z.object({
  hostRoom: z.string(),
  joinInvite: z.string(),
  relayUrl: z.string(),
  listenHost: z.string(),
  listenPort: z.natural().default(3090),
  tunnel: z.union(['none', 'cloudflared', 'ssh'] as const).default('none'),
  displayName: z.string(),
  dataDir: z.string(),
})

export interface PersistedP0Binding {
  roomId: string
  roomName: string
  handle: string
  ownerHandle: string
  roleSummary: string
  sessionId: string
  workspacePath: string
  writeScopes: string[]
  resident?: boolean
}

export interface SentRoomMessageRecord {
  sessionId: string
  channel: string
  message: string
  causeSeqs: number[]
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    multiplayer: MultiplayerHostService
  }
}

function resolveMultiplayerDir(customDir?: string): string {
  const base = customDir ?? join(process.env['DSH_HOME'] ?? join(homedir(), '.dsh'), 'multiplayer')
  mkdirSync(base, { recursive: true, mode: 0o700 })
  return base
}

export class MultiplayerHostService extends Service {
  static inject = HOST_INJECT
  static Config = HostConfigSchema

  readonly dataDir: string
  readonly bindingsPath: string
  readonly bindings = new Map<string, PersistedP0Binding>()
  readonly activities: string[] = []
  readonly sentMessages: SentRoomMessageRecord[] = []
  readonly tokenUsageBySession = new Map<string, number>()
  private readonly causeReaders = new Map<string, () => number[]>()
  private readonly wsClients = new Set<WebSocket>()
  private worker?: Worker

  sqliteOk = false
  sqliteFtsHits = 0
  workerPort = 0
  unreadMentions = 2
  lastSlashCommand = ''

  constructor(ctx: Context, public readonly config: Config) {
    super(ctx, 'multiplayer')
    this.dataDir = resolveMultiplayerDir(config.dataDir)
    this.bindingsPath = join(this.dataDir, 'p0-bindings.json')
    this.loadBindings()
  }

  protected async [Service.init](): Promise<void> {
    // 1. Install global `agent/created` hook BEFORE any session resumes (L2 v3 H1).
    this.ctx.effect(() => onRoomAgentCreated(this.ctx, agent => this.installAgentCapabilities(agent)))
    // Ensure `setEnabled(agent, false)` also runs AFTER `TeamService`'s own `agent/created` hook when `defaultEnabled: true`.
    this.ctx.inject(['agentTeams'], (teamCtx) => {
      teamCtx.on('agent/created', async ({ agent }) => {
        if (this.bindings.has(String(agent.id))) {
          await teamCtx.agentTeams.setEnabled(agent, false)
        }
      })
    })

    // 2. Run SQLite L1 schema & trigram FTS5 verification (P0 V4).
    const sqlResult = verifyHubSchema(join(this.dataDir, 'p0-verify.v1.sqlite'))
    this.sqliteOk = sqlResult.ok
    this.sqliteFtsHits = sqlResult.ftsHits

    // 3. Start standalone single-file `hub-worker.js` (P0 V4 / M7).
    await this.startWorker()
    this.ctx.effect(() => () => {
      this.worker?.postMessage({ t: 'shutdown' })
      void this.worker?.terminate()
    })

    // 4. Register `/multiplayer/ws` upgrade route when `webServer` is present (P0 V2).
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
          wss.handleUpgrade(req, socket, head, (ws) => {
            this.attachBrowserSocket(ws)
          })
        },
      }))
      webCtx.effect(() => () => {
        for (const client of this.wsClients) client.close()
        this.wsClients.clear()
        wss.close()
      })
    })

    // 5. Register `/room` slash command with `recordInput: false` when `commands` is present (P0 V9).
    this.ctx.inject(['commands'], (cmdCtx) => {
      const disposeCmd = registerSlashCommand(cmdCtx, {
        name: 'room',
        description: 'Manage multiplayer collaboration rooms',
        input: { hint: 'host <name> | join <invite> | invite [room] | open' },
        handler: async ({ rawInput }) => {
          const trimmed = rawInput.trim()
          this.lastSlashCommand = trimmed.split('#')[0] ?? trimmed
          if (trimmed.startsWith('join ')) {
            return { kind: 'success', text: 'Joined room (invite PSK stripped in memory, never logged).' }
          }
          if (trimmed.startsWith('host')) {
            return { kind: 'success', text: 'Room hosted: dshm://127.0.0.1:3090/room_p0?m=direct&t=tk_p0&h=0000#p0psk' }
          }
          return { kind: 'success', text: `Executed /room ${this.lastSlashCommand}` }
        },
      })
      if (disposeCmd !== undefined) {
        cmdCtx.effect(() => disposeCmd)
      }
    })
  }

  private loadBindings(): void {
    if (!existsSync(this.bindingsPath)) return
    try {
      const parsed = JSON.parse(readFileSync(this.bindingsPath, 'utf8')) as PersistedP0Binding[]
      for (const item of parsed) {
        this.bindings.set(item.sessionId, item)
      }
    } catch (err) {
      this.ctx.logger.warn(`multiplayer-host: failed reading p0-bindings.json: ${String(err)}`)
    }
  }

  private saveBindings(): void {
    writeFileSync(this.bindingsPath, JSON.stringify([...this.bindings.values()], null, 2), { mode: 0o600 })
  }

  private async startWorker(): Promise<void> {
    const workerUrl = new URL('./hub-worker.js', import.meta.url)
    const worker = new Worker(workerUrl)
    this.worker = worker
    await new Promise<void>((resolve, reject) => {
      const onMsg = (msg: WorkerOutbound) => {
        if (msg.t === 'listening') {
          this.workerPort = msg.port
          worker.off('error', onErr)
          resolve()
        }
      }
      const onErr = (err: unknown) => {
        worker.off('message', onMsg)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
      worker.once('message', onMsg)
      worker.once('error', onErr)
    })
  }

  private async installAgentCapabilities(agent: Agent): Promise<void> {
    const binding = this.bindings.get(String(agent.id))
    if (binding === undefined) return

    await disableLocalTeam(this.ctx, agent)

    if (binding.resident) {
      lockResidentPermissions(agent.session)
      restrictResidentTools(this.ctx, agent.ctx)
    } else {
      lockMemberPermissions(agent.session)
    }

    const identity = [
      `You are connected to multiplayer room "${binding.roomName}" (${binding.roomId}).`,
      binding.resident
        ? `Your room handle is "@${binding.handle}" (resident room agent).`
        : `Your room handle is "@${binding.handle}" (member agent owned by human "@${binding.ownerHandle}").`,
      `Your room role: ${binding.roleSummary}.`,
      '',
      'Two separate scopes:',
      '- Local subagents you start on this machine (your local tree name is "lead") use subagent, list_agents and send_message.',
      '- Room teammates on other machines (humans and @-agents) use room_list_members, room_read_messages, room_send_message and room_task_*. To wait for a room teammate\'s reply within this turn, call wait_agent.',
    ].join('\n')

    registerRoomPrompt(agent.ctx, identity)

    const tracker = observeTurnCausesAndUsage(this.ctx, agent, (tokens) => {
      const prev = this.tokenUsageBySession.get(String(agent.id)) ?? 0
      this.tokenUsageBySession.set(String(agent.id), prev + tokens)
    })
    this.causeReaders.set(String(agent.id), tracker.getCurrentCauses)
    agent.ctx.effect(() => () => {
      this.causeReaders.delete(String(agent.id))
      tracker.dispose()
    })

    if (!binding.resident) {
      installToolGuard(agent, {
        workspacePath: binding.workspacePath,
        getWriteScopes: () => binding.writeScopes,
        onActivity: (phase: RoomAgentActivityPhase, detail?: string) => {
          const entry = detail ? `${phase}:${detail}` : phase
          this.activities.push(entry)
          this.broadcastSnapshot()
        },
      })
    }

    // Scoped `room_send_message` stub tool (only visible in this room-bound Session!).
    const self = this
    agent.ctx.tools.register(defineTool({
      name: 'room_send_message',
      description: 'Post a message to a room channel or thread. Mention teammates with @handle to wake them. To wait for a reply within this turn, call wait_agent afterwards.',
      parameters: {
        message: { type: 'string', required: true, description: 'Markdown message body.' },
        channel: { type: 'string', description: 'Target channel name, defaults to general.' },
        thread_id: { type: 'string', description: 'Optional thread id.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            seq: { type: 'integer', required: true },
            channel: { type: 'string', required: true },
            causeSeqs: { type: 'array', required: true, items: { type: 'integer' } },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: `message sent to #${value.channel} (seq ${value.seq})`,
        }],
      },
      async execute(args) {
        const channel = args.channel ?? 'general'
        const causeSeqs = tracker.getCurrentCauses()
        const seq = 100 + Math.floor(Math.random() * 900)
        self.sentMessages.push({
          sessionId: String(agent.id),
          channel,
          message: args.message,
          causeSeqs,
        })
        return { seq, channel, causeSeqs }
      },
    }))
  }

  getCurrentCausesFor(sessionId: string): number[] {
    return this.causeReaders.get(sessionId)?.() ?? []
  }

  async bindTestAgent(opts: {
    workspacePath: string
    handle?: string
    writeScopes?: string[]
    resident?: boolean
    sessionId?: SessionId
  }): Promise<PersistedP0Binding> {
    const handle = opts.handle ?? 'test-agent'
    const sessionId = opts.sessionId ?? brandString<SessionId>(`room-p0-${handle}-${Date.now()}`)
    const record: PersistedP0Binding = {
      roomId: 'room_01967a8f',
      roomName: 'P0 验证房间',
      handle,
      ownerHandle: 'alice',
      roleSummary: '负责 P0 端到端契约验证',
      sessionId: String(sessionId),
      workspacePath: opts.workspacePath,
      writeScopes: opts.writeScopes ?? ['allowed/'],
      ...(opts.resident ? { resident: true } : {}),
    }
    // Register in `this.bindings` BEFORE `agents.create` so `agent/created` finds it immediately!
    this.bindings.set(record.sessionId, record)
    this.saveBindings()

    await createRoomSession(this.ctx, {
      sessionId,
      workspacePath: opts.workspacePath,
      handle,
      resident: opts.resident,
    })
    this.broadcastSnapshot()
    return record
  }

  async triggerWakeup(opts: {
    sessionId?: string
    mode: 'followup' | 'steer' | 'notice'
    text: string
    triggerSeqs?: number[]
  }): Promise<'steer' | 'followup'> {
    const targetId = opts.sessionId ?? [...this.bindings.keys()][0]
    if (targetId === undefined) throw new Error('No bound room agent session available')
    const binding = this.bindings.get(targetId)
    const { agent } = await resumeRoomSession(this.ctx, brandString<SessionId>(targetId))
    const seqs = opts.triggerSeqs ?? [1]
    const wakeIds = seqs.map(s => `wake_${s}`)
    const msg = opts.mode === 'notice'
      ? buildRoomNoticeMessage({
          roomId: (binding?.roomId ?? 'room_01967a8f') as RoomId,
          summary: `Task assigned to @${binding?.handle ?? 'test-agent'}`,
          detail: opts.text,
          triggerSeqs: seqs,
          wakeIds,
        })
      : buildRoomUserMessage({
          roomId: (binding?.roomId ?? 'room_01967a8f') as RoomId,
          channelId: 'ch_general' as ChannelId,
          channelName: 'general',
          senderHandle: 'bob-api' as Handle,
          senderKind: 'member_agent',
          senderOwnerHandle: 'bob' as Handle,
          triggerSeqs: seqs,
          wakeIds,
          body: opts.text,
        })

    if (opts.mode === 'steer') {
      agent.steer(msg)
      await this.ctx.sessions.flush(agent.session)
      return 'steer'
    }
    return deliverToAgent(this.ctx, agent, msg)
  }

  private snapshotFrame(lastError?: string): P0ServerFrame {
    const firstBinding = [...this.bindings.values()][0]
    return {
      kind: 'p0.snapshot',
      sqliteOk: this.sqliteOk,
      sqliteFtsHits: this.sqliteFtsHits,
      workerPort: this.workerPort,
      boundSessionId: firstBinding?.sessionId ?? null,
      unreadMentions: this.unreadMentions,
      activities: this.activities.slice(-10),
      ...(lastError === undefined ? {} : { lastError }),
    }
  }

  private broadcastSnapshot(lastError?: string): void {
    const payload = JSON.stringify(this.snapshotFrame(lastError))
    for (const ws of this.wsClients) {
      if (ws.readyState === ws.OPEN) ws.send(payload)
    }
  }

  private attachBrowserSocket(ws: WebSocket): void {
    this.wsClients.add(ws)
    ws.send(JSON.stringify(this.snapshotFrame()))

    ws.on('message', (raw) => {
      void (async () => {
        try {
          const text = typeof raw === 'string' ? raw : Buffer.from(raw as ArrayBuffer).toString('utf8')
          const parsed = P0ClientFrameSchema.parse(JSON.parse(text))
          switch (parsed.kind) {
            case 'p0.ping': {
              const pong: P0ServerFrame = {
                kind: 'p0.pong',
                id: parsed.id,
                ts: parsed.ts,
                serverTs: Date.now(),
              }
              ws.send(JSON.stringify(pong))
              break
            }
            case 'p0.status': {
              ws.send(JSON.stringify(this.snapshotFrame()))
              break
            }
            case 'p0.bind_test_agent': {
              await this.bindTestAgent({ workspacePath: parsed.workspacePath, handle: parsed.handle })
              break
            }
            case 'p0.trigger_wakeup': {
              await this.triggerWakeup({
                mode: parsed.mode,
                text: parsed.text,
                triggerSeqs: [parsed.triggerSeq],
              })
              this.unreadMentions = Math.max(0, this.unreadMentions - 1)
              this.broadcastSnapshot()
              break
            }
          }
        } catch (err) {
          ws.send(JSON.stringify(this.snapshotFrame(err instanceof Error ? err.message : String(err))))
        }
      })()
    })

    ws.on('close', () => {
      this.wsClients.delete(ws)
    })
  }
}

export default MultiplayerHostService
