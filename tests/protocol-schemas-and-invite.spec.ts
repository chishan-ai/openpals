import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  BrowserDownstreamFrameSchema,
  BrowserUpstreamFrameSchema,
  CommandFrameSchema,
  DomainEventSchema,
  InvalidInviteError,
  MAX_WIRE_FRAME_BYTES,
  RelayControlFrameSchema,
  WriteScopeSchema,
  base64UrlToBytes,
  bytesToBase64Url,
  createActorId,
  createChannelId,
  createMessageId,
  createRoomId,
  createThreadId,
  decodeRelayDataFrame,
  encodeRelayDataFrame,
  extractMentions,
  formatInviteUri,
  formatTaskId,
  parseInviteUri,
  redactInviteSecret,
  resolveInviteWebSocketUrl,
  type NodeId,
} from '../packages/protocol/lib/index.js'
import { computePublicKeyFingerprint, generateNodeIdentity, generatePsk } from '../packages/protocol/lib/node.js'

describe('M1 Protocol: Browser Purity, Branded IDs, Schemas, and Invite Codec', () => {
  it('ensures browser entry and client-ui bundle contain zero node:* imports', () => {
    const protoLibDir = resolve(import.meta.dirname, '../packages/protocol/lib')
    const protoJsFiles = readdirSync(protoLibDir).filter(f => f.endsWith('.js') && !f.startsWith('node'))
    expect(protoJsFiles).toContain('index.js')
    for (const file of protoJsFiles) {
      const src = readFileSync(resolve(protoLibDir, file), 'utf8')
      expect(src, `${file} leaked a node:* import`).not.toMatch(/node:[a-z0-9_]+/)
    }

    const clientBundle = readFileSync(
      resolve(import.meta.dirname, '../packages/client-ui/lib/client.js'),
      'utf8',
    )
    expect(clientBundle).not.toMatch(/node:[a-z0-9_]+/)
  })

  it('mints lexicographically time-ordered UUIDv7 RoomIds and validates WriteScope paths', () => {
    const r1 = createRoomId(1_700_000_000_000)
    const r2 = createRoomId(1_700_000_005_000)
    expect(r1 < r2).toBe(true)
    expect(formatTaskId(1)).toBe('task-1')
    expect(() => formatTaskId(0)).toThrow(RangeError)

    expect(WriteScopeSchema.safeParse('src/api').success).toBe(true)
    expect(WriteScopeSchema.safeParse('packages/host/src/').success).toBe(true)
    expect(WriteScopeSchema.safeParse('/etc/passwd').success).toBe(false)
    expect(WriteScopeSchema.safeParse('../escape').success).toBe(false)
    expect(WriteScopeSchema.safeParse('src/../secret').success).toBe(false)
    expect(WriteScopeSchema.safeParse('src\\win').success).toBe(false)
  })

  it('round-trips Base64URL for 0..64 byte lengths and rejects invalid inputs', () => {
    for (let len = 0; len <= 64; len++) {
      const buf = new Uint8Array(len)
      for (let i = 0; i < len; i++) buf[i] = (i * 37 + len) & 0xff
      const encoded = bytesToBase64Url(buf)
      expect(encoded).not.toContain('=')
      expect(base64UrlToBytes(encoded)).toEqual(buf)
    }
    expect(() => base64UrlToBytes('abc$')).toThrow()
    expect(() => base64UrlToBytes('a')).toThrow()
    // Non-canonical trailing bits ('AB' has 4 trailing bits = 0001 != 0)
    expect(() => base64UrlToBytes('AB')).toThrow(/Non-canonical/)
  })

  it('round-trips direct, tunnel, relay, and IPv6 dshm:// invite URIs and rejects malformed invites', () => {
    const captain = generateNodeIdentity()
    const fp = computePublicKeyFingerprint(captain.publicKeyRaw)
    const psk = generatePsk()
    const roomId = createRoomId()

    // 1. Direct LAN IPv4
    const directUri = formatInviteUri({
      mode: 'direct',
      authority: '192.168.1.42:3090',
      roomId,
      ticketId: 'tk_direct01',
      captainKeyFp: fp,
      psk,
    })
    const parsedDirect = parseInviteUri(directUri)
    expect(parsedDirect.mode).toBe('direct')
    expect(parsedDirect.authority).toBe('192.168.1.42:3090')
    expect(parsedDirect.roomId).toBe(roomId)
    expect(parsedDirect.ticketId).toBe('tk_direct01')
    expect(parsedDirect.captainKeyFp).toBe(fp)
    expect(parsedDirect.psk).toEqual(psk)
    expect(parsedDirect.tls).toBe(false)
    expect(resolveInviteWebSocketUrl(parsedDirect)).toBe('ws://192.168.1.42:3090')

    // 2. Public relay domain -> defaults to wss://
    const relayUri = formatInviteUri({
      mode: 'relay',
      authority: 'relay.dsh-room.example:443',
      roomId,
      ticketId: 'tk_relay_99',
      captainKeyFp: fp,
      psk,
    })
    const parsedRelay = parseInviteUri(relayUri)
    expect(parsedRelay.mode).toBe('relay')
    expect(parsedRelay.tls).toBe(true)
    expect(resolveInviteWebSocketUrl(parsedRelay)).toBe('wss://relay.dsh-room.example')

    // 3. IPv6 loopback relay -> defaults to ws:// for local test servers
    const ipv6Uri = formatInviteUri({
      mode: 'relay',
      authority: '[::1]:4080',
      roomId,
      ticketId: 'tk_ipv6_1',
      captainKeyFp: fp,
      psk,
    })
    const parsedIpv6 = parseInviteUri(ipv6Uri)
    expect(parsedIpv6.authority).toBe('[::1]:4080')
    expect(parsedIpv6.tls).toBe(false)
    expect(resolveInviteWebSocketUrl(parsedIpv6)).toBe('ws://[::1]:4080')

    // 4. Redaction helper strips #psk cleanly
    expect(redactInviteSecret(`Failed joining ${relayUri} now`)).not.toContain(bytesToBase64Url(psk))
    expect(redactInviteSecret(`Failed joining ${relayUri} now`)).toContain('#[REDACTED]')

    // 5. Invalid invite cases
    expect(() => parseInviteUri('https://127.0.0.1:3090/room_abc?m=direct&t=tk12&h=' + fp + '#abc')).toThrow(InvalidInviteError)
    expect(() => parseInviteUri(directUri.split('#')[0]!)).toThrow(InvalidInviteError)
    expect(() => parseInviteUri(`${directUri.split('#')[0]}#${bytesToBase64Url(new Uint8Array(16))}`)).toThrow(InvalidInviteError)
    expect(() => parseInviteUri(`dshm://127.0.0.1:3090/bad-id?m=direct&t=tk12&h=${fp}#${bytesToBase64Url(psk)}`)).toThrow(InvalidInviteError)
    expect(() => parseInviteUri(`dshm://user:pass@127.0.0.1:3090/${roomId}?m=direct&t=tk12&h=${fp}#${bytesToBase64Url(psk)}`)).toThrow(InvalidInviteError)
    expect(() => parseInviteUri(`dshm://127.0.0.1:3090/${roomId}?m=unknown&t=tk12&h=${fp}#${bytesToBase64Url(psk)}`)).toThrow(InvalidInviteError)
    expect(() => parseInviteUri(`dshm://127.0.0.1:3090/${roomId}?m=direct&t=tk12&h=xyz#${bytesToBase64Url(psk)}`)).toThrow(InvalidInviteError)
    // Duplicate security query parameter pollution & port 0 rejected
    expect(() => parseInviteUri(`dshm://127.0.0.1:3090/${roomId}?m=direct&t=tk12&t=evil&h=${fp}#${bytesToBase64Url(psk)}`)).toThrow(InvalidInviteError)
    expect(() => parseInviteUri(`dshm://127.0.0.1:0/${roomId}?m=direct&t=tk12&h=${fp}#${bytesToBase64Url(psk)}`)).toThrow(InvalidInviteError)
  })

  it('extracts @handle mentions (including CJK and unspaced Chinese prose) while ignoring code blocks, emails, duplicates, and self-mentions', () => {
    const md = [
      '请 @b1-api 和 @a2-qa 看一下（抄送 @b1-api），联系 dev@company.com。',
      '行内 `@fake-inline` 不唤醒，代码块也不唤醒：',
      '```ts',
      '// @fake-block',
      '```',
      '(@alice 自己发的不算)',
    ].join('\n')
    expect(extractMentions(md, 'alice')).toEqual(['b1-api', 'a2-qa'])

    const zhMd = '麻烦 @小林，再请 @阿杰帮我看一下今天新改的结账页接口为什么超时（@小林 已收到）'
    expect(extractMentions(zhMd, '王强', ['王强', '小林', '阿杰', 'alex'])).toEqual(['小林', '阿杰'])
  })

  it('validates DomainEvents, TaskTransitions, BrowserUpstream/Downstream frames, and Relay binary frames', () => {
    const roomId = createRoomId()
    const actorId = createActorId()
    const channelId = createChannelId()
    const threadId = createThreadId()
    const messageId = createMessageId()
    const nodeId = 'node_0123456789abcdef' as NodeId

    // DomainEvent: message.posted with auto-created thread
    const evt = DomainEventSchema.parse({
      type: 'message.posted',
      message: {
        messageId,
        seq: 1,
        channelId,
        threadId,
        senderActorId: actorId,
        kind: 'chat',
        bodyMd: 'Hello @bob-api',
        mentions: ['bob-api'],
        blocks: [],
        hop: 0,
        wakeSuppressed: false,
        createdAt: Date.now(),
      },
      thread: {
        threadId,
        channelId,
        rootMessageId: messageId,
        title: 'API thread',
        status: 'open',
        lastMessageAt: Date.now(),
        createdAt: Date.now(),
      },
    })
    expect(evt.type).toBe('message.posted')

    // TaskTransition: empty `edit` must fail refinement!
    const badEdit = CommandFrameSchema.safeParse({
      kind: 'cmd',
      reqId: 'req_1',
      actorId,
      action: {
        type: 'task.transition',
        taskId: 'task-1',
        expectedRevision: 1,
        transition: { action: 'edit' },
      },
    })
    expect(badEdit.success).toBe(false)

    const goodEdit = CommandFrameSchema.safeParse({
      kind: 'cmd',
      reqId: 'req_2',
      actorId,
      causeSeqs: [10, 11],
      action: {
        type: 'task.transition',
        taskId: 'task-1',
        expectedRevision: 1,
        transition: { action: 'edit', writeScopes: ['packages/protocol'] },
      },
    })
    expect(goodEdit.success).toBe(true)

    // L1 v6.3 BrowserUpstream frames (`registry.ensure_agent_session` & `room.mark_read`)
    expect(
      BrowserUpstreamFrameSchema.safeParse({
        kind: 'registry.ensure_agent_session',
        reqId: 'req_open_1',
        roomId,
        actorId,
      }).success,
    ).toBe(true)
    expect(
      BrowserUpstreamFrameSchema.safeParse({
        kind: 'room.mark_read',
        roomId,
        upToSeq: 42,
      }).success,
    ).toBe(true)

    // BrowserDownstream snapshot
    expect(
      BrowserDownstreamFrameSchema.safeParse({
        kind: 'registry.snapshot',
        rooms: [
          {
            roomId,
            roomName: 'Core Team',
            role: 'captain',
            mode: 'relay',
            connection: 'hosting',
            unreadCount: 0,
            mentionCount: 0,
            pendingPairings: [{ nodeId, displayName: 'Bob', sas: '042819', expiresAt: Date.now() + 60_000 }],
          },
        ],
        bindings: [],
      }).success,
    ).toBe(true)

    // RelayControlFrame + binary data frame codec
    const sha = 'a'.repeat(64)
    expect(
      RelayControlFrameSchema.safeParse({
        type: 'host_bind',
        roomId,
        hostToken: 'host_secret_token_123456',
        joinTokenHash: sha,
        doorTokenHash: sha,
      }).success,
    ).toBe(true)

    const samplePayload = new Uint8Array([10, 20, 30, 40, 50])
    const wire = encodeRelayDataFrame(7, samplePayload)
    const decoded = decodeRelayDataFrame(wire)
    expect(decoded.connId).toBe(7)
    expect([...decoded.payload]).toEqual([10, 20, 30, 40, 50])

    expect(() => encodeRelayDataFrame(0, samplePayload)).toThrow(RangeError)
    expect(() => encodeRelayDataFrame(1, new Uint8Array(MAX_WIRE_FRAME_BYTES + 1))).toThrow(RangeError)
  })
})
