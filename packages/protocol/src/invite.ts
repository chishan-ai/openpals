import { RoomIdSchema, type RoomId } from './ids.js'
import { InviteModeSchema, type InviteMode } from './views.js'

/** Official managed stateless E2EE blind relay URL (users may override with any self-hosted `openpals-relay`). */
export const DEFAULT_PUBLIC_RELAY_URL = 'wss://relay.openpals.dev'

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const BASE64URL_LOOKUP = new Int16Array(128).fill(-1)
for (let i = 0; i < BASE64URL_ALPHABET.length; i++) {
  BASE64URL_LOOKUP[BASE64URL_ALPHABET.charCodeAt(i)] = i
}

/** Browser & Node portable Base64URL encoder (no padding). */
export function bytesToBase64Url(bytes: Uint8Array): string {
  let out = ''
  let i = 0
  while (i + 2 < bytes.length) {
    const n = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0)
    out += BASE64URL_ALPHABET[(n >> 18) & 63]
    out += BASE64URL_ALPHABET[(n >> 12) & 63]
    out += BASE64URL_ALPHABET[(n >> 6) & 63]
    out += BASE64URL_ALPHABET[n & 63]
    i += 3
  }
  const rem = bytes.length - i
  if (rem === 1) {
    const n = (bytes[i] ?? 0) << 16
    out += BASE64URL_ALPHABET[(n >> 18) & 63]
    out += BASE64URL_ALPHABET[(n >> 12) & 63]
  } else if (rem === 2) {
    const n = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8)
    out += BASE64URL_ALPHABET[(n >> 18) & 63]
    out += BASE64URL_ALPHABET[(n >> 12) & 63]
    out += BASE64URL_ALPHABET[(n >> 6) & 63]
  }
  return out
}

/** Browser & Node portable Base64URL decoder (rejects invalid chars and non-canonical lengths). */
export function base64UrlToBytes(input: string): Uint8Array {
  const clean = input.replace(/=+$/g, '')
  if (clean.length % 4 === 1) {
    throw new Error('Invalid Base64URL length')
  }
  const byteLen = Math.floor((clean.length * 3) / 4)
  const out = new Uint8Array(byteLen)
  let outIdx = 0
  let buffer = 0
  let bits = 0
  for (let i = 0; i < clean.length; i++) {
    const code = clean.charCodeAt(i)
    const val = code < 128 ? (BASE64URL_LOOKUP[code] ?? -1) : -1
    if (val < 0) {
      throw new Error(`Invalid Base64URL character at index ${i}`)
    }
    buffer = (buffer << 6) | val
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out[outIdx++] = (buffer >> bits) & 0xff
    }
  }
  if (bits > 0 && (buffer & ((1 << bits) - 1)) !== 0) {
    throw new Error('Non-canonical Base64URL trailing bits')
  }
  return out
}

export class InvalidInviteError extends Error {
  override readonly name = 'InvalidInviteError'
}

export interface InviteTarget {
  readonly mode: InviteMode
  /** Host:port or domain[:port], e.g. `192.168.1.10:3090`, `[::1]:3090`, `relay.example.com`. */
  readonly authority: string
  readonly roomId: RoomId
  readonly ticketId: string
  /** Hex-encoded SHA-256 prefix (32 hex chars / 128 bits) of captain's Ed25519 public key. */
  readonly captainKeyFp: string
  /** 256-bit (32-byte) pre-shared key extracted from `#psk` fragment, never sent on wire. */
  readonly psk: Uint8Array
  /** Whether outer WebSocket should use `wss://` (`true`) or `ws://` (`false`). */
  readonly tls: boolean
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]' || lower === '::1'
}

/**
 * Parse and validate a `dshm://` invite URI (L1 §1.3):
 * `dshm://<authority>/<roomId>?m=<direct|tunnel|relay>&t=<ticketId>&h=<captainKeyFp>#<psk>`
 */
