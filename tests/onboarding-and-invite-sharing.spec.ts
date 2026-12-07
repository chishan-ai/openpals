import { describe, expect, it } from 'vitest'
import type { ConnectionWebSocket } from '@deepseek-ai/dsh-client-connection/client'
import type { BrowserUpstreamFrame, RoomId } from 'openpals-protocol'
import {
  extractInviteUri,
  formatTeamInviteMessage,
  getSoloSandboxPreset,
} from '../packages/client-ui/src/client/invite-share-utils.js'
import { ClientRoomModel } from '../packages/client-ui/src/client/model.js'

function createMockSocket(handler: (frame: BrowserUpstreamFrame, reply: (downstream: unknown) => void) => void) {
  const listeners = {
    open: new Set<(ev: Event) => void>(),
    message: new Set<(ev: MessageEvent) => void>(),
    close: new Set<(ev: CloseEvent) => void>(),
    error: new Set<(ev: Event) => void>(),
  }
  const sent: BrowserUpstreamFrame[] = []
  let readyState = 1

  const reply = (downstream: unknown) => {
    const payload = JSON.stringify(downstream)
    for (const cb of [...listeners.message]) {
      cb({ data: payload } as MessageEvent)
    }
  }

  const socket = {
    get readyState() {
      return readyState
    },
    send(raw: string) {
      const parsed = JSON.parse(raw) as BrowserUpstreamFrame
      sent.push(parsed)
      queueMicrotask(() => handler(parsed, reply))
    },
    close() {
      readyState = 3
    },
    addEventListener(type: string, cb: unknown) {
      ;(listeners as Record<string, Set<unknown>>)[type]?.add(cb)
    },
    removeEventListener(type: string, cb: unknown) {
      ;(listeners as Record<string, Set<unknown>>)[type]?.delete(cb)
    },
  } as unknown as ConnectionWebSocket

  return { socket, sent, emitOpen: () => listeners.open.forEach(cb => cb({} as Event)) }
}

describe('Onboarding & Viral Invite Sharing (onboarding-and-invite-sharing.md v1.0)', () => {
  const sampleInvite =
    'dshm://relay.openpals.dev/room_01a245f431a071d29c529262c8726d70?m=relay&t=tk_01abc&h=336596c769b753b0394e#lhV0o8xOR_We8S1LS7l4tnQ_amr1r0FdfR4EM3JuHPO'

  describe('formatTeamInviteMessage & extractInviteUri', () => {
    it('formats bilingual team invite cards with install instructions and round-trips cleanly', () => {
      const zhCard = formatTeamInviteMessage({
        inviteUri: sampleInvite,
        roomName: '核心支付联调',
        locale: 'zh',
      })
      expect(zhCard).toContain('核心支付联调')
      expect(zhCard).toContain('openpals')
      expect(zhCard).toContain('npx openpals join')
      expect(zhCard).toContain(sampleInvite)
      expect(extractInviteUri(zhCard)).toBe(sampleInvite)

      const enCard = formatTeamInviteMessage({
        inviteUri: sampleInvite,
        roomName: 'Payments Core',
        locale: 'en',
      })
      expect(enCard).toContain('Payments Core')
      expect(enCard).toContain('openpals')
      expect(enCard).toContain('npx openpals join')
      expect(enCard).toContain(sampleInvite)
      expect(extractInviteUri(enCard)).toBe(sampleInvite)
    })

    it('extracts bare URIs and strips surrounding chat punctuation without corrupting #psk', () => {
      expect(extractInviteUri(sampleInvite)).toBe(sampleInvite)
      expect(extractInviteUri(`  ${sampleInvite}  `)).toBe(sampleInvite)
      expect(extractInviteUri(`快来加入：\`${sampleInvite}\`。`)).toBe(sampleInvite)
      expect(extractInviteUri(`Join here (${sampleInvite})!`)).toBe(sampleInvite)
      expect(extractInviteUri(`链接：「${sampleInvite}」，请查收`)).toBe(sampleInvite)
    })

    it('returns null for invalid or non-dshm text', () => {
      expect(extractInviteUri('')).toBeNull()
      expect(extractInviteUri('https://example.com/room')).toBeNull()
      expect(extractInviteUri('dshm://')).toBeNull()
      expect(extractInviteUri('just a regular chat message')).toBeNull()
    })
  })

  describe('ClientRoomModel.launchSoloSandboxRoom', () => {
    it('hosts a local direct room, binds 2 discussion-only agents, prefills prompt, and skips invite modal', async () => {
      const roomId = 'room_0195b8f0a1b27c3d8e9f0123456789ab' as RoomId
      const boundHandles = new Set<string>()
      const mock = createMockSocket((frame, reply) => {
        if (frame.kind === 'registry.host_open') {
          reply({
            kind: 'registry.result',
            reqId: frame.reqId,
            ok: true,
            data: { roomId, invite: sampleInvite },
          })
          return
        }
        if (frame.kind === 'registry.bind_local_agent') {
          if (boundHandles.has(frame.handle)) {
            reply({
              kind: 'registry.result',
              reqId: frame.reqId,
              ok: false,
              error: 'CONFLICT: handle already taken',
            })
            return
          }
          boundHandles.add(frame.handle)
          reply({
            kind: 'registry.result',
            reqId: frame.reqId,
            ok: true,
            data: {
              binding: {
                roomId,
                actorId: `act_${frame.handle}`,
                handle: frame.handle,
                displayName: frame.displayName,
                roleSummary: frame.roleSummary,
                securityMode: 'standard',
                wakeStrategy: 'mention_only',
              },
            },
          })
        }
      })

      const model = new ClientRoomModel(() => mock.socket, { autoConnect: true })
      mock.emitOpen()

      const res = await model.launchSoloSandboxRoom('zh')
      expect(res.roomId).toBe(roomId)

      const hostReq = mock.sent.find(f => f.kind === 'registry.host_open')
      expect(hostReq).toBeDefined()
      if (hostReq?.kind === 'registry.host_open') {
        expect(hostReq.mode).toBe('direct')
        expect(hostReq.name).toBe(getSoloSandboxPreset('zh').roomName)
      }

      const bindReqs = mock.sent.filter(f => f.kind === 'registry.bind_local_agent')
      expect(bindReqs).toHaveLength(2)
      for (const req of bindReqs) {
        if (req.kind === 'registry.bind_local_agent') {
          // Strict local safety invariant: solo sandbox agents are discussion-only (no repo path mounted)
          expect(req.workspacePath).toBeUndefined()
        }
      }
      expect(boundHandles).toEqual(new Set(['fe-dev', 'reviewer']))

      // Never pops InviteDialog and never auto-sends a message (0 unsolicited token burn)
      expect(model.current.dialog).toBeNull()
      expect(model.current.activeRoomId).toBe(roomId)
      expect(model.current.inspectorTab).toBe('members')
      expect(model.current.channelDraftPrefill).toContain('@fe-dev @reviewer')
      expect(mock.sent.some(f => f.kind === 'room.cmd')).toBe(false)

      // Idempotent re-entry: clicking again succeeds even when server returns CONFLICT for existing handles
      const res2 = await model.launchSoloSandboxRoom('en')
      expect(res2.roomId).toBe(roomId)
      expect(model.current.lastError).toBeNull()
      expect(model.current.channelDraftPrefill).toContain('@fe-dev @reviewer')

      model.dispose()
    })
  })
})
