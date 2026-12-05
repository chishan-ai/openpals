import type { Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_GENERAL_CHANNEL_ID,
  type ActorId,
  type ActorView,
  type ChannelId,
  type CommandAction,
  type CommandResultFrame,
  type GitRef,
  type Handle,
  type MessageId,
  type MessageView,
  type RoomId,
  type TaskDepView,
  type TaskId,
  type TaskTransition,
  type TaskView,
  type TaskViewForModel,
  type ThreadId,
} from 'openpals-protocol'
import { defineTool, registerScopedRoomTools, type ClaimedTurnContext } from '../compat.js'
import { projectTaskForModel } from '../hub/tasks.js'
import type { RoomNode, RoomView } from '../node/room-node.js'

const STALE_OFFLINE_BANNER = 'room is offline; results may be stale'

const TASK_VIEW_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    revision: { type: 'integer', required: true },
    subject: { type: 'string', required: true },
    description: { type: 'string', required: true },
    status: {
      type: 'string',
      enum: ['pending', 'in_progress', 'in_review', 'completed', 'cancelled'],
      required: true,
    },
    owner: { type: 'string' },
    reviewer: { type: 'string' },
    creator: { type: 'string', required: true },
    blockedBy: { type: 'array', required: true, items: { type: 'string' } },
    writeScopes: { type: 'array', required: true, items: { type: 'string' } },
    ready: { type: 'boolean', required: true },
    writeScopeWarnings: { type: 'array', required: true, items: { type: 'string' } },
    gitRef: {
      type: 'object',
      additionalProperties: false,
      properties: {
        repo: { type: 'string' },
        branch: { type: 'string' },
        commit: { type: 'string' },
        prUrl: { type: 'string' },
      },
    },
    resultSummary: { type: 'string' },
  },
} as const

export interface RoomToolsDeps {
  readonly roomId: RoomId
  readonly selfActorId: ActorId
  readonly getRoomNode: () => RoomNode | undefined
  readonly getTurnContext: () => ClaimedTurnContext
  readonly recheckPermissions: () => void
  readonly readSkill?: (skillId: string) => { ok: true; id: string; name: string; bodyMd: string } | { ok: false; error: string }
}

function normalizeHandleInput(raw: string): string {
  return raw.trim().replace(/^@+/, '').toLowerCase()
}

