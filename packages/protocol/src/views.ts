import { z } from 'zod'
import {
  ActorIdSchema,
  ChannelIdSchema,
  DocSlugSchema,
  HandleSchema,
  MessageIdSchema,
  NodeIdSchema,
  RoomIdSchema,
  TaskIdSchema,
  ThreadIdSchema,
  WriteScopeSchema,
} from './ids.js'

export const NodeRoleSchema = z.enum(['captain', 'member'])
export type NodeRole = z.infer<typeof NodeRoleSchema>

export const NodeStatusSchema = z.enum(['active', 'revoked'])
export type NodeStatus = z.infer<typeof NodeStatusSchema>

export const ActorKindSchema = z.enum(['human', 'member_agent', 'resident_agent'])
export type ActorKind = z.infer<typeof ActorKindSchema>

export const ThreadStatusSchema = z.enum(['open', 'resolved'])
export type ThreadStatus = z.infer<typeof ThreadStatusSchema>

export const MessageKindSchema = z.enum(['chat', 'system', 'task_event', 'agent_turn_card'])
export type MessageKind = z.infer<typeof MessageKindSchema>

export const TaskStatusSchema = z.enum([
  'pending',
  'in_progress',
  'in_review',
  'completed',
  'cancelled',
  'deleted',
])
export type TaskStatus = z.infer<typeof TaskStatusSchema>

export const WakeReasonSchema = z.enum([
  'mention',
  'task_assigned',
  'handoff',
  'review_requested',
  'changes_requested',
])
export type WakeReason = z.infer<typeof WakeReasonSchema>

export const AgentActivityPhaseSchema = z.enum([
  'idle',
  'thinking',
  'running_tool',
  'waiting_local_approval',
  'budget_paused',
])
export type AgentActivityPhase = z.infer<typeof AgentActivityPhaseSchema>

export const RoomConnectionStateSchema = z.enum([
  'idle',
  'hosting',
  'connecting',
  'waiting_pairing',
  'connected',
  'host_offline',
])
export type RoomConnectionState = z.infer<typeof RoomConnectionStateSchema>

export const InviteModeSchema = z.enum(['direct', 'tunnel', 'relay'])
export type InviteMode = z.infer<typeof InviteModeSchema>

export const GitRefSchema = z.object({
  repo: z.string().min(1).max(512).optional(),
  branch: z.string().min(1).max(256).optional(),
  commit: z.string().min(1).max(128).optional(),
  prUrl: z.string().min(1).max(1024).optional(),
})
export type GitRef = z.infer<typeof GitRefSchema>

export const MessageBlockSchema = z.object({
  type: z.string().min(1).max(64),
  text: z.string().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
})
export type MessageBlock = z.infer<typeof MessageBlockSchema>

export const RoomMetaViewSchema = z.object({
  roomId: RoomIdSchema,
  name: z.string().min(1).max(120),
  captainNodeId: NodeIdSchema,
  maxAgentHops: z.number().int().min(1).max(50),
  createdAt: z.number().int().nonnegative(),
})
export type RoomMetaView = z.infer<typeof RoomMetaViewSchema>

export const NodeViewSchema = z.object({
  nodeId: NodeIdSchema,
  publicKeyB64: z.string().min(1),
  displayName: z.string().min(1).max(80),
  role: NodeRoleSchema,
  status: NodeStatusSchema,
  joinedAt: z.number().int().nonnegative(),
  lastSeenAt: z.number().int().nonnegative(),
})
export type NodeView = z.infer<typeof NodeViewSchema>

export const ActorViewSchema = z.object({
  actorId: ActorIdSchema,
  nodeId: NodeIdSchema,
  kind: ActorKindSchema,
  ownerHumanActorId: ActorIdSchema.optional(),
  handle: HandleSchema,
  displayName: z.string().min(1).max(80),
  roleSummary: z.string().max(500),
  capabilities: z.array(z.string().min(1).max(64)),
  enabled: z.boolean(),
  residentDailyTokens: z.number().int().positive().optional(),
  residentTokensToday: z.number().int().nonnegative(),
  budgetDayUtc: z.string().max(16),
  createdAt: z.number().int().nonnegative(),
})
export type ActorView = z.infer<typeof ActorViewSchema>

export const ChannelViewSchema = z.object({
  channelId: ChannelIdSchema,
  name: HandleSchema,
  topic: z.string().max(500),
  archived: z.boolean(),
  createdByActorId: ActorIdSchema,
  createdAt: z.number().int().nonnegative(),
})
export type ChannelView = z.infer<typeof ChannelViewSchema>

export const ThreadViewSchema = z.object({
  threadId: ThreadIdSchema,
  channelId: ChannelIdSchema,
  rootMessageId: MessageIdSchema.optional(),
  title: z.string().max(240),
  status: ThreadStatusSchema,
  lastMessageAt: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
})
export type ThreadView = z.infer<typeof ThreadViewSchema>

export const MessageViewSchema = z.object({
  messageId: MessageIdSchema,
  seq: z.number().int().positive(),
  channelId: ChannelIdSchema,
  threadId: ThreadIdSchema.optional(),
  senderActorId: ActorIdSchema,
  kind: MessageKindSchema,
  bodyMd: z.string().max(65_536),
  mentions: z.array(HandleSchema),
  blocks: z.array(MessageBlockSchema),
  hop: z.number().int().nonnegative(),
  wakeSuppressed: z.boolean(),
  createdAt: z.number().int().nonnegative(),
})
export type MessageView = z.infer<typeof MessageViewSchema>

