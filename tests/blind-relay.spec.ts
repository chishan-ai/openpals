import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import TeamService from '@deepseek-ai/dsh-agent-team'
import * as ToolAgentTeam from '@deepseek-ai/dsh-tool-agent-team'
import { brandString } from '@deepseek-ai/dsh-brand'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import LlmRuntime, {
  LlmAdapter,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import SessionStore, { type SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as ToolSubagentControl from '@deepseek-ai/dsh-tool-subagent-control'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import { WorkingDirectoryService } from '@deepseek-ai/dsh-working-directory'
import { DEFAULT_GENERAL_CHANNEL_ID, type Handle } from '@dsh-multiplayer/protocol'
import {
  BlindRelayServer,
  startBlindRelayServer,
  type ObservedRelayFrame,
} from '../packages/relay/lib/index.js'
import MultiplayerHostService, {
  RelayConnectError,
  RelayTransport,
  type Config as HostConfig,
} from '../packages/host/lib/index.js'

type StepResponder = (req: GenerateOptions, callIndex: number) => StreamChunk[] | Promise<StreamChunk[]>

class ScriptedModelAdapter extends LlmAdapter {
  constructor(private readonly responder: StepResponder) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const chunks = await this.responder(options, 0)
    for (const chunk of chunks) {
      yield chunk
    }
  }
}

function textChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function toolCallChunks(calls: Array<{ id: string; name: string; args: Record<string, unknown> }>): StreamChunk[] {
  const out: StreamChunk[] = []
  calls.forEach((c, idx) => {
    out.push({ type: 'block-start', index: idx, blockType: 'tool-call' })
    out.push({
      type: 'block-end',
      index: idx,
      block: {
        type: 'tool-call',
        id: brandString<ToolCallId>(c.id),
        name: c.name,
        arguments: JSON.stringify(c.args),
      },
    })
  })
  out.push({ type: 'usage', usage: { inputTokens: 15, outputTokens: 10, totalTokens: 25 } })
  out.push({ type: 'finish', reason: { kind: 'tool-calls' } })
  return out
}

function shannonEntropyBitsPerByte(bytes: Uint8Array): number {
  if (bytes.byteLength === 0) return 0
  const counts = new Uint32Array(256)
  for (const b of bytes) counts[b]!++
  let entropy = 0
  const len = bytes.byteLength
  for (let i = 0; i < 256; i++) {
    const c = counts[i]!
    if (c === 0) continue
    const p = c / len
    entropy -= p * Math.log2(p)
  }
  return entropy
}

async function waitFor<T>(read: () => T | undefined | false, timeoutMs = 8_000, stepMs = 20): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = read()
    if (val !== undefined && val !== false) return val
    await new Promise(r => setTimeout(r, stepMs))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
}

function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  if (agent.status === 'idle') return Promise.resolve()
  return new Promise((resolve) => {
    const off = ctx.on('agent/status', ({ agent: a, status }) => {
      if (a === agent && status === 'idle') {
        off()
        resolve()
      }
    })
  })
}

const activeContexts: Context[] = []
const activeRelays: BlindRelayServer[] = []
const tempDirs: string[] = []