function normalizeChannelNameInput(raw: string): string {
  return raw.trim().replace(/^#+/, '').toLowerCase()
}

function escapeRoomMessageDelimiters(body: string): string {
  return body
    .replaceAll('<room-message>', '&lt;room-message&gt;')
    .replaceAll('</room-message>', '&lt;/room-message&gt;')
}

function isRoomOnline(node: RoomNode | undefined): node is RoomNode {
  if (!node) return false
  const st = node.connection.current
  return st === 'hosting' || st === 'connected'
}

function resolveActorByHandleOrThrow(view: RoomView, rawHandle: string, roleLabel: string): ActorView {
  const clean = normalizeHandleInput(rawHandle)
  const found = view.actors.find(a => a.handle === clean && a.enabled)
  if (!found) {
    throw new Error(`Unknown or disabled ${roleLabel} handle "@${clean}" in this room`)
  }
  return found
}

function resolveChannelOrThrow(
  view: RoomView,
  explicitChannelName: string | undefined,
  turnChannelId: ChannelId | undefined,
): { channelId: ChannelId; name: string } {
  if (explicitChannelName !== undefined && explicitChannelName.trim() !== '') {
    const clean = normalizeChannelNameInput(explicitChannelName)
    const ch = view.channels.find(c => c.name === clean)
    if (!ch) {
      throw new Error(`Channel "#${clean}" does not exist in this room`)
    }
    return { channelId: ch.channelId, name: ch.name }
  }
  if (turnChannelId !== undefined) {
    const byId = view.channels.find(c => c.channelId === turnChannelId)
    if (byId) return { channelId: byId.channelId, name: byId.name }
  }
  const general = view.channels.find(c => c.channelId === DEFAULT_GENERAL_CHANNEL_ID || c.name === 'general')
  if (general) return { channelId: general.channelId, name: general.name }
  const first = view.channels[0]
  if (first) return { channelId: first.channelId, name: first.name }
  return { channelId: DEFAULT_GENERAL_CHANNEL_ID, name: 'general' }
}

function buildModelMaps(view: RoomView) {
  const actorsById = new Map<ActorId, ActorView>(view.actors.map(a => [a.actorId, a]))
  const tasksById = new Map<TaskId, TaskView>(view.tasks.map(t => [t.taskId, t]))
  const depsByTaskId = new Map<TaskId, TaskId[]>()
  for (const d of view.taskDeps) {
    const list = depsByTaskId.get(d.taskId) ?? []
    list.push(d.dependsOnTaskId)
    depsByTaskId.set(d.taskId, list)
  }
  return { actorsById, tasksById, depsByTaskId }
}

function projectSingleTask(
  task: TaskView,
  deps: readonly TaskDepView[] | undefined,
  view: RoomView,
): TaskViewForModel {
  const { actorsById, tasksById, depsByTaskId } = buildModelMaps(view)
  tasksById.set(task.taskId, task)
  if (deps !== undefined) {
    depsByTaskId.set(task.taskId, deps.map(d => d.dependsOnTaskId))
  }
  const projected = projectTaskForModel(task, tasksById, depsByTaskId, actorsById)
  if (!projected) {
    throw new Error(`Task ${task.taskId} has been deleted`)
  }
  return projected
}

function formatCommandError(res: Extract<CommandResultFrame, { kind: 'err' }>, view: RoomView): Error {
  if (res.code === 'CAS_CONFLICT' && typeof res.latest === 'object' && res.latest !== null && 'taskId' in res.latest) {
    try {
      const latestTask = res.latest as TaskView
      const projected = projectSingleTask(latestTask, undefined, view)
      return new Error(`${res.code}: ${res.message} — latest: ${JSON.stringify(projected)}`)
    } catch {
      return new Error(`${res.code}: ${res.message}`)
    }
  }
  return new Error(`${res.code}: ${res.message}`)
}

/**
 * Install the 7 P1 room collaboration tools into a dedicated room Session's `agent.ctx` (L1 §7.5, L2 §3.1–§3.3).
 * Closure-bound to `(roomId, selfActorId)` so the model can never spoof another actor or cross rooms.
 */
export function installRoomTools(agentCtx: Context, deps: RoomToolsDeps): () => void {
  const requireNode = (): { node: RoomNode; online: boolean; view: RoomView } => {
    deps.recheckPermissions()
    const node = deps.getRoomNode()
    if (!node) {
      throw new Error('room is offline; room handle is not mounted')
    }
    return {
      node,
      online: isRoomOnline(node),
      view: node.view.current,
    }
  }

  return registerScopedRoomTools(agentCtx, [
    // ---------------------------------------------------------------------------
    // 1. `room_list_members` (L1 §7.3, L2 §3.2)
    // ---------------------------------------------------------------------------
    defineTool({
      name: 'room_list_members',
      description:
        "List everyone in this room: humans, their agents, the room's resident agents, who owns each agent, what each is responsible for, and who is online. Use it to decide whom to mention or hand work to.",
      parameters: {},
      isConcurrencySafe: () => true,
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            members: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  handle: { type: 'string', required: true },
                  kind: { type: 'string', enum: ['human', 'member_agent', 'resident_agent'], required: true },
                  nodeRole: { type: 'string', enum: ['captain', 'member'] },
                  owner: { type: 'string' },
                  online: { type: 'boolean', required: true },
                  activity: {
                    type: 'string',
                    enum: ['idle', 'running', 'waiting_local_approval', 'budget_paused', 'offline'],
                    required: true,
                  },
                  role: { type: 'string', required: true },
                  you: { type: 'boolean' },
                },
              },
            },
          },
        },
        render: (_args, value) => {
          const lines = value.members.map((m) => {
            if (m.kind === 'human') {
              const roleTag = m.nodeRole ?? 'member'
              const onlineTag = m.online ? 'online' : 'offline'
              return `${m.handle} [human · ${roleTag} · ${onlineTag}]`
            }
            const ownerPart = m.owner ? ` · owner:${m.owner}` : ''
            const onlineTag = m.online ? 'online' : 'offline'
            const youPrefix = m.you ? '(you) ' : ''
            const summary = m.role ? ` — ${youPrefix}${m.role}` : m.you ? ' — (you)' : ''
            return `${m.handle} [${m.kind}${ownerPart} · ${onlineTag} · ${m.activity}]${summary}`
          })
          const prefix = isRoomOnline(deps.getRoomNode()) ? '' : `${STALE_OFFLINE_BANNER}\n`
          return [{ type: 'text', text: `${prefix}${lines.join('\n')}` }]
        },
      },
      async execute() {
        const { online, view } = requireNode()
        const nodesById = new Map(view.nodes.map(n => [n.nodeId, n]))
        const actorsById = new Map(view.actors.map(a => [a.actorId, a]))
        const onlineSet = new Set(view.onlineNodeIds)
        const activitiesByActor = new Map(view.agentActivities.map(a => [a.actorId, a]))

        const members = view.actors
          .filter(a => a.enabled)
          .map((a) => {
            const nodeOnline = online && (a.kind === 'resident_agent' || onlineSet.has(a.nodeId))
            const rawAct = activitiesByActor.get(a.actorId)?.phase
            let activity: 'idle' | 'running' | 'waiting_local_approval' | 'budget_paused' | 'offline'
            if (!nodeOnline) {
              activity = 'offline'
            } else if (rawAct === 'thinking' || rawAct === 'running_tool') {
              activity = 'running'
            } else if (rawAct === 'waiting_local_approval' || rawAct === 'budget_paused') {
              activity = rawAct
            } else {
              activity = 'idle'
            }
            const ownerHandle = a.ownerHumanActorId ? actorsById.get(a.ownerHumanActorId)?.handle : undefined
            const nodeRole = nodesById.get(a.nodeId)?.role
            return {
              handle: a.handle,
              kind: a.kind,
              ...(a.kind === 'human' && nodeRole ? { nodeRole } : {}),
              ...(ownerHandle ? { owner: ownerHandle } : {}),
              online: nodeOnline,
              activity,
              role: a.roleSummary,
              ...(a.actorId === deps.selfActorId ? { you: true } : {}),
            }
          })

        return { members }
      },
    }),

  // ---------------------------------------------------------------------------
  // 2. `room_read_messages` (L2 §3.2)
  // ---------------------------------------------------------------------------
    defineTool({
      name: 'room_read_messages',
      description:
        'Read recent channel or thread messages, or search room message history. Defaults to the channel that woke you in this turn, or #general.',
      parameters: {
        channel: { type: 'string', description: 'Channel name (e.g. "general"). Defaults to wake channel or general.' },
        thread_id: { type: 'string', description: 'Optional thread id to filter to a single thread.' },
        before_seq: { type: 'integer', description: 'Pagination cursor: read messages strictly before this seq.' },
        query: { type: 'string', description: 'Optional full-text search query.' },
        limit: { type: 'integer', description: 'Number of messages (1-50, default 20).' },
      },
      isConcurrencySafe: () => true,
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            messages: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  messageId: { type: 'string', required: true },
                  seq: { type: 'integer', required: true },
                  from: { type: 'string', required: true },
                  fromKind: { type: 'string', enum: ['human', 'member_agent', 'resident_agent'], required: true },
                  owner: { type: 'string' },
                  channel: { type: 'string', required: true },
                  threadId: { type: 'string' },
                  text: { type: 'string', required: true },
                  at: { type: 'integer', required: true },
                },
              },
            },
            nextBeforeSeq: { type: 'integer' },
          },
        },
        render: (_args, value) => {
          const prefix = isRoomOnline(deps.getRoomNode()) ? '' : `${STALE_OFFLINE_BANNER}\n`
          if (value.messages.length === 0) {
            return [{ type: 'text', text: `${prefix}(no messages)` }]
          }
          const blocks = value.messages.map((m) => {
            const ownerPart = m.owner ? ` (${m.fromKind} of @${m.owner})` : ` (${m.fromKind})`
            const thPart = m.threadId ? `, thread ${m.threadId}` : ''
            return `[seq ${m.seq}] @${m.from}${ownerPart} in #${m.channel}${thPart}:\n<room-message>\n${escapeRoomMessageDelimiters(m.text)}\n</room-message>`
          })
          const cursorLine = value.nextBeforeSeq !== undefined ? `\n(next_before_seq: ${value.nextBeforeSeq})` : ''
          return [{ type: 'text', text: `${prefix}${blocks.join('\n\n')}${cursorLine}` }]
        },
      },
      async execute(args) {
        const { node, online, view } = requireNode()
        const limit = args.limit === undefined ? 20 : Math.min(50, Math.max(1, args.limit))
        const turnCtx = deps.getTurnContext()

        const hasExplicitChannel = args.channel !== undefined && args.channel.trim() !== ''
        const targetChannel = args.query !== undefined && !hasExplicitChannel
          ? undefined
          : resolveChannelOrThrow(view, args.channel, turnCtx.channelId)
        const threadId = args.thread_id?.trim() ? (args.thread_id.trim() as ThreadId) : undefined

        let rawMessages: MessageView[] = []
        let nextBeforeSeq: number | undefined
        let usedOfflineFallback = !online

        if (args.query !== undefined && args.query.trim() !== '') {
          if (online) {
            const res = await node.send(deps.selfActorId, {
              type: 'search.messages',
              query: args.query.trim(),
              ...(targetChannel ? { channelId: targetChannel.channelId } : {}),
              ...(threadId ? { threadId } : {}),
              ...(args.before_seq === undefined ? {} : { beforeSeq: args.before_seq }),
              limit,
            })
            if (res.kind === 'ack') {
              const d = res.data as { messages: MessageView[]; nextBeforeSeq?: number }
              rawMessages = d.messages
              nextBeforeSeq = d.nextBeforeSeq
            } else {
              usedOfflineFallback = true
            }
          }
          if (!online || usedOfflineFallback) {
            const local = node.searchLocalMessages({
              query: args.query.trim(),
              ...(targetChannel ? { channelId: targetChannel.channelId } : {}),
              ...(threadId ? { threadId } : {}),
              ...(args.before_seq === undefined ? {} : { beforeSeq: args.before_seq }),
              limit,
            })
            rawMessages = local.messages
            nextBeforeSeq = local.nextBeforeSeq
          }
        } else {
          const ch = targetChannel ?? resolveChannelOrThrow(view, undefined, turnCtx.channelId)
          const local = node.readLocalMessages({
            channelId: ch.channelId,
            ...(threadId ? { threadId } : {}),
            ...(args.before_seq === undefined ? {} : { beforeSeq: args.before_seq }),
            limit,
          })
          // Read local mirror first; if online and caller paged past the local window, query Hub `history.page`
          if (!online || (args.before_seq === undefined && local.messages.length > 0)) {
            rawMessages = local.messages
            nextBeforeSeq = local.nextBeforeSeq
          } else {
            const res = await node.send(deps.selfActorId, {
              type: 'history.page',
              channelId: ch.channelId,
              ...(threadId ? { threadId } : {}),
              ...(args.before_seq === undefined ? {} : { beforeSeq: args.before_seq }),
              limit,
            })
            if (res.kind === 'ack') {
              const d = res.data as { messages: MessageView[]; nextBeforeSeq?: number }
              rawMessages = d.messages
              nextBeforeSeq = d.nextBeforeSeq
            } else {
              usedOfflineFallback = true
              rawMessages = local.messages
              nextBeforeSeq = local.nextBeforeSeq
            }
          }
        }

        const actorsById = new Map(view.actors.map(a => [a.actorId, a]))
        const channelsById = new Map(view.channels.map(c => [c.channelId, c]))

        const mapped = rawMessages.map((m) => {
          const sender = actorsById.get(m.senderActorId)
          const ownerHandle = sender?.ownerHumanActorId ? actorsById.get(sender.ownerHumanActorId)?.handle : undefined
          return {
            messageId: m.messageId,
            seq: m.seq,
            from: sender?.handle ?? m.senderActorId,
            fromKind: sender?.kind ?? 'human',
            ...(ownerHandle ? { owner: ownerHandle } : {}),
            channel: channelsById.get(m.channelId)?.name ?? m.channelId,
            ...(m.threadId ? { threadId: m.threadId } : {}),
            text: m.bodyMd,
            at: m.createdAt,
          }
        })

        return {
          messages: mapped,
          ...(nextBeforeSeq === undefined ? {} : { nextBeforeSeq }),
        }
      },
    }),

  // ---------------------------------------------------------------------------
  // 3. `room_send_message` (L2 §3.1–§3.2)
  // ---------------------------------------------------------------------------
    defineTool({
      name: 'room_send_message',
      description:
        'Post a message to a room channel or thread. Mention teammates with @handle to wake them. To wait for a reply within this turn, call wait_agent afterwards.',
      parameters: {
        message: { type: 'string', required: true, description: 'Markdown message body (may mention @handle).' },
        channel: { type: 'string', description: 'Channel name; defaults to wake channel or general.' },
        thread_id: { type: 'string', description: 'Existing thread id; defaults to wake thread when applicable.' },
        reply_to_message_id: {
          type: 'string',
          description: 'Reply to a root channel message (auto-creates or reuses its thread); defaults to the triggering channel message when replying.',
        },
        post_to_channel: {
          type: 'boolean',
          description: 'Set true to post a new top-level channel message instead of replying in the triggering message thread.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            messageId: { type: 'string', required: true },
            seq: { type: 'integer', required: true },
            channel: { type: 'string', required: true },
            threadId: { type: 'string' },
            offlineMentions: { type: 'array', required: true, items: { type: 'string' } },
            wakeSuppressed: { type: 'boolean', required: true },
          },
        },
        render: (_args, value) => {
          const thPart = value.threadId ? ` thread ${value.threadId}` : ''
          const lines = [`message sent to #${value.channel}${thPart} (seq ${value.seq})`]
          if (value.offlineMentions.length > 0) {
            lines.push(
              `offline: ${value.offlineMentions.join(', ')} (will be woken when back online; do not wait for a reply now)`,
            )
          }
          if (value.wakeSuppressed) {
            lines.push('automatic wake-ups paused for this thread until a human replies')
          }
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      async execute(args) {
        const { node, online, view } = requireNode()
        if (!online) {
          throw new Error('room is offline; your message was not sent')
        }
        const turnCtx = deps.getTurnContext()
        const targetCh = resolveChannelOrThrow(view, args.channel, turnCtx.channelId)
        let replyToId = args.reply_to_message_id?.trim() ? (args.reply_to_message_id.trim() as MessageId) : undefined
        let threadId: ThreadId | undefined = args.thread_id?.trim() ? (args.thread_id.trim() as ThreadId) : undefined
        const postToChannel = args.post_to_channel === true

        if (postToChannel && (threadId !== undefined || replyToId !== undefined)) {
          throw new Error('post_to_channel cannot be combined with thread_id or reply_to_message_id')
        }

        const isCrossChannelExplicit = args.channel !== undefined
          && turnCtx.channelId !== undefined
          && targetCh.channelId !== turnCtx.channelId

        if (
          threadId === undefined
          && replyToId === undefined
          && !postToChannel
          && !isCrossChannelExplicit
        ) {
          if (turnCtx.threadId !== undefined) {
            const turnThread = view.threads.find(t => t.threadId === turnCtx.threadId)
            if (!turnThread || turnThread.channelId === targetCh.channelId) {
              threadId = turnCtx.threadId
            }
          } else if (
            turnCtx.triggerMessageId !== undefined
            && (turnCtx.channelId === undefined || turnCtx.channelId === targetCh.channelId)
          ) {
            replyToId = turnCtx.triggerMessageId
          }
        }

        const res = await node.send(
          deps.selfActorId,
          {
            type: 'message.send',
            channelId: targetCh.channelId,
            ...(threadId ? { threadId } : {}),
            ...(replyToId ? { replyToMessageId: replyToId } : {}),
            bodyMd: args.message,
          },
          turnCtx.causeSeqs.length > 0 ? { causeSeqs: turnCtx.causeSeqs } : undefined,
        )
        if (res.kind === 'err') {
          if (res.message.includes('room is offline')) {
            throw new Error('room is offline; your message was not sent')
          }
          throw formatCommandError(res, node.view.current)
        }
        const data = res.data as {
          messageId: string
          seq: number
          channel: string
          threadId?: string
          offlineMentions: string[]
          wakeSuppressed: boolean
        }
        return {
          messageId: data.messageId,
          seq: data.seq,
          channel: data.channel,
          ...(data.threadId === undefined ? {} : { threadId: data.threadId }),
          offlineMentions: data.offlineMentions,
          wakeSuppressed: data.wakeSuppressed,
        }
      },
    }),

  // ---------------------------------------------------------------------------
  // 4. `room_task_create` (L2 §3.2)
  // ---------------------------------------------------------------------------
    defineTool({
      name: 'room_task_create',
      description: 'Create a task on the shared room task board, optionally assigning an owner, reviewer, dependencies, and write_scopes.',
      parameters: {
        subject: { type: 'string', required: true, description: 'Concise task title.' },
        description: { type: 'string', required: true, description: 'Full requirements and acceptance criteria.' },
        assignee: { type: 'string', description: 'Optional owner handle (wakes agent if assigned).' },
        reviewer: { type: 'string', description: 'Optional reviewer handle.' },
        blocked_by: { type: 'array', items: { type: 'string' }, description: 'Upstream task IDs that must complete first.' },
        write_scopes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Relative repository path prefixes this task plans to edit.',
        },
      },
      output: {
        schema: TASK_VIEW_OUTPUT_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args) {
        const { node, online, view } = requireNode()
        if (!online) {
          throw new Error('room is offline; reconnect before calling room_task_create')
        }
        const assigneeActor = args.assignee ? resolveActorByHandleOrThrow(view, args.assignee, 'assignee') : undefined
        const reviewerActor = args.reviewer ? resolveActorByHandleOrThrow(view, args.reviewer, 'reviewer') : undefined
        const turnCtx = deps.getTurnContext()

        const res = await node.send(
          deps.selfActorId,
          {
            type: 'task.create',
            subject: args.subject,
            description: args.description,
            ...(assigneeActor ? { assigneeActorId: assigneeActor.actorId } : {}),
            ...(reviewerActor ? { reviewerActorId: reviewerActor.actorId } : {}),
            ...(args.blocked_by ? { blockedBy: args.blocked_by as TaskId[] } : {}),
            ...(args.write_scopes ? { writeScopes: [...args.write_scopes] } : {}),
            ...(turnCtx.threadId ? { sourceThreadId: turnCtx.threadId } : {}),
          },
          turnCtx.causeSeqs.length > 0 ? { causeSeqs: turnCtx.causeSeqs } : undefined,
        )
        if (res.kind === 'err') {
          throw formatCommandError(res, node.view.current)
        }
        const { task, deps: taskDeps } = res.data as { task: TaskView; deps: TaskDepView[] }
        return projectSingleTask(task, taskDeps, node.view.current)
      },
    }),

  // ---------------------------------------------------------------------------
  // 5. `room_task_list` (L2 §3.2)
  // ---------------------------------------------------------------------------
    defineTool({
      name: 'room_task_list',
      description: 'List shared room tasks with optional status, owner, unowned, and ready filters.',
      parameters: {
        status: {
          type: 'string',
          enum: ['pending', 'in_progress', 'in_review', 'completed', 'cancelled'],
          description: 'Filter by task status.',
        },
        owner: { type: 'string', description: 'Filter by owner handle (cannot combine with unowned: true).' },
        unowned: { type: 'boolean', description: 'Only return tasks with no owner.' },
        ready: { type: 'boolean', description: 'Filter by whether the task is ready to claim.' },
        cursor: { type: 'integer', description: 'Pagination offset (default 0).' },
        limit: { type: 'integer', description: 'Max tasks to return (1-100, default 50).' },
      },
      isConcurrencySafe: () => true,
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            tasks: { type: 'array', required: true, items: TASK_VIEW_OUTPUT_SCHEMA },
            nextCursor: { type: 'integer' },
          },
        },
        render: (_args, value) => {
          const prefix = isRoomOnline(deps.getRoomNode()) ? '' : `${STALE_OFFLINE_BANNER}\n`
          return [{
            type: 'text',
            text: `${prefix}${JSON.stringify({ tasks: value.tasks, ...(value.nextCursor === undefined ? {} : { nextCursor: value.nextCursor }) })}`,
          }]
        },
      },
      async execute(args) {
        if (args.owner !== undefined && args.unowned === true) {
          throw new Error('Cannot specify both "owner" and "unowned: true"')
        }
        const { view } = requireNode()
        const { actorsById, tasksById, depsByTaskId } = buildModelMaps(view)
        const ownerFilter = args.owner !== undefined ? normalizeHandleInput(args.owner) : undefined
        const cursor = Math.max(0, args.cursor ?? 0)
        const limit = args.limit === undefined ? 50 : Math.min(100, Math.max(1, args.limit))

        const projected: TaskViewForModel[] = []
        for (const t of view.tasks) {
          const p = projectTaskForModel(t, tasksById, depsByTaskId, actorsById)
          if (!p) continue
          if (args.status !== undefined && p.status !== args.status) continue
          if (ownerFilter !== undefined && p.owner !== ownerFilter) continue
          if (args.unowned === true && p.owner !== undefined) continue
          if (args.ready !== undefined && p.ready !== args.ready) continue
          projected.push(p)
        }

        const slice = projected.slice(cursor, cursor + limit)
        const nextCursor = cursor + limit < projected.length ? cursor + limit : undefined
        return {
          tasks: slice,
          ...(nextCursor === undefined ? {} : { nextCursor }),
        }
      },
    }),

  // ---------------------------------------------------------------------------
  // 6. `room_task_get` (L2 §3.2)
  // ---------------------------------------------------------------------------
    defineTool({
      name: 'room_task_get',
      description: 'Read full details, dependencies, writeScopes, and overlap warnings of a single room task.',
      parameters: {
        task_id: { type: 'string', required: true, description: 'Task ID such as "task-1".' },
      },
      isConcurrencySafe: () => true,
      output: {
        schema: TASK_VIEW_OUTPUT_SCHEMA,
        render: (_args, value) => {
          const prefix = isRoomOnline(deps.getRoomNode()) ? '' : `${STALE_OFFLINE_BANNER}\n`
          return [{ type: 'text', text: `${prefix}${JSON.stringify(value)}` }]
        },
      },
      async execute(args) {
        const { view } = requireNode()
        const taskId = args.task_id.trim() as TaskId
        const found = view.tasks.find(t => t.taskId === taskId)
        if (!found) {
          throw new Error(`Task ${taskId} not found`)
        }
        return projectSingleTask(found, undefined, view)
      },
    }),

  // ---------------------------------------------------------------------------
  // 7. `room_task_update` (L1 §6, L2 §3.2)
  // ---------------------------------------------------------------------------
    defineTool({
      name: 'room_task_update',
      description:
        'Transition or edit a room task using optimistic concurrency (expected_revision). Actions: claim, assign, handoff, release, submit_review, approve, request_changes, complete, edit, set_dependencies, cancel, delete.',
      parameters: {
        task_id: { type: 'string', required: true, description: 'Target task ID (e.g. "task-1").' },
        expected_revision: { type: 'integer', required: true, description: 'Current revision for CAS check.' },
        action: {
          type: 'string',
          required: true,
          enum: [
            'claim',
            'assign',
            'handoff',
            'release',
            'submit_review',
            'approve',
            'request_changes',
            'complete',
            'edit',
            'set_dependencies',
            'cancel',
            'delete',
          ],
          description: 'Task transition action.',
        },
        owner: { type: 'string', description: 'Target handle for assign or handoff.' },
        reviewer: { type: 'string', description: 'Reviewer handle for submit_review.' },
        note: { type: 'string', description: 'Required note for handoff or request_changes.' },
        result_summary: { type: 'string', description: 'Required summary for approve or complete.' },
        git_ref: {
          type: 'object',
          additionalProperties: false,
          properties: {
            repo: { type: 'string' },
            branch: { type: 'string' },
            commit: { type: 'string' },
            pr_url: { type: 'string' },
          },
          description: 'Optional Git branch/commit/PR metadata for submit_review or complete.',
        },
        subject: { type: 'string', description: 'Updated subject for edit.' },
        description: { type: 'string', description: 'Updated description for edit.' },
        write_scopes: { type: 'array', items: { type: 'string' }, description: 'Updated writeScopes for edit.' },
        blocked_by: {
          type: 'array',
          items: { type: 'string' },
          description: 'Complete replacement dependency list for set_dependencies.',
        },
      },
      output: {
        schema: {
          oneOf: [
            TASK_VIEW_OUTPUT_SCHEMA,
            {
              type: 'object',
              additionalProperties: false,
              properties: {
                deleted: { type: 'boolean', const: true, required: true },
                id: { type: 'string', required: true },
                revision: { type: 'integer', required: true },
              },
            },
          ],
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args) {
        const { node, online, view } = requireNode()
        if (!online) {
          throw new Error('room is offline; reconnect before calling room_task_update')
        }
        const taskId = args.task_id.trim() as TaskId
        const mapGitRef = (): GitRef | undefined => {
          if (!args.git_ref) return undefined
          return {
            ...(args.git_ref.repo ? { repo: args.git_ref.repo } : {}),
            ...(args.git_ref.branch ? { branch: args.git_ref.branch } : {}),
            ...(args.git_ref.commit ? { commit: args.git_ref.commit } : {}),
            ...(args.git_ref.pr_url ? { prUrl: args.git_ref.pr_url } : {}),
          }
        }

        let transition: TaskTransition
        switch (args.action) {
          case 'claim':
            transition = { action: 'claim' }
            break
          case 'release':
            transition = { action: 'release' }
            break
          case 'cancel':
            transition = { action: 'cancel' }
            break
          case 'delete':
            transition = { action: 'delete' }
            break
          case 'assign': {
            if (!args.owner) throw new Error('action "assign" requires parameter "owner"')
            const target = resolveActorByHandleOrThrow(view, args.owner, 'owner')
            transition = { action: 'assign', ownerActorId: target.actorId }
            break
          }
          case 'handoff': {
            if (!args.owner || !args.note) throw new Error('action "handoff" requires parameters "owner" and "note"')
            const target = resolveActorByHandleOrThrow(view, args.owner, 'handoff owner')
            transition = { action: 'handoff', ownerActorId: target.actorId, handoffNote: args.note }
            break
          }
          case 'submit_review': {
            const reviewer = args.reviewer ? resolveActorByHandleOrThrow(view, args.reviewer, 'reviewer') : undefined
            const gitRef = mapGitRef()
            transition = {
              action: 'submit_review',
              ...(reviewer ? { reviewerActorId: reviewer.actorId } : {}),
              ...(gitRef ? { gitRef } : {}),
            }
            break
          }
          case 'approve': {
            if (!args.result_summary) throw new Error('action "approve" requires parameter "result_summary"')
            transition = { action: 'approve', resultSummary: args.result_summary }
            break
          }
          case 'request_changes': {
            if (!args.note) throw new Error('action "request_changes" requires parameter "note"')
            transition = { action: 'request_changes', note: args.note }
            break
          }
          case 'complete': {
            if (!args.result_summary) throw new Error('action "complete" requires parameter "result_summary"')
            const gitRef = mapGitRef()
            transition = {
              action: 'complete',
              resultSummary: args.result_summary,
              ...(gitRef ? { gitRef } : {}),
            }
            break
          }
          case 'edit': {
            if (args.subject === undefined && args.description === undefined && args.write_scopes === undefined) {
              throw new Error('action "edit" requires at least one of "subject", "description", or "write_scopes"')
            }
            transition = {
              action: 'edit',
              ...(args.subject === undefined ? {} : { subject: args.subject }),
              ...(args.description === undefined ? {} : { description: args.description }),
              ...(args.write_scopes === undefined ? {} : { writeScopes: [...args.write_scopes] }),
            }
            break
          }
          case 'set_dependencies': {
            if (args.blocked_by === undefined) {
              throw new Error('action "set_dependencies" requires parameter "blocked_by"')
            }
            transition = { action: 'set_dependencies', blockedBy: args.blocked_by as TaskId[] }
            break
          }
        }

        const turnCtx = deps.getTurnContext()
        const res = await node.send(
          deps.selfActorId,
          {
            type: 'task.transition',
            taskId,
            expectedRevision: args.expected_revision,
            transition,
          },
          turnCtx.causeSeqs.length > 0 ? { causeSeqs: turnCtx.causeSeqs } : undefined,
        )
        if (res.kind === 'err') {
          throw formatCommandError(res, node.view.current)
        }

        const { task, deps: taskDeps } = res.data as { task: TaskView; deps: TaskDepView[] }
        if (task.status === 'deleted') {
          return {
            deleted: true as const,
            id: task.taskId,
            revision: task.revision,
          }
        }
        return projectSingleTask(task, taskDeps, node.view.current)
      },
    }),

    defineTool({
      name: 'room_read_skill',
      description: 'Read the full SKILL.md instructions for a local skill enabled on this agent.',
      isConcurrencySafe: () => true,
      parameters: {
        skill_id: {
          type: 'string',
          description: 'Skill identifier from the enabled skills index',
          required: true,
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true },
            name: { type: 'string', required: true },
            body_md: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: value.body_md }],
      },
      async execute(args) {
        deps.recheckPermissions()
        if (!deps.readSkill) {
          throw new Error('Local skills are not available for this agent')
        }
        const res = deps.readSkill(args.skill_id)
        if (!res.ok) {
          throw new Error(res.error)
        }
        return {
          id: res.id,
          name: res.name,
          body_md: res.bodyMd,
        }
      },
    }),

  ])
}
