import { z } from 'zod'
import { ChannelIdSchema } from './ids.js'
import {
  ActorViewSchema,
  ChannelViewSchema,
  MemoryDocViewSchema,
  MessageViewSchema,
  NodeViewSchema,
  RoomMetaViewSchema,
  TaskDepViewSchema,
  TaskViewSchema,
  ThreadViewSchema,
} from './views.js'

/** Default number of recent messages per channel included in a fresh baseline snapshot (L1 v6.3 §5.2). */
export const BASELINE_CHANNEL_MESSAGE_LIMIT = 50

/** Maximum serialized UTF-8 byte size of a single `sync.baseline_chunk` frame (<= 128 KiB, L1 v6.3 §5.2). */
export const MAX_BASELINE_CHUNK_BYTES = 128 * 1024

/** Max serialized UTF-8 byte size of a single `DomainEvent` (112 KiB, L1 v6.4 §3.1). */
export const MAX_EVENT_PAYLOAD_BYTES = 112 * 1024

/** Hard wire frame cap enforced by cipher & blind relay (256 KiB, L1 §4.3). */
export const MAX_WIRE_FRAME_BYTES = 256 * 1024

/**
 * Persistent domain events (8 variants, L1 §5.5):
 * Each event carries the full updated row snapshot so `MirrorStore` upserts directly without re-running rules.
 */
export const DomainEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('room.updated'),
    room: RoomMetaViewSchema,
  }),
  z.object({
    type: z.literal('node.upserted'),
    node: NodeViewSchema,
  }),
  z.object({
    type: z.literal('actor.upserted'),
    actor: ActorViewSchema,
  }),
  z.object({
    type: z.literal('channel.upserted'),
    channel: ChannelViewSchema,
  }),
  z.object({
    type: z.literal('thread.upserted'),
    thread: ThreadViewSchema,
  }),
  z.object({
    type: z.literal('message.posted'),
    message: MessageViewSchema,
    thread: ThreadViewSchema.optional(),
  }),
  z.object({
    type: z.literal('task.upserted'),
    task: TaskViewSchema,
    deps: z.array(TaskDepViewSchema),
  }),
  z.object({
    type: z.literal('memory.upserted'),
    doc: MemoryDocViewSchema,
  }),
])
export type DomainEvent = z.infer<typeof DomainEventSchema>

/**
 * Baseline snapshot slices (5 variants, L1 §5.2).
 * Oversized slices are split across consecutive `sync.baseline_chunk` frames (`index = 0` resets mirror tables).
 */
export const BaselinePartSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('room'),
    room: RoomMetaViewSchema,
    nodes: z.array(NodeViewSchema),
    actors: z.array(ActorViewSchema),
  }),
  z.object({
    type: z.literal('channels'),
    channels: z.array(ChannelViewSchema),
    threads: z.array(ThreadViewSchema),
  }),
  z.object({
    type: z.literal('messages'),
    channelId: ChannelIdSchema,
    messages: z.array(MessageViewSchema),
  }),
  z.object({
    type: z.literal('tasks'),
    tasks: z.array(TaskViewSchema),
    deps: z.array(TaskDepViewSchema),
  }),
  z.object({
    type: z.literal('memory'),
    docs: z.array(MemoryDocViewSchema),
  }),
])
export type BaselinePart = z.infer<typeof BaselinePartSchema>