export function parseInviteUri(rawInvite: string): InviteTarget {
  const trimmed = rawInvite.trim()
  if (!trimmed.startsWith('dshm://')) {
    throw new InvalidInviteError('Invite URI must start with dshm://')
  }
  const hashIdx = trimmed.indexOf('#')
  if (hashIdx === -1) {
    throw new InvalidInviteError('Invite URI is missing #psk fragment')
  }
  const withoutHash = trimmed.slice(0, hashIdx)
  const pskPart = trimmed.slice(hashIdx + 1)
  if (pskPart.length === 0 || pskPart.includes('#')) {
    throw new InvalidInviteError('Invite URI #psk fragment is malformed')
  }

  let parsedUrl: URL
  try {
    // Parse with `http://` scheme substitute so standard WHATWG URL handles IPv4, IPv6 `[::1]:3090`, ports, and query.
    parsedUrl = new URL(`http://${withoutHash.slice('dshm://'.length)}`)
  } catch (err) {
    throw new InvalidInviteError(`Malformed invite authority or path: ${String(err)}`)
  }

  if (parsedUrl.username !== '' || parsedUrl.password !== '') {
    throw new InvalidInviteError('Invite URI must not contain userinfo credentials')
  }
  const authority = parsedUrl.host
  if (authority === '') {
    throw new InvalidInviteError('Invite URI is missing authority host')
  }
  if (rawInvite.includes(':0/') || parsedUrl.port === '0') {
    throw new InvalidInviteError('Invite URI port must not be 0')
  }

  const pathSegments = parsedUrl.pathname.split('/').filter(Boolean)
  if (pathSegments.length !== 1) {
    throw new InvalidInviteError('Invite URI path must contain exactly /<roomId>')
  }
  const roomParsed = RoomIdSchema.safeParse(pathSegments[0])
  if (!roomParsed.success) {
    throw new InvalidInviteError(`Invalid roomId in invite URI: ${pathSegments[0]}`)
  }

  for (const key of ['m', 't', 'h', 'tls']) {
    if (parsedUrl.searchParams.getAll(key).length > 1) {
      throw new InvalidInviteError(`Duplicate query parameter "${key}" in invite URI`)
    }
  }

  const modeParsed = InviteModeSchema.safeParse(parsedUrl.searchParams.get('m'))
  if (!modeParsed.success) {
    throw new InvalidInviteError('Invite URI query parameter "m" must be direct, tunnel, or relay')
  }
  const mode = modeParsed.data

  const ticketId = parsedUrl.searchParams.get('t') ?? ''
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(ticketId)) {
    throw new InvalidInviteError('Invite URI query parameter "t" (ticketId) is missing or invalid')
  }

  const captainKeyFp = (parsedUrl.searchParams.get('h') ?? '').toLowerCase()
  if (!/^[0-9a-f]{16,64}$/.test(captainKeyFp) || captainKeyFp.length % 2 !== 0) {
    throw new InvalidInviteError('Invite URI query parameter "h" (captainKeyFp) must be 16..64 even hex chars')
  }

  let psk: Uint8Array
  try {
    psk = base64UrlToBytes(pskPart)
  } catch (err) {
    throw new InvalidInviteError(`Invite URI #psk is not valid Base64URL: ${String(err)}`)
  }
  if (psk.byteLength !== 32) {
    throw new InvalidInviteError(`Invite URI #psk must decode to 32 bytes (256 bits), got ${psk.byteLength}`)
  }

  const tlsParam = parsedUrl.searchParams.get('tls')
  const defaultTls = mode === 'direct' ? false : !isLoopbackHost(parsedUrl.hostname)
  const tls = tlsParam === '1' ? true : tlsParam === '0' ? false : defaultTls

  return {
    mode,
    authority,
    roomId: roomParsed.data,
    ticketId,
    captainKeyFp,
    psk,
    tls,
  }
}

/** Format a canonical `dshm://` invite URI (L1 §1.3). */
export function formatInviteUri(input: {
  mode: InviteMode
  authority: string
  roomId: RoomId
  ticketId: string
  captainKeyFp: string
  psk: Uint8Array
  tls?: boolean
}): string {
  if (input.psk.byteLength !== 32) {
    throw new InvalidInviteError(`PSK must be 32 bytes, got ${input.psk.byteLength}`)
  }
  const probeUrl = new URL(`http://${input.authority}`)
  const defaultTls = input.mode === 'direct' ? false : !isLoopbackHost(probeUrl.hostname)
  const params = new URLSearchParams({
    m: input.mode,
    t: input.ticketId,
    h: input.captainKeyFp.toLowerCase(),
  })
  if (input.tls !== undefined && input.tls !== defaultTls) {
    params.set('tls', input.tls ? '1' : '0')
  }
  const pskB64 = bytesToBase64Url(input.psk)
  return `dshm://${probeUrl.host}/${input.roomId}?${params.toString()}#${pskB64}`
}

/** Build the WebSocket URL (`ws://` or `wss://`) for an `InviteTarget` (never includes `#psk` or query secrets). */
export function resolveInviteWebSocketUrl(target: Pick<InviteTarget, 'authority' | 'tls'>): string {
  const u = new URL(`${target.tls ? 'wss' : 'ws'}://${target.authority}`)
  return `${u.protocol}//${u.host}`
}

/** Strip `#psk` fragment from any URI or free-form text before logging/displaying errors. */
export function redactInviteSecret(text: string): string {
  return text.replace(/(dshm:\/\/[^\s#]+)#[^\s]+/gi, '$1#[REDACTED]')
}
