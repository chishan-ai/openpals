import { z } from 'zod'

export * from './ids.js'
export * from './views.js'
export * from './events.js'
export * from './frames.js'
export * from './invite.js'
export * from './local-files.js'

// ============================================================================
// Temporary P0 Compatibility Frames (retained through M5b, retired in M6a/M7
// per `docs/design/development-plan.md` §三)
// ============================================================================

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