export const TaskViewSchema = z.object({
  taskId: TaskIdSchema,
  revision: z.number().int().positive(),
  subject: z.string().min(1).max(240),
  description: z.string().max(32_768),
  status: TaskStatusSchema,
  ownerActorId: ActorIdSchema.optional(),
  reviewerActorId: ActorIdSchema.optional(),
  creatorActorId: ActorIdSchema,
  sourceThreadId: ThreadIdSchema.optional(),
  writeScopes: z.array(WriteScopeSchema),
  gitRef: GitRefSchema,
  resultSummary: z.string().max(16_384),
  lastHop: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
})
export type TaskView = z.infer<typeof TaskViewSchema>

export const TaskDepViewSchema = z.object({
  taskId: TaskIdSchema,
  dependsOnTaskId: TaskIdSchema,
})
export type TaskDepView = z.infer<typeof TaskDepViewSchema>

export const MemoryDocViewSchema = z.object({
  docSlug: DocSlugSchema,
  title: z.string().min(1).max(240),
  contentMd: z.string().max(131_072),
  revision: z.number().int().positive(),
  pinnedInPrompt: z.boolean(),
  updatedByActorId: ActorIdSchema,
  updatedAt: z.number().int().nonnegative(),
})
export type MemoryDocView = z.infer<typeof MemoryDocViewSchema>

export const WakeViewSchema = z.object({
  wakeId: z.string().min(1).max(80),
  targetActorId: ActorIdSchema,
  reason: WakeReasonSchema,
  triggerSeq: z.number().int().positive(),
  hop: z.number().int().nonnegative(),
  channelId: ChannelIdSchema,
  threadId: ThreadIdSchema.optional(),
  taskId: TaskIdSchema.optional(),
  senderActorId: ActorIdSchema,
})
export type WakeView = z.infer<typeof WakeViewSchema>

export const PendingPairingViewSchema = z.object({
  nodeId: NodeIdSchema,
  displayName: z.string().min(1).max(80),
  sas: z.string().regex(/^\d{6}$/),
  expiresAt: z.number().int().nonnegative(),
  publicKeyFp: z.string().min(8).max(128).optional(),
})
export type PendingPairingView = z.infer<typeof PendingPairingViewSchema>

export const InviteTicketSummarySchema = z.object({
  ticketId: z.string().min(1).max(80).optional(),
  maxUses: z.number().int().positive(),
  usedCount: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
})
export type InviteTicketSummary = z.infer<typeof InviteTicketSummarySchema>

export const InviteStatusViewSchema = z.object({
  openTicketCount: z.number().int().nonnegative(),
  totalMaxUses: z.number().int().nonnegative(),
  totalUsedCount: z.number().int().nonnegative(),
  latestExpiresAt: z.number().int().nonnegative().optional(),
})
export type InviteStatusView = z.infer<typeof InviteStatusViewSchema>

export const AgentPresetOptionSchema = z.object({
  id: z.string().min(1).max(120),
  name: z.string().min(1).max(120),
  description: z.string().max(500).optional(),
  isDefault: z.boolean().optional(),
})
export type AgentPresetOption = z.infer<typeof AgentPresetOptionSchema>

export const LocalRoomSummarySchema = z.object({
  roomId: RoomIdSchema,
  roomName: z.string().min(1).max(120),
  role: NodeRoleSchema,
  mode: InviteModeSchema,
  connection: RoomConnectionStateSchema,
  unreadCount: z.number().int().nonnegative(),
  mentionCount: z.number().int().nonnegative(),
  pendingPairings: z.array(PendingPairingViewSchema),
  localSas: z.string().regex(/^\d{6}$/).optional(),
  lastError: z.string().optional(),
})
export type LocalRoomSummary = z.infer<typeof LocalRoomSummarySchema>

export const LocalWorkspaceSummarySchema = z.object({
  path: z.string().min(1).max(1024),
  title: z.string().min(1).max(240),
})
export type LocalWorkspaceSummary = z.infer<typeof LocalWorkspaceSummarySchema>

export const LocalAgentBindingSchema = z.object({
  roomId: RoomIdSchema,
  actorId: ActorIdSchema,
  handle: HandleSchema,
  displayName: z.string().min(1).max(80).optional(),
  roleSummary: z.string().max(500),
  sessionId: z.string().min(1),
  workspacePath: z.string().min(1),
  agentPreset: z.string().min(1).optional(),
  dailyTokenLimit: z.number().int().positive().optional(),
  tokensUsedToday: z.number().int().nonnegative().optional(),
  sharedWorkspace: z.boolean(),
})
export type LocalAgentBinding = z.infer<typeof LocalAgentBindingSchema>

export const ModelVisibleTaskStatusSchema = z.enum([
  'pending',
  'in_progress',
  'in_review',
  'completed',
  'cancelled',
])
export type ModelVisibleTaskStatus = z.infer<typeof ModelVisibleTaskStatusSchema>

export const TaskViewForModelSchema = z.object({
  id: z.string().min(1),
  revision: z.number().int().positive(),
  subject: z.string(),
  description: z.string(),
  status: ModelVisibleTaskStatusSchema,
  owner: z.string().optional(),
  reviewer: z.string().optional(),
  creator: z.string(),
  blockedBy: z.array(z.string()),
  writeScopes: z.array(z.string()),
  ready: z.boolean(),
  writeScopeWarnings: z.array(z.string()),
  gitRef: GitRefSchema.optional(),
  resultSummary: z.string().optional(),
})
export type TaskViewForModel = z.infer<typeof TaskViewForModelSchema>
