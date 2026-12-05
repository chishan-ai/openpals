import { z } from 'zod'
import { BaselinePartSchema, DomainEventSchema, MAX_WIRE_FRAME_BYTES } from './events.js'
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
import {
  ActorViewSchema,
  AgentActivityPhaseSchema,
  AgentAvatarSpecSchema,
  AgentPresetOptionSchema,
  AgentPublicProfileSchema,
  AgentSecurityModeSchema,
  AgentWakeStrategySchema,
  ApprovalDecisionSchema,
  ExecutionRunViewSchema,
  ExecutionStreamEventSchema,
  GitRefSchema,
  InviteModeSchema,
  LocalAgentBindingSchema,
  LocalRepoMountSchema,
  LocalRoomSummarySchema,
  LocalWorkspaceSummarySchema,
  MessageBlockSchema,
  NodeRoleSchema,
  PendingApprovalViewSchema,
  RepoIsolationModeSchema,
  RepoKeySchema,
  SkillIdSchema,
  ThreadStatusSchema,
  WakeViewSchema,
} from './views.js'

// ============================================================================
// 1. Handshake & Authentication Frames (L1 §4.2, L2 §2.3)
// ============================================================================

export const HandshakeModeSchema = z.enum(['join', 'resume'])
export type HandshakeMode = z.infer<typeof HandshakeModeSchema>

export const ClientHelloFrameSchema = z.object({
  v: z.literal(1),
  roomId: RoomIdSchema,
  mode: HandshakeModeSchema,
  ephPubB64: z.string().min(1).max(128),
  nonceB64: z.string().min(1).max(128),
})
export type ClientHelloFrame = z.infer<typeof ClientHelloFrameSchema>

export const ServerHelloFrameSchema = z.object({
  v: z.literal(1),
  ephPubB64: z.string().min(1).max(128),
  nonceB64: z.string().min(1).max(128),
  captainPubKeyB64: z.string().min(1).max(128),
  hostSigB64: z.string().min(1).max(256),
})
export type ServerHelloFrame = z.infer<typeof ServerHelloFrameSchema>

export const AuthRequestFrameSchema = z.object({
  kind: z.literal('auth.request'),
  nodeId: NodeIdSchema,
  pubKeyB64: z.string().min(1).max(128),
  displayName: z.string().trim().min(1).max(80),
  sigB64: z.string().min(1).max(256),
  ticketId: z.string().regex(/^[A-Za-z0-9_-]{4,64}$/).optional(),
})
export type AuthRequestFrame = z.infer<typeof AuthRequestFrameSchema>

export const AuthErrorCodeSchema = z.enum([
  'NODE_REVOKED',
  'INVALID_TICKET',
])
export type AuthErrorCode = z.infer<typeof AuthErrorCodeSchema>

/** `RoomHub.authenticate` decision contract shared with `hub-worker` IPC (L2 §2.3–§2.4). */
export const AuthDecisionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('accepted'),
    role: NodeRoleSchema,
    actor: ActorViewSchema,
    relayDoorToken: z.string().min(1).max(128),
  }),
  z.object({
    kind: z.literal('rejected'),
    code: AuthErrorCodeSchema,
    message: z.string().max(500).optional(),
  }),
])
export type AuthDecision = z.infer<typeof AuthDecisionSchema>

export const AuthResponseFrameSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('auth.accepted'),
    roomId: RoomIdSchema,
    role: NodeRoleSchema,
    actor: ActorViewSchema,
    relayDoorToken: z.string().min(1).max(128),
  }),
  z.object({
    kind: z.literal('auth.rejected'),
    code: AuthErrorCodeSchema,
    message: z.string().max(500).optional(),
  }),
])
export type AuthResponseFrame = z.infer<typeof AuthResponseFrameSchema>

