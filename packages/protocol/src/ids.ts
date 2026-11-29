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

function brandedRegex<T extends string>(pattern: RegExp, label: string): z.ZodType<T> {
  return z.string().regex(pattern, `Invalid ${label}`) as unknown as z.ZodType<T>
}

/** RoomId: `room_` + 4..48 lowercase alphanumeric/hyphen/underscore chars (UUIDv7 hex in production). */
export const RoomIdSchema = brandedRegex<RoomId>(/^room_[a-z0-9_-]{2,48}$/, 'RoomId')

/** NodeId: `node_` + exact 16 lowercase hex chars (= SHA-256(ed25519PubKey)[0..16], L1 §1.2). */
export const NodeIdSchema = brandedRegex<NodeId>(/^node_[0-9a-f]{16}$/, 'NodeId')

/** ActorId: `act_` + 2..48 lowercase alphanumeric/hyphen/underscore chars. */
export const ActorIdSchema = brandedRegex<ActorId>(/^act_[a-z0-9_-]{2,48}$/, 'ActorId')

/**
 * Handle: 1..32 chars if starting with a CJK character, or 2..32 chars if starting with `[a-z0-9]`,
 * followed by lowercase ASCII alphanumeric, CJK characters, `_`, or `-` (L1 §1.2).
 */
export const HANDLE_PATTERN = /^(?:[\u3400-\u9fff\uf900-\ufaff][a-z0-9\u3400-\u9fff\uf900-\ufaff_-]{0,31}|[a-z0-9][a-z0-9\u3400-\u9fff\uf900-\ufaff_-]{1,31})$/
export const HandleSchema = brandedRegex<Handle>(HANDLE_PATTERN, 'Handle')

/** ChannelId: `ch_` + 2..48 lowercase alphanumeric/hyphen/underscore chars (default `ch_general`). */
export const ChannelIdSchema = brandedRegex<ChannelId>(/^ch_[a-z0-9_-]{2,48}$/, 'ChannelId')

/** ThreadId: `th_` + 2..48 lowercase alphanumeric/hyphen/underscore chars. */
export const ThreadIdSchema = brandedRegex<ThreadId>(/^th_[a-z0-9_-]{2,48}$/, 'ThreadId')

/** MessageId: `msg_` + 2..48 lowercase alphanumeric/hyphen/underscore chars. */
export const MessageIdSchema = brandedRegex<MessageId>(/^msg_[a-z0-9_-]{2,48}$/, 'MessageId')

/** TaskId: `task-` + positive integer (`task-1`, `task-2`, ..., L1 §1.2). */
export const TaskIdSchema = brandedRegex<TaskId>(/^task-[1-9][0-9]*$/, 'TaskId')

/** Shared memory document slug: `^[A-Za-z0-9._-]{1,64}$` (L2 §3.2). */
export const DocSlugSchema = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/, 'Invalid memory doc slug')

/**
 * Advisory relative write-scope prefix: non-empty, no leading slash/backslash,
 * no NUL bytes, and no `.` or `..` segments (L2 §3.2).
 */
export const WriteScopeSchema = z.string().min(1).max(256).refine((val) => {
  if (val.startsWith('/') || val.startsWith('\\') || val.includes('\0') || val.includes('\\')) {
    return false
  }
  const parts = val.replace(/\/+$/g, '').split('/')
  return parts.length > 0 && parts.every(seg => seg !== '' && seg !== '.' && seg !== '..')
}, 'write_scopes entry must be a normalized relative path without ".." segments')

/** Generate a sortable RFC 9562 UUIDv7 32-hex string using Web Crypto (`globalThis.crypto`). */
export function mintUuidV7Hex(nowMs = Date.now()): string {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  const ts = BigInt(Math.max(0, Math.floor(nowMs)))
  bytes[0] = Number((ts >> 40n) & 0xffn)
  bytes[1] = Number((ts >> 32n) & 0xffn)
  bytes[2] = Number((ts >> 24n) & 0xffn)
  bytes[3] = Number((ts >> 16n) & 0xffn)
  bytes[4] = Number((ts >> 8n) & 0xffn)
  bytes[5] = Number(ts & 0xffn)
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  let hex = ''
  for (const b of bytes) {
    hex += b.toString(16).padStart(2, '0')
  }
  return hex
}

export function createRoomId(nowMs?: number): RoomId {
  return `room_${mintUuidV7Hex(nowMs)}` as RoomId
}

export function createActorId(nowMs?: number): ActorId {
  return `act_${mintUuidV7Hex(nowMs)}` as ActorId
}

export function createChannelId(nowMs?: number): ChannelId {
  return `ch_${mintUuidV7Hex(nowMs)}` as ChannelId
}

export function createThreadId(nowMs?: number): ThreadId {
  return `th_${mintUuidV7Hex(nowMs)}` as ThreadId
}

export function createMessageId(nowMs?: number): MessageId {
  return `msg_${mintUuidV7Hex(nowMs)}` as MessageId
}

export function formatTaskId(num: number): TaskId {
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new RangeError(`Task number must be a positive safe integer, got ${num}`)
  }
  return `task-${num}` as TaskId
}

export const DEFAULT_GENERAL_CHANNEL_ID = 'ch_general' as ChannelId

/**
 * Extract unique `@handle` mentions from Markdown text while ignoring fenced/inline code blocks
 * and email local-parts (e.g. `dev@company.com`), optionally excluding `excludeHandle`.
 * Supports Chinese and mixed CJK/ASCII handles; when `knownHandles` is supplied, also resolves
 * unspaced Chinese prose right after a CJK handle (e.g. `@小林帮我看下接口` -> `小林`).
 */
export function extractMentions(
  bodyMd: string,
  excludeHandle?: string,
  knownHandles?: Iterable<string>,
): Handle[] {
  const withoutFences = bodyMd
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`\n]+`/g, ' ')
  const excluded = excludeHandle?.toLowerCase()
  const knownSet = knownHandles
    ? new Set(Array.from(knownHandles, h => h.toLowerCase()))
    : undefined
  const cjkPrefixes = knownSet
    ? [...knownSet]
        .filter(h => /[\u3400-\u9fff\uf900-\ufaff]$/.test(h))
        .sort((a, b) => b.length - a.length)
    : []

  const seen = new Set<string>()
  const out: Handle[] = []
  const re = /(?<![a-zA-Z0-9._+-])@([a-zA-Z0-9\u3400-\u9fff\uf900-\ufaff][a-zA-Z0-9\u3400-\u9fff\uf900-\ufaff_-]*)/g
  for (const m of withoutFences.matchAll(re)) {
    const rawRun = m[1]?.toLowerCase()
    if (!rawRun) continue

    let matched: string | undefined
    if (knownSet) {
      if (knownSet.has(rawRun)) {
        matched = rawRun
      } else {
        matched = cjkPrefixes.find(prefix => rawRun.startsWith(prefix))
      }
    } else if (HANDLE_PATTERN.test(rawRun)) {
      matched = rawRun
    }

    if (matched !== undefined && matched !== excluded && !seen.has(matched)) {
      seen.add(matched)
      out.push(matched as Handle)
    }
  }
  return out
}