afterEach(async () => {
  for (const ctx of activeContexts.splice(0).reverse()) {
    await ctx.fiber.dispose()
  }
  for (const r of activeRelays.splice(0).reverse()) {
    await r.close()
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

async function createRelayHostInstance(opts: {
  rootDir?: string
  displayName: string
  relayUrl?: string
  responder?: StepResponder
  hostConfig?: Partial<HostConfig>
}) {
  const rootDir = opts.rootDir ?? mkdtempSync(join(tmpdir(), `dsh-mp-m5b-${opts.displayName.toLowerCase()}-`))
  if (!opts.rootDir) tempDirs.push(rootDir)
  const sessionsDir = join(rootDir, 'sessions')
  const mpDataDir = join(rootDir, 'multiplayer')
  const repoDir = join(rootDir, 'repo')
  mkdirSync(repoDir, { recursive: true })

  const ctx = new Context()
  activeContexts.push(ctx)

  ctx.provide('webServer')
  ;(ctx as unknown as { webServer: unknown }).webServer = {
    register: () => () => {},
    registerUpgrade: () => () => {},
  }
  ctx.provide('agentDefaultModel')
  ;(ctx as unknown as { agentDefaultModel: unknown }).agentDefaultModel = {
    currentSelection: () => ({ provider: 'mock', model: 'mock-1' }),
  }
  ctx.provide('workspaceRegistry')
  ;(ctx as unknown as { workspaceRegistry: unknown }).workspaceRegistry = {
    async create(wsPath: string) {
      return {
        path: wsPath,
        async attachSession(_id: SessionId) {},
        async detachSession(_id: SessionId) {},
      }
    },
    list: () => [],
  }

  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(JsonlPersistence, { root: sessionsDir, compression: 'none' })
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(ApprovalService, { policy: 'ask' })
  await ctx.plugin(SandboxPolicyService)
  await ctx.plugin(CommandRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SessionTitleService, {
    fallbackMaxWords: 8,
    fallbackMaxBytes: 80,
    maxTitleBytes: 200,
  })
  await ctx.plugin(LocalFileSystem)
  await ctx.plugin(WorkingDirectoryService, { defaultDirectory: repoDir })
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(ToolSubagentControl)
  await ctx.plugin(TeamService, { defaultEnabled: true })
  await ctx.plugin(ToolAgentTeam)

  ctx.llm.registerAdapter(['mock'], new ScriptedModelAdapter(opts.responder ?? (() => textChunks('ack'))))

  await ctx.plugin(MultiplayerHostService, {
    dataDir: mpDataDir,
    displayName: opts.displayName,
    listenPort: 0,
    tunnel: 'none',
    coalesceWindowMs: 25,
    ...(opts.relayUrl ? { relayUrl: opts.relayUrl } : {}),
    ...opts.hostConfig,
  })

  return {
    ctx,
    mp: ctx.multiplayer,
    rootDir,
    repoDir,
  }
}

describe('M5b Blind Relay E2EE Transport, Token Rotation & Zero-Inbound Collaboration (T2)', () => {
  it('completes zero-inbound-port pairing, message sync & cross-machine Agent wakeup while keeping relay 100% blind to E2EE ciphertext', async () => {
    const observedFrames: ObservedRelayFrame[] = []
    const relay = await startBlindRelayServer({
      host: '127.0.0.1',
      port: 0,
      onObservedFrame: f => observedFrames.push(f),
    })
    activeRelays.push(relay)

    let b1Step = 0
    const alice = await createRelayHostInstance({
      displayName: 'Alice',
      relayUrl: relay.url,
    })
    const bob = await createRelayHostInstance({
      displayName: 'Bob',
      responder: (req) => {
        if (JSON.stringify(req.messages).includes('Your room handle is \\"@b1-api\\"')) {
          b1Step++
          if (b1Step === 1) {
            return toolCallChunks([
              {
                id: 'b1_send_relay',
                name: 'room_send_message',
                args: { message: 'CONFIDENTIAL_AGENT_REPLY_OVER_BLIND_RELAY_9921' },
              },
            ])
          }
        }
        return textChunks('bob agent done')
      },
    })

    // 1. Host via blind relay — verify NEITHER Alice NOR Bob listens on any inbound port (`workerPort === 0`)!
    const { roomId, invite } = await alice.mp.hostRoom({
      name: 'Secret-Arch-Room',
      mode: 'relay',
      relayUrl: relay.url,
    })
    const pskFragment = invite.split('#')[1]!
    expect(invite).toContain('m=relay')
    expect(alice.mp.manager.workerPort).toBe(0)
    expect(bob.mp.manager.workerPort).toBe(0)

    // 2. Bob joins via relay invite URI -> SAS verification -> Alice approves
    await bob.mp.joinRoom({ inviteUri: invite })
    const alicePairing = await waitFor(() => alice.mp.rooms.current[0]?.pendingPairings[0])
    const bobSas = await waitFor(() => bob.mp.rooms.current[0]?.localSas)
    expect(bobSas).toBe(alicePairing.sas)

    await alice.mp.decidePairing(roomId, alicePairing.nodeId, true)
    await waitFor(() => bob.mp.rooms.current[0]?.connection === 'connected')

    // Still zero inbound ports on both nodes!
    expect(alice.mp.manager.workerPort).toBe(0)
    expect(bob.mp.manager.workerPort).toBe(0)

    // 3. Bind `@b1-api` on Bob, post confidential prompt from Alice, verify Agent reply arrives on Alice!
    const b1Bind = await bob.mp.bindAgent({
      roomId,
      handle: 'b1-api' as Handle,
      displayName: 'Bob Relay API',
      roleSummary: 'Encrypted backend bot',
      workspacePath: bob.repoDir,
    })

    const aliceHuman = alice.mp.manager.getRoomNode(roomId)!.view.current.actors.find(
      a => a.nodeId === alice.mp.manager.identity.nodeId && a.kind === 'human',
    )!
    const sendRes = await alice.mp.command(roomId, aliceHuman.actorId, {
      type: 'message.send',
      channelId: DEFAULT_GENERAL_CHANNEL_ID,
      bodyMd: 'Hey @b1-api TOP_SECRET_LAUNCH_CODE_7744 please reply',
    })
    expect(sendRes.kind).toBe('ack')

    const replyMsg = await waitFor(() =>
      alice.mp.manager
        .getRoomNode(roomId)!
        .readLocalMessages({ channelId: DEFAULT_GENERAL_CHANNEL_ID, limit: 20 })
        .messages.find(m => m.bodyMd.includes('CONFIDENTIAL_AGENT_REPLY_OVER_BLIND_RELAY_9921')),
    )
    expect(replyMsg.senderActorId).toBe(b1Bind.actorId)

    const b1Agent = bob.ctx.agents.get(brandString<SessionId>(b1Bind.sessionId))!
    await waitForIdle(bob.ctx, b1Agent)

    // 4. Packet capture audit on the relay:
    //    - ZERO occurrences of `#psk`, room name, handles, or plaintext message bodies in ANY control or binary frame!
    //    - Combined binary ciphertext payloads exhibit high Shannon entropy (> 7.0 bits/byte).
    const sensitiveStrings = [
      pskFragment,
      'Secret-Arch-Room',
      'TOP_SECRET_LAUNCH_CODE_7744',
      'CONFIDENTIAL_AGENT_REPLY_OVER_BLIND_RELAY_9921',
      'Bob Relay API',
    ]
    const binaryPayloads: Buffer[] = []
    for (const obs of observedFrames) {
      const asUtf8 = Buffer.from(obs.data).toString('utf8')
      for (const secret of sensitiveStrings) {
        expect(asUtf8).not.toContain(secret)
      }
      if (obs.isBinary && obs.byteLength > 4) {
        binaryPayloads.push(Buffer.from(obs.data.subarray(4)))
      }
    }
    const combinedCiphertext = Buffer.concat(binaryPayloads)
    expect(combinedCiphertext.byteLength).toBeGreaterThan(1_024)
    expect(shannonEntropyBitsPerByte(combinedCiphertext)).toBeGreaterThan(7.0)
  })

  it('enforces PSK rotation without disrupting existing members, rotates relayDoorToken on kickNode, and handles HOST_OFFLINE + captain restart', async () => {
    const relay = await startBlindRelayServer({ host: '127.0.0.1', port: 0 })
    activeRelays.push(relay)

    const alice = await createRelayHostInstance({ displayName: 'Alice', relayUrl: relay.url })
    const bob = await createRelayHostInstance({ displayName: 'Bob' })
    const charlie = await createRelayHostInstance({ displayName: 'Charlie' })
    const dave = await createRelayHostInstance({ displayName: 'Dave' })

    const { roomId, invite: inviteV1 } = await alice.mp.hostRoom({
      name: 'Zero-Trust-Relay',
      mode: 'relay',
      relayUrl: relay.url,
    })

    // 1. Bob & Charlie both join & pair with `inviteV1` (create a second ticket for Charlie)
    await bob.mp.joinRoom({ inviteUri: inviteV1 })
    const pairBob = await waitFor(() => alice.mp.rooms.current[0]?.pendingPairings[0])
    await alice.mp.decidePairing(roomId, pairBob.nodeId, true)
    await waitFor(() => bob.mp.rooms.current[0]?.connection === 'connected')

    const inviteForCharlie = await alice.mp.createInvite(roomId)
    await charlie.mp.joinRoom({ inviteUri: inviteForCharlie })
    const pairCharlie = await waitFor(() => alice.mp.rooms.current[0]?.pendingPairings[0])
    await alice.mp.decidePairing(roomId, pairCharlie.nodeId, true)
    await waitFor(() => charlie.mp.rooms.current[0]?.connection === 'connected')

    const oldDoorToken = bob.mp.manager.registry.get(roomId)!.relayDoorToken!
    expect(charlie.mp.manager.registry.get(roomId)!.relayDoorToken).toBe(oldDoorToken)

    // 2. Rotate PSK (`revokeInvites({ rotatePsk: true })`):
    //    - Dave using stale `inviteForCharlie` (or fresh ticket with old PSK) is rejected at outer relay (`UNAUTHORIZED`)!
    const staleInvite = await alice.mp.createInvite(roomId)
    await alice.mp.revokeInvites(roomId, { rotatePsk: true })
    // Give `hub-worker` -> relay `host_update_tokens` a moment to settle
    await new Promise(r => setTimeout(r, 40))

    await dave.mp.joinRoom({ inviteUri: staleInvite })
    await waitFor(() => dave.mp.rooms.current[0]?.lastError?.includes('UNAUTHORIZED'))
    expect(dave.mp.rooms.current[0]?.connection).toBe('idle')

    //    - Meanwhile existing member Bob restarts and reconnects seamlessly via `relayDoorToken`!
    const bobRoot = bob.rootDir
    await bob.ctx.fiber.dispose()
    activeContexts.splice(activeContexts.indexOf(bob.ctx), 1)
    const bobReconnected = await createRelayHostInstance({ rootDir: bobRoot, displayName: 'Bob' })
    await waitFor(() => bobReconnected.mp.rooms.current.find(r => r.roomId === roomId)?.connection === 'connected')

    // 3. Kick Charlie (`kickNode`):
    //    - Online Bob receives the rotated `newDoorToken` in `rooms_registry.json`!
    //    - Kicked Charlie keeps `oldDoorToken` and is blocked at the outer blind relay (`UNAUTHORIZED`)!
    const charlieNodeId = charlie.mp.manager.identity.nodeId
    await alice.mp.kickNode(roomId, charlieNodeId)

    const bobNewDoorToken = await waitFor(() => {
      const tok = bobReconnected.mp.manager.registry.get(roomId)?.relayDoorToken
      return tok && tok !== oldDoorToken ? tok : undefined
    })
    expect(bobNewDoorToken).not.toBe(oldDoorToken)
    expect(charlie.mp.manager.registry.get(roomId)?.relayDoorToken).toBe(oldDoorToken)

    await waitFor(() => charlie.mp.rooms.current.find(r => r.roomId === roomId)?.connection === 'idle')

    // Verify directly via `RelayTransport` that Charlie's `oldDoorToken` is rejected at the relay gate with `UNAUTHORIZED`!
    const probeTransport = new RelayTransport()
    await expect(
      probeTransport.connect(
        {
          mode: 'relay',
          authority: new URL(relay.url).host,
          tls: false,
          roomId,
          relayAccessToken: oldDoorToken,
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      name: 'RelayConnectError',
      code: 'UNAUTHORIZED',
    } satisfies Partial<RelayConnectError>)

    // 4. Captain Alice shuts down -> Bob transitions to `host_offline` (with `HOST_OFFLINE` reason);
    //    when Alice restarts on the same `dataDir`, Alice rebinds with persisted `relayHostToken` and Bob auto-recovers!
    const aliceRoot = alice.rootDir
    await alice.ctx.fiber.dispose()
    activeContexts.splice(activeContexts.indexOf(alice.ctx), 1)

    await waitFor(() => bobReconnected.mp.rooms.current.find(r => r.roomId === roomId)?.connection === 'host_offline')

    const aliceRestarted = await createRelayHostInstance({
      rootDir: aliceRoot,
      displayName: 'Alice',
      relayUrl: relay.url,
    })
    await waitFor(() => aliceRestarted.mp.rooms.current.find(r => r.roomId === roomId)?.connection === 'hosting')
    await waitFor(() => bobReconnected.mp.rooms.current.find(r => r.roomId === roomId)?.connection === 'connected')
    expect(aliceRestarted.mp.manager.workerPort).toBe(0)
  })
})