export const HeartbeatFrameSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ping'), ts: z.number().int().nonnegative() }),
  z.object({ kind: z.literal('pong'), ts: z.number().int().nonnegative() }),
])
export type HeartbeatFrame = z.infer<typeof HeartbeatFrameSchema>

// ============================================================================
// 2. Sync, Command, Ephemeral, and Push Frames (L1 §5.2, §6)
// ============================================================================

export const SyncFrameSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('sync.hello'),
    lastAppliedSeq: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal('sync.baseline_chunk'),
    atSeq: z.number().int().nonnegative(),
    index: z.number().int().nonnegative(),
    part: BaselinePartSchema,
  }),
  z.object({
    kind: z.literal('sync.baseline_end'),
    atSeq: z.number().int().nonnegative(),
    totalChunks: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal('sync.catchup_done'),
    headSeq: z.number().int().nonnegative(),
  }),
])
export type SyncFrame = z.infer<typeof SyncFrameSchema>

const utf8Encoder = new TextEncoder()

/** Enforce JSON-escaped UTF-8 byte cap at protocol boundary so valid fields never trip Hub's 112 KiB event cap (L1 v6.5 §3.1). */
function maxJsonUtf8Bytes(maxBytes: number, fieldName: string) {
  return (val: string) => {
    // Subtract 2 for surrounding JSON string quotes
    const escapedBytes = utf8Encoder.encode(JSON.stringify(val)).byteLength - 2
    return escapedBytes <= maxBytes
  }
}

const BodyMdSchema = z.string().trim().min(1).max(65_536)
  .refine(maxJsonUtf8Bytes(64 * 1024, 'bodyMd'), 'message.bodyMd exceeds 64 KiB UTF-8 limit')
const TaskDescriptionSchema = z.string().max(32_768)
  .refine(maxJsonUtf8Bytes(32 * 1024, 'description'), 'task.description exceeds 32 KiB UTF-8 limit')
const TaskNoteSchema = z.string().trim().min(1).max(16_384)
  .refine(maxJsonUtf8Bytes(16 * 1024, 'note'), 'task note/summary exceeds 16 KiB UTF-8 limit')
const MemoryContentSchema = z.string().max(98_304)
  .refine(maxJsonUtf8Bytes(96 * 1024, 'contentMd'), 'memory.contentMd exceeds 96 KiB UTF-8 limit')

const EditTaskTransitionSchema = z.object({
  action: z.literal('edit'),
  subject: z.string().trim().min(1).max(240).optional(),
  description: TaskDescriptionSchema.optional(),
  writeScopes: z.array(WriteScopeSchema).optional(),
}).refine(
  v => v.subject !== undefined || v.description !== undefined || v.writeScopes !== undefined,
  'task edit requires at least one of subject, description, or writeScopes',
)

/** All 12 task state transitions (L1 §5.2 & §6). */
export const TaskTransitionSchema = z.union([
  z.object({ action: z.literal('claim') }),
  z.object({ action: z.literal('assign'), ownerActorId: ActorIdSchema }),
  z.object({
    action: z.literal('handoff'),
    ownerActorId: ActorIdSchema,
    handoffNote: TaskNoteSchema,
  }),
  z.object({ action: z.literal('release') }),
  z.object({
    action: z.literal('submit_review'),
    reviewerActorId: ActorIdSchema.optional(),
    gitRef: GitRefSchema.optional(),
  }),
  z.object({
    action: z.literal('approve'),
    resultSummary: TaskNoteSchema,
  }),
  z.object({
    action: z.literal('request_changes'),
    note: TaskNoteSchema,
  }),
  z.object({
    action: z.literal('complete'),
    resultSummary: TaskNoteSchema,
    gitRef: GitRefSchema.optional(),
  }),
  EditTaskTransitionSchema,
  z.object({
    action: z.literal('set_dependencies'),
    blockedBy: z.array(TaskIdSchema).max(50),
  }),
  z.object({ action: z.literal('cancel') }),
  z.object({ action: z.literal('delete') }),
])
export type TaskTransition = z.infer<typeof TaskTransitionSchema>

