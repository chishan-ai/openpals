import { z } from 'zod'

declare const roomIdBrand: unique symbol
declare const nodeIdBrand: unique symbol
declare const actorIdBrand: unique symbol
declare const handleBrand: unique symbol
declare const channelIdBrand: unique symbol
declare const threadIdBrand: unique symbol
declare const messageIdBrand: unique symbol
declare const taskIdBrand: unique symbol

export type RoomId = string & { readonly [roomIdBrand]: true }
export type NodeId = string & { readonly [nodeIdBrand]: true }
export type ActorId = string & { readonly [actorIdBrand]: true }
export type Handle = string & { readonly [handleBrand]: true }
export type ChannelId = string & { readonly [channelIdBrand]: true }
export type ThreadId = string & { readonly [threadIdBrand]: true }
export type MessageId = string & { readonly [messageIdBrand]: true }
export type TaskId = string & { readonly [taskIdBrand]: true }

export const HandleSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{1,31}$/)

export const P0ClientFrameSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('p0.ping'),
    id: z.string().min(1),
    ts: z.number(),
  }),
  z.object({
    kind: z.literal('p0.status'),
  }),
  z.object({
    kind: z.literal('p0.bind_test_agent'),
    workspacePath: z.string().min(1),
    handle: z.string().default('test-agent'),
  }),
  z.object({
    kind: z.literal('p0.trigger_wakeup'),
    mode: z.enum(['followup', 'steer', 'notice']),
    text: z.string().min(1),
    triggerSeq: z.number().int().nonnegative().default(1),
  }),
])

export type P0ClientFrame = z.infer<typeof P0ClientFrameSchema>

export const P0ServerFrameSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('p0.pong'),
    id: z.string().min(1),
    ts: z.number(),
    serverTs: z.number(),
  }),
  z.object({
    kind: z.literal('p0.snapshot'),
    sqliteOk: z.boolean(),
    sqliteFtsHits: z.number().int().nonnegative(),
    workerPort: z.number().int().nonnegative(),
    boundSessionId: z.string().nullable(),
    unreadMentions: z.number().int().nonnegative(),
    activities: z.array(z.string()),
    lastError: z.string().optional(),
  }),
])

export type P0ServerFrame = z.infer<typeof P0ServerFrameSchema>
