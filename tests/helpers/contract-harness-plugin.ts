import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ChannelId, Handle, RoomId } from '@dsh-multiplayer/protocol'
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
} from '../../packages/host/lib/index.js'

export interface ContractBindingRecord {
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
    contractHost: ContractHarnessService
  }
}

/**
 * Self-contained T0 contract test harness exercising `compat.ts` against real DSH services.
 * Decoupled from `packages/host/src/index.ts` so `T0` stays green across M1–M7 as `RoomManager` evolves.
 */
export class ContractHarnessService extends Service {
  static inject = [
    'agents',
    'sessions',
    'sessionPersistence',
    'tools',
    'systemPrompt',
    'workspaceRegistry',
    'approval',
  ]

  readonly dataDir: string
  readonly bindingsPath: string
  readonly bindings = new Map<string, ContractBindingRecord>()
  readonly activities: string[] = []
  readonly sentMessages: SentRoomMessageRecord[] = []
  readonly tokenUsageBySession = new Map<string, number>()
  private readonly causeReaders = new Map<string, () => number[]>()

  constructor(ctx: Context, config: { dataDir: string }) {
    super(ctx, 'contractHost')
    this.dataDir = config.dataDir
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 })
    this.bindingsPath = join(this.dataDir, 't0-bindings.json')
    if (existsSync(this.bindingsPath)) {
      const items = JSON.parse(readFileSync(this.bindingsPath, 'utf8')) as ContractBindingRecord[]
      for (const item of items) this.bindings.set(item.sessionId, item)
    }
  }

  protected [Service.init](): void {
    this.ctx.effect(() => onRoomAgentCreated(this.ctx, agent => this.installAgentCapabilities(agent)))
    this.ctx.inject(['agentTeams'], (teamCtx) => {
      teamCtx.on('agent/created', async ({ agent }) => {
        if (this.bindings.has(String(agent.id))) {
          await teamCtx.agentTeams.setEnabled(agent, false)
        }
      })
    })

    this.ctx.inject(['webServer'], (webCtx) => {
      webCtx.effect(() => webCtx.webServer.registerUpgrade({
        path: '/multiplayer/ws',
        auth: 'required',
        handler: (_req, socket, _head, peer) => {
          if (!isOwnerPeer(peer)) {
            socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 9\r\n\r\nforbidden')
            socket.destroy()
          }
        },
      }))
    })

    this.ctx.inject(['commands'], (cmdCtx) => {
      const disposeCmd = registerSlashCommand(cmdCtx, {
        name: 'room',
        description: 'Manage multiplayer collaboration rooms',
        input: { hint: 'host <name> | join <invite> | invite [room] | open' },
        handler: async ({ rawInput }) => {
          const trimmed = rawInput.trim()
          if (trimmed.startsWith('join ')) {
            return { kind: 'success', text: 'Joined room (invite PSK stripped in memory, never logged).' }
          }
          return { kind: 'success', text: `Executed /room ${trimmed.split('#')[0] ?? trimmed}` }
        },
      })
      if (disposeCmd !== undefined) {
        cmdCtx.effect(() => disposeCmd)
      }
    })
  }

  private saveBindings(): void {
    writeFileSync(this.bindingsPath, JSON.stringify([...this.bindings.values()], null, 2), { mode: 0o600 })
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
          this.activities.push(detail ? `${phase}:${detail}` : phase)
        },
      })
    }

    const self = this
    agent.ctx.tools.register(defineTool({
      name: 'room_send_message',
      description: 'Post a message to a room channel or thread.',
      parameters: {
        message: { type: 'string', required: true },
        channel: { type: 'string' },
        thread_id: { type: 'string' },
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
        render: (_args, value) => [{ type: 'text', text: `message sent to #${value.channel} (seq ${value.seq})` }],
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
  }): Promise<ContractBindingRecord> {
    const handle = opts.handle ?? 'test-agent'
    const sessionId = opts.sessionId ?? brandString<SessionId>(`room-t0-${handle}-${Date.now()}`)
    const record: ContractBindingRecord = {
      roomId: 'room_01967a8f',
      roomName: 'T0 契约验证房间',
      handle,
      ownerHandle: 'alice',
      roleSummary: '负责 DSH 契约回归守护',
      sessionId: String(sessionId),
      workspacePath: opts.workspacePath,
      writeScopes: opts.writeScopes ?? ['allowed/'],
      ...(opts.resident ? { resident: true } : {}),
    }
    this.bindings.set(record.sessionId, record)
    this.saveBindings()

    await createRoomSession(this.ctx, {
      sessionId,
      workspacePath: opts.workspacePath,
      handle,
      resident: opts.resident,
    })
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
}