/** All 11 room command actions (L1 §5.2). */
export const CommandActionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('message.send'),
    channelId: ChannelIdSchema,
    threadId: ThreadIdSchema.optional(),
    replyToMessageId: MessageIdSchema.optional(),
    bodyMd: BodyMdSchema,
    blocks: z.array(MessageBlockSchema).max(20).optional(),
    suppressImplicitWake: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('thread.set_status'),
    threadId: ThreadIdSchema,
    status: ThreadStatusSchema,
  }),
  z.object({
    type: z.literal('channel.create'),
    name: HandleSchema,
    topic: z.string().max(500).optional(),
  }),
  z.object({
    type: z.literal('task.create'),
    subject: z.string().trim().min(1).max(240),
    description: TaskDescriptionSchema,
    assigneeActorId: ActorIdSchema.optional(),
    reviewerActorId: ActorIdSchema.optional(),
    blockedBy: z.array(TaskIdSchema).max(50).optional(),
    writeScopes: z.array(WriteScopeSchema).max(50).optional(),
    sourceThreadId: ThreadIdSchema.optional(),
  }),
  z.object({
    type: z.literal('task.transition'),
    taskId: TaskIdSchema,
    expectedRevision: z.number().int().positive(),
    transition: TaskTransitionSchema,
  }),
  z.object({
    type: z.literal('memory.write'),
    docSlug: DocSlugSchema,
    expectedRevision: z.number().int().nonnegative(),
    title: z.string().trim().min(1).max(240),
    contentMd: MemoryContentSchema,
    pinnedInPrompt: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('actor.upsert_agent'),
    actorId: ActorIdSchema.optional(),
    handle: HandleSchema,
    displayName: z.string().trim().min(1).max(80),
    roleSummary: z.string().max(500),
    capabilities: z.array(z.string().min(1).max(64)).max(32).optional(),
    profile: AgentPublicProfileSchema.refine(
      val => utf8Encoder.encode(JSON.stringify(val)).byteLength <= 8 * 1024,
      'actor.profile exceeds 8 KiB limit',
    ).optional(),
    preserveEnabled: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('actor.set_enabled'),
    targetActorId: ActorIdSchema,
    enabled: z.boolean(),
  }),
  z.object({
    type: z.literal('wake.ack'),
    wakeIds: z.array(z.string().min(1).max(80)).min(1).max(200),
  }),
  z.object({
    type: z.literal('history.page'),
    channelId: ChannelIdSchema,
    threadId: ThreadIdSchema.optional(),
    beforeSeq: z.number().int().positive().optional(),
    limit: z.number().int().min(1).max(100),
  }),
  z.object({
    type: z.literal('search.messages'),
    query: z.string().trim().min(1).max(500),
    channelId: ChannelIdSchema.optional(),
    threadId: ThreadIdSchema.optional(),
    beforeSeq: z.number().int().positive().optional(),
    limit: z.number().int().min(1).max(100),
  }),
])
export type CommandAction = z.infer<typeof CommandActionSchema>

export const CommandFrameSchema = z.object({
  kind: z.literal('cmd'),
  reqId: z.string().min(1).max(80),
  actorId: ActorIdSchema,
  causeSeqs: z.array(z.number().int().positive()).max(100).optional(),
  action: CommandActionSchema,
})
export type CommandFrame = z.infer<typeof CommandFrameSchema>

export const AgentActivityStateSchema = z.object({
  type: z.literal('agent.activity'),
  actorId: ActorIdSchema,
  phase: AgentActivityPhaseSchema,
  detail: z.string().max(240).optional(),
  threadId: ThreadIdSchema.optional(),
  taskId: TaskIdSchema.optional(),
})
export type AgentActivityState = z.infer<typeof AgentActivityStateSchema>

export const ClientEphemeralFrameSchema = z.object({
  kind: z.literal('ephemeral'),
  state: AgentActivityStateSchema,
})
export type ClientEphemeralFrame = z.infer<typeof ClientEphemeralFrameSchema>

export const CommandErrorCodeSchema = z.enum([
  'CAS_CONFLICT',
  'FORBIDDEN',
  'NOT_FOUND',
  'CYCLE_DETECTED',
  'INVALID_TRANSITION',
  'HANDLE_TAKEN',
  'RATE_LIMITED',
  'VALIDATION_FAILED',
])
export type CommandErrorCode = z.infer<typeof CommandErrorCodeSchema>

export const CommandResultFrameSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('ack'),
    reqId: z.string().min(1).max(80),
    seq: z.number().int().positive().optional(),
    data: z.unknown().optional(),
  }),
  z.object({
    kind: z.literal('err'),
    reqId: z.string().min(1).max(80),
    code: CommandErrorCodeSchema,
    message: z.string().max(1000),
    latest: z.unknown().optional(),
  }),
])
export type CommandResultFrame = z.infer<typeof CommandResultFrameSchema>

export const PushEphemeralStateSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('presence'),
    onlineNodeIds: z.array(NodeIdSchema),
  }),
  z.object({
    type: z.literal('door_token.rotated'),
    relayDoorToken: z.string().min(1).max(128),
  }),
  AgentActivityStateSchema,
])
export type PushEphemeralState = z.infer<typeof PushEphemeralStateSchema>

export const PushFrameSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('evt'),
    seq: z.number().int().positive(),
    event: DomainEventSchema,
  }),
  z.object({
    kind: z.literal('wake'),
    wake: WakeViewSchema,
  }),
  z.object({
    kind: z.literal('ephemeral'),
    state: PushEphemeralStateSchema,
  }),
])
export type PushFrame = z.infer<typeof PushFrameSchema>

/** Post-authentication frames allowed from Member RoomNode -> Captain hub-worker. */
export const PeerToHubFrameSchema = z.union([
  SyncFrameSchema,
  CommandFrameSchema,
  ClientEphemeralFrameSchema,
  HeartbeatFrameSchema,
])
export type PeerToHubFrame = z.infer<typeof PeerToHubFrameSchema>

/** Post-authentication frames allowed from Captain hub-worker -> Member RoomNode. */
export const HubToPeerFrameSchema = z.union([
  SyncFrameSchema,
  CommandResultFrameSchema,
  PushFrameSchema,
  HeartbeatFrameSchema,
])
export type HubToPeerFrame = z.infer<typeof HubToPeerFrameSchema>

// ============================================================================
// 3. Local Browser Multiplexed Channel (`/openpals/ws`, L1 v6.3 §5.4)
// ============================================================================

export const BrowserDownstreamFrameSchema = z.union([
  z.object({
    kind: z.literal('registry.snapshot'),
    localNodeId: NodeIdSchema.optional(),
    rooms: z.array(LocalRoomSummarySchema),
    bindings: z.array(LocalAgentBindingSchema),
    localWorkspaces: z.array(LocalWorkspaceSummarySchema).optional(),
    agentPresets: z.array(AgentPresetOptionSchema).optional(),
    mounts: z.array(LocalRepoMountSchema).optional(),
    executions: z.array(ExecutionRunViewSchema).optional(),
    approvals: z.array(PendingApprovalViewSchema).optional(),
  }),
  z.object({
    kind: z.literal('registry.updated'),
    room: LocalRoomSummarySchema,
  }),
  z.object({
    kind: z.literal('bindings.updated'),
    bindings: z.array(LocalAgentBindingSchema),
  }),
  z.object({
    kind: z.literal('mounts.updated'),
    mounts: z.array(LocalRepoMountSchema),
  }),
  z.object({
    kind: z.literal('executions.updated'),
    executions: z.array(ExecutionRunViewSchema),
  }),
  z.object({
    kind: z.literal('approval.requested'),
    approval: PendingApprovalViewSchema,
  }),
  z.object({
    kind: z.literal('approval.resolved'),
    approvalId: z.string().min(1).max(120),
    decision: z.string().min(1).max(64),
  }),
  z.object({
    kind: z.literal('execution.stream'),
    runId: z.string().min(1).max(160),
    event: ExecutionStreamEventSchema,
  }),
  z.object({
    kind: z.literal('registry.result'),
    reqId: z.string().min(1).max(80),
    ok: z.literal(true),
    data: z.unknown().optional(),
  }),
  z.object({
    kind: z.literal('registry.result'),
    reqId: z.string().min(1).max(80),
    ok: z.literal(false),
    error: z.string().max(1000),
  }),
  z.object({
    kind: z.literal('room.sync'),
    roomId: RoomIdSchema,
    payload: SyncFrameSchema,
  }),
  z.object({
    kind: z.literal('room.push'),
    roomId: RoomIdSchema,
    payload: PushFrameSchema,
  }),
  z.object({
    kind: z.literal('room.cmd_result'),
    roomId: RoomIdSchema,
    result: CommandResultFrameSchema,
  }),
])
export type BrowserDownstreamFrame = z.infer<typeof BrowserDownstreamFrameSchema>

export const BrowserUpstreamFrameSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('room.set_active'),
    roomId: RoomIdSchema.nullable(),
  }),
  z.object({
    kind: z.literal('registry.host_open'),
    reqId: z.string().min(1).max(80),
    name: z.string().trim().min(1).max(120),
    mode: InviteModeSchema,
    relayUrl: z.string().max(512).optional(),
  }),
  z.object({
    kind: z.literal('registry.member_join'),
    reqId: z.string().min(1).max(80),
    inviteUri: z.string().trim().min(1).max(1024),
    displayName: z.string().trim().min(1).max(80).optional(),
  }),
  z.object({
    kind: z.literal('registry.room_leave_or_stop'),
    reqId: z.string().min(1).max(80),
    roomId: RoomIdSchema,
  }),
  z.object({
    kind: z.literal('registry.invite_create'),
    reqId: z.string().min(1).max(80),
    roomId: RoomIdSchema,
    maxUses: z.number().int().min(1).max(1000).optional(),
    ttlHours: z.number().int().min(1).max(8760).optional(),
  }),
  z.object({
    kind: z.literal('registry.invite_status'),
    reqId: z.string().min(1).max(80),
    roomId: RoomIdSchema,
  }),
  z.object({
    kind: z.literal('registry.invite_revoke'),
    reqId: z.string().min(1).max(80),
    roomId: RoomIdSchema,
    rotatePsk: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('registry.node_kick'),
    reqId: z.string().min(1).max(80),
    roomId: RoomIdSchema,
    nodeId: NodeIdSchema,
  }),
  z.object({
    kind: z.literal('registry.bind_local_agent'),
    reqId: z.string().min(1).max(80),
    roomId: RoomIdSchema,
    handle: HandleSchema,
    displayName: z.string().trim().min(1).max(80),
    roleSummary: z.string().max(500),
    workspacePath: z.string().min(1).max(1024).optional(),
    allowedRepoKeys: z.array(RepoKeySchema).optional(),
    agentPreset: z.string().min(1).max(120).optional(),
    dailyTokenLimit: z.number().int().positive().optional(),
  }),
  z.object({
    kind: z.literal('registry.unbind_local_agent'),
    reqId: z.string().min(1).max(80),
    roomId: RoomIdSchema,
    actorId: ActorIdSchema,
  }),
  z.object({
    kind: z.literal('registry.ensure_agent_session'),
    reqId: z.string().min(1).max(80),
    roomId: RoomIdSchema,
    actorId: ActorIdSchema,
  }),
  z.object({
    kind: z.literal('registry.list_workspaces'),
    reqId: z.string().min(1).max(80),
  }),
  z.object({
    kind: z.literal('mount.upsert'),
    reqId: z.string().min(1).max(80),
    roomId: RoomIdSchema,
    repoKey: RepoKeySchema.default('default'),
    localPath: z.string().min(1).max(1024),
    isolationMode: RepoIsolationModeSchema.optional(),
    setupCommand: z.string().max(1024).optional(),
    copyFiles: z.array(z.string().min(1).max(256)).max(50).optional(),
    allowLobbyWrite: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('mount.remove'),
    reqId: z.string().min(1).max(80),
    roomId: RoomIdSchema,
    repoKey: RepoKeySchema,
  }),
  z.object({
    kind: z.literal('approval.decide'),
    reqId: z.string().min(1).max(80),
    approvalId: z.string().min(1).max(120),
    decision: ApprovalDecisionSchema,
    reason: z.string().max(500).optional(),
  }),
  z.object({
    kind: z.literal('execution.stop_turn'),
    reqId: z.string().min(1).max(80),
    runId: z.string().min(1).max(160),
  }),
  z.object({
    kind: z.literal('execution.reset_session'),
    reqId: z.string().min(1).max(80),
    runId: z.string().min(1).max(160),
  }),
  z.object({
    kind: z.literal('execution.cleanup_worktree'),
    reqId: z.string().min(1).max(80),
    runId: z.string().min(1).max(160),
    force: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('execution.get_diff'),
    reqId: z.string().min(1).max(80),
    runId: z.string().min(1).max(160),
  }),
  z.object({
    kind: z.literal('execution.subscribe'),
    runId: z.string().min(1).max(160),
  }),
  z.object({
    kind: z.literal('execution.unsubscribe'),
    runId: z.string().min(1).max(160),
  }),
  z.object({
    kind: z.literal('agent.get_detail'),
    reqId: z.string().min(1).max(80),
    roomId: RoomIdSchema,
    actorId: ActorIdSchema,
  }),
  z.object({
    kind: z.literal('agent.update_config'),
    reqId: z.string().min(1).max(80),
    roomId: RoomIdSchema,
    actorId: ActorIdSchema,
    patch: z.object({
      displayName: z.string().trim().min(1).max(80).optional(),
      roleSummary: z.string().max(500).optional(),
      capabilities: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
      avatar: AgentAvatarSpecSchema.nullable().optional(),
      starterPrompts: z.array(z.string().trim().min(1).max(200)).max(6).optional(),
      customInstructions: z.string().max(4_000).optional(),
      agentPreset: z.string().min(1).max(120).nullable().optional(),
      allowedRepoKeys: z.array(RepoKeySchema).max(32).nullable().optional(),
      securityMode: AgentSecurityModeSchema.optional(),
      wakeStrategy: AgentWakeStrategySchema.optional(),
      dailyTokenLimit: z.number().int().positive().nullable().optional(),
      enabledSkillIds: z.array(SkillIdSchema).max(64).optional(),
      publishedSkillIds: z.array(SkillIdSchema).max(20).optional(),
      disabledTools: z.array(z.string().min(1).max(120)).max(64).optional(),
    }),
  }),
  z.object({
    kind: z.literal('agent.memory_write'),
    reqId: z.string().min(1).max(80),
    roomId: RoomIdSchema,
    actorId: ActorIdSchema,
    contentMd: z.string().max(16_384).refine(
      maxJsonUtf8Bytes(16 * 1024, 'memory.contentMd'),
      'agent memory exceeds 16 KiB UTF-8 limit',
    ),
  }),
  z.object({
    kind: z.literal('room.mark_read'),
    roomId: RoomIdSchema,
    upToSeq: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal('room.cmd'),
    roomId: RoomIdSchema,
    frame: CommandFrameSchema,
  }),
])
export type BrowserUpstreamFrame = z.infer<typeof BrowserUpstreamFrameSchema>

// ============================================================================
// 4. Stateless E2EE Blind Relay Protocol (`openpals-relay`, L1 §4.3)
// ============================================================================

const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/)

export const RelayErrorCodeSchema = z.enum([
  'HOST_OFFLINE',
  'UNAUTHORIZED',
  'HOST_TOKEN_MISMATCH',
  'ROOM_LIMIT',
  'RATE_LIMITED',
  'FRAME_TOO_LARGE',
  'BAD_FRAME',
])
export type RelayErrorCode = z.infer<typeof RelayErrorCodeSchema>

export const RelayControlFrameSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('host_bind'),
    roomId: RoomIdSchema,
    hostToken: z.string().min(16).max(128),
    joinTokenHash: Sha256HexSchema,
    doorTokenHash: Sha256HexSchema,
  }),
  z.object({
    type: z.literal('host_bound'),
    roomId: RoomIdSchema,
  }),
  z.object({
    type: z.literal('host_update_tokens'),
    joinTokenHash: Sha256HexSchema,
    doorTokenHash: Sha256HexSchema,
  }),
  z.object({
    type: z.literal('host_kick_conn'),
    connId: z.number().int().positive().max(0xffff_ffff),
  }),
  z.object({
    type: z.literal('client_join'),
    roomId: RoomIdSchema,
    accessToken: z.string().min(16).max(128),
  }),
  z.object({
    type: z.literal('client_joined'),
    roomId: RoomIdSchema,
    connId: z.number().int().positive().max(0xffff_ffff),
  }),
  z.object({
    type: z.literal('peer_open'),
    connId: z.number().int().positive().max(0xffff_ffff),
  }),
  z.object({
    type: z.literal('peer_close'),
    connId: z.number().int().positive().max(0xffff_ffff),
    reason: z.string().max(240).optional(),
  }),
  z.object({
    type: z.literal('relay_error'),
    code: RelayErrorCodeSchema,
    message: z.string().max(500).optional(),
  }),
  z.object({
    type: z.literal('ping'),
    ts: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('pong'),
    ts: z.number().int().nonnegative(),
  }),
])
export type RelayControlFrame = z.infer<typeof RelayControlFrameSchema>

/** Encode binary relay data frame `[connId: uint32BE][payload]` (L1 §4.3). */
export function encodeRelayDataFrame(connId: number, payload: Uint8Array): Uint8Array {
  if (!Number.isInteger(connId) || connId <= 0 || connId > 0xffff_ffff) {
    throw new RangeError(`Invalid relay connId: ${connId}`)
  }
  if (payload.byteLength > MAX_WIRE_FRAME_BYTES) {
    throw new RangeError(`Relay payload exceeds ${MAX_WIRE_FRAME_BYTES} bytes (${payload.byteLength})`)
  }
  const out = new Uint8Array(4 + payload.byteLength)
  new DataView(out.buffer, out.byteOffset, 4).setUint32(0, connId, false)
  out.set(payload, 4)
  return out
}

/** Decode binary relay data frame `[connId: uint32BE][payload]` (L1 §4.3). */
export function decodeRelayDataFrame(frame: Uint8Array): { connId: number; payload: Uint8Array } {
  if (frame.byteLength < 5) {
    throw new RangeError('Relay binary frame is shorter than 5 bytes')
  }
  if (frame.byteLength - 4 > MAX_WIRE_FRAME_BYTES) {
    throw new RangeError(`Relay binary payload exceeds ${MAX_WIRE_FRAME_BYTES} bytes`)
  }
  const connId = new DataView(frame.buffer, frame.byteOffset, 4).getUint32(0, false)
  if (connId === 0) {
    throw new RangeError('Relay connId cannot be 0')
  }
  return {
    connId,
    payload: frame.subarray(4),
  }
}
