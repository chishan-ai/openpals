import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AgentPublicProfileSchema,
  BrowserUpstreamFrameSchema,
  PublishedSkillSummarySchema,
  type ActorId,
  type Handle,
  type LocalRepoMount,
  type RoomId,
} from 'openpals-protocol'
import {
  AgentBindingsStore,
  AgentBridge,
  AgentSkillManager,
  HUB_SCHEMA_SQL,
  RepoMountsStore,
  RoomHub,
  migrateHubSchema,
} from '../packages/host/src/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Agent Detail Page Phase 1 contracts (agent-detail-page.md v1.1)', () => {
  it('validates PublishedSkillSummary IDs and rejects path separators', () => {
    expect(
      PublishedSkillSummarySchema.safeParse({
        id: 'react-review',
        name: 'React Review',
        description: 'Review React components',
      }).success,
    ).toBe(true)

    expect(
      PublishedSkillSummarySchema.safeParse({
        id: '../etc/passwd',
        name: 'Bad',
        description: 'Traversal attempt',
      }).success,
    ).toBe(false)

    expect(
      PublishedSkillSummarySchema.safeParse({
        id: 'foo/bar',
        name: 'Bad',
        description: 'Slash attempt',
      }).success,
    ).toBe(false)

    const profile = AgentPublicProfileSchema.parse({
      avatar: { kind: 'initials', color: 'indigo' },
      starterPrompts: ['Review PR #12'],
      publishedSkills: [{ id: 'react-review', name: 'React Review', description: 'Checks hooks & i18n' }],
    })
    expect(profile.starterPrompts).toHaveLength(1)
    expect(profile.publishedSkills[0]?.id).toBe('react-review')
  })

  it('migrates legacy Hub SQLite lacking actors.profile_json and preserves profile/enabled on upsert', () => {
    const dir = makeTempDir('openpals-hub-profile-')
    const legacyDbPath = join(dir, 'legacy.sqlite')
    const legacyDb = new DatabaseSync(legacyDbPath)
    // Simulate legacy schema without profile_json
    legacyDb.exec(HUB_SCHEMA_SQL.replace("  profile_json             TEXT NOT NULL DEFAULT '{}',\n", ''))
    migrateHubSchema(legacyDb)
    const cols = legacyDb.prepare('PRAGMA table_info(actors)').all() as Array<{ name: string }>
    expect(cols.some(c => c.name === 'profile_json')).toBe(true)
    legacyDb.close()

    const hub = RoomHub.open(join(dir, 'room.v1.sqlite'), {
      roomId: 'room_01967a8f000070008000000000000001' as RoomId,
      name: 'Profile Test Room',
      captain: {
        nodeId: 'node_0123456789abcdef',
        publicKeyB64: 'Y2FwdGFpbl9wdWJrZXlfMzJfYnl0ZXNfMDAwMDAwMDA=',
        displayName: 'Captain',
      },
    })
    try {
      const captainNodeId = 'node_0123456789abcdef'
      const baseRoom = hub.baseline().parts.find(p => p.type === 'room')
      if (!baseRoom || baseRoom.type !== 'room') throw new Error('Missing room baseline')
      const captainHumanActorId = baseRoom.actors.find(a => a.kind === 'human')!.actorId

      // 1. Create agent with profile
      const createRes = hub.execute(captainNodeId, {
        kind: 'cmd',
        reqId: 'req-create-1',
        actorId: captainHumanActorId,
        action: {
          type: 'actor.upsert_agent',
          handle: 'ajie' as Handle,
          displayName: '阿杰',
          roleSummary: 'Frontend specialist',
          capabilities: ['react', 'ts'],
          profile: {
            avatar: { kind: 'initials', color: 'emerald' },
            starterPrompts: ['Audit this component'],
            publishedSkills: [{ id: 'react-review', name: 'React Review', description: 'Checks React code' }],
          },
        },
      })
      expect(createRes.kind).toBe('ack')
      const createdActor = (createRes as { data: { actor: { actorId: ActorId; profile?: { starterPrompts: string[] } } } }).data.actor
      expect(createdActor.profile?.starterPrompts).toEqual(['Audit this component'])

      // 2. Disable agent
      const disableRes = hub.execute(captainNodeId, {
        kind: 'cmd',
        reqId: 'req-disable-1',
        actorId: captainHumanActorId,
        action: {
          type: 'actor.set_enabled',
          targetActorId: createdActor.actorId,
          enabled: false,
        },
      })
      expect(disableRes.kind).toBe('ack')

      // 3. Update roleSummary WITHOUT profile & with preserveEnabled=true -> must preserve both profile and enabled=false
      const updateRes = hub.execute(captainNodeId, {
        kind: 'cmd',
        reqId: 'req-update-1',
        actorId: captainHumanActorId,
        action: {
          type: 'actor.upsert_agent',
          actorId: createdActor.actorId,
          handle: 'ajie' as Handle,
          displayName: '阿杰',
          roleSummary: 'Updated frontend role',
          capabilities: ['react', 'ts'],
          preserveEnabled: true,
        },
      })
      expect(updateRes.kind).toBe('ack')
      const updatedActor = (updateRes as { data: { actor: { enabled: boolean; roleSummary: string; profile?: { publishedSkills: Array<{ id: string }> } } } }).data.actor
      expect(updatedActor.enabled).toBe(false)
      expect(updatedActor.roleSummary).toBe('Updated frontend role')
      expect(updatedActor.profile?.publishedSkills[0]?.id).toBe('react-review')
    } finally {
      hub.close()
    }
  })

  it('discovers skills across 3 tiers (agent_local > repo > global) and gates room_read_skill to enabled skills', () => {
    const baseDir = makeTempDir('openpals-skills-base-')
    const globalDir = makeTempDir('openpals-skills-global-')
    const repoDir = makeTempDir('openpals-skills-repo-')
    const roomId = 'room_01967a8f000070008000000000000002' as RoomId
    const actorId = 'act_01967a8f000070008000000000000009' as ActorId

    // Global skill (same id 'shared-skill' + unique 'global-only')
    mkdirSync(join(globalDir, 'shared-skill'), { recursive: true })
    writeFileSync(join(globalDir, 'shared-skill', 'SKILL.md'), '---\nname: Shared Global\ndescription: From global\n---\nGlobal body')
    mkdirSync(join(globalDir, 'global-only'), { recursive: true })
    writeFileSync(join(globalDir, 'global-only', 'SKILL.md'), '---\nname: Global Only\ndescription: Global desc\n---\nGlobal only body')

    // Repo skill overrides global 'shared-skill' + unique 'repo-skill'
    mkdirSync(join(repoDir, '.agents', 'skills', 'shared-skill'), { recursive: true })
    writeFileSync(join(repoDir, '.agents', 'skills', 'shared-skill', 'SKILL.md'), '---\nname: Shared Repo\ndescription: From repo\n---\nRepo body')
    mkdirSync(join(repoDir, '.agents', 'skills', 'repo-skill'), { recursive: true })
    writeFileSync(join(repoDir, '.agents', 'skills', 'repo-skill', 'SKILL.md'), '---\nname: Repo Skill\ndescription: Repo desc\n---\nRepo only body')

    // Agent-local skill overrides repo 'shared-skill'
    const manager = new AgentSkillManager(baseDir, [globalDir])
    const agentSkillsRoot = manager.agentSkillsDir(roomId, actorId)
    mkdirSync(join(agentSkillsRoot, 'shared-skill'), { recursive: true })
    writeFileSync(join(agentSkillsRoot, 'shared-skill', 'SKILL.md'), '---\nname: Shared Agent Local\ndescription: From agent\n---\nAgent body')

    const mounts: LocalRepoMount[] = [
      {
        roomId,
        repoKey: 'web',
        localPath: repoDir,
        vcsKind: 'git',
        isolationMode: 'auto_worktree',
        updatedAt: Date.now(),
      },
    ]

    const list = manager.listForAgent({ roomId, actorId, mounts })
    const shared = list.find(s => s.id === 'shared-skill')
    const repoOnly = list.find(s => s.id === 'repo-skill')
    const globalOnly = list.find(s => s.id === 'global-only')

    expect(shared?.source).toBe('agent_local')
    expect(shared?.name).toBe('Shared Agent Local')
    expect(shared?.enabled).toBe(true)
    expect(repoOnly?.source).toBe('repo')
    expect(repoOnly?.enabled).toBe(true)
    // Global skills are opt-in by default
    expect(globalOnly?.source).toBe('global')
    expect(globalOnly?.enabled).toBe(false)

    // Enabled skill readable; disabled skill blocked
    const okRead = manager.readEnabledSkillBody({ roomId, actorId, mounts, skillId: 'shared-skill' })
    expect(okRead.ok).toBe(true)
    if (okRead.ok) expect(okRead.bodyMd).toContain('Agent body')

    const deniedRead = manager.readEnabledSkillBody({ roomId, actorId, mounts, skillId: 'global-only' })
    expect(deniedRead.ok).toBe(false)

    const traversalRead = manager.readEnabledSkillBody({ roomId, actorId, mounts, skillId: '../shared-skill' })
    expect(traversalRead.ok).toBe(false)
  })

  it('persists local MEMORY.md and detail config updates in AgentBindingsStore', () => {
    const dir = makeTempDir('openpals-bindings-detail-')
    const store = new AgentBindingsStore(dir)
    const roomId = 'room_01967a8f000070008000000000000003' as RoomId
    const actorId = 'act_01967a8f000070008000000000000010' as ActorId

    store.upsert({
      roomId,
      actorId,
      handle: 'ajie' as Handle,
      displayName: '阿杰',
      roleSummary: 'Frontend',
    })

    const mem = store.writeMemory(roomId, actorId, '# Notes\n- Always update zh/en i18n')
    expect(mem.memoryBytes).toBeGreaterThan(0)
    expect(store.readMemory(roomId, actorId)).toContain('Always update zh/en i18n')

    const updated = store.updateConfig(roomId, actorId, {
      securityMode: 'strict',
      customInstructions: 'Prefer concise bullets',
      disabledTools: ['bash'],
      allowedRepoKeys: [],
      dailyTokenLimit: 50_000,
    })
    expect(updated?.securityMode).toBe('strict')
    expect(updated?.customInstructions).toBe('Prefer concise bullets')
    expect(updated?.disabledTools).toEqual(['bash'])
    expect(updated?.allowedRepoKeys).toEqual([])
    expect(updated?.dailyTokenLimit).toBe(50_000)

    // Reload from disk to verify persistence
    const reloaded = new AgentBindingsStore(dir)
    const view = reloaded.get(roomId, actorId)
    expect(view?.securityMode).toBe('strict')
    expect(view?.dailyTokenLimit).toBe(50_000)
    expect(reloaded.readMemory(roomId, actorId)).toContain('Always update zh/en i18n')
  })

  it('enforces Hub-first dual-write, offline rejection for remote fields, local-only offline save, and BrowserUpstreamFrame validation', async () => {
    const dir = makeTempDir('openpals-bridge-detail-')
    const store = new AgentBindingsStore(dir)
    const mounts = new RepoMountsStore(dir)
    const roomId = 'room_01967a8f000070008000000000000004' as RoomId
    const actorId = 'act_01967a8f000070008000000000000011' as ActorId

    store.upsert({
      roomId,
      actorId,
      handle: 'ajie' as Handle,
      displayName: '阿杰',
      roleSummary: 'Frontend',
    })

    // Minimal mock context + offline RoomNode
    const fakeCtx = {
      on: () => () => {},
      inject: () => ({ dispose: () => {} }),
      get: () => undefined,
      tools: { definitions: () => [] },
    } as unknown as Parameters<typeof AgentBridge extends new (o: infer O) => unknown ? (o: O) => void : never>[0]['ctx']

    const bridge = new AgentBridge({
      ctx: fakeCtx,
      bindingsStore: store,
      repoMountsStore: mounts,
      getRoomNode: () => undefined, // simulates offline room
    })
    try {
      // 1. Remote-visible field update MUST fail when room is offline (no split-brain)
      await expect(
        bridge.updateAgentConfig(roomId, actorId, { roleSummary: 'Should fail offline' }),
      ).rejects.toThrow(/offline/i)
      expect(store.get(roomId, actorId)?.roleSummary).toBe('Frontend')

      // 2. Pure local-only fields MUST succeed even while room is offline
      const detail = await bridge.updateAgentConfig(roomId, actorId, {
        securityMode: 'read_only',
        customInstructions: 'Never edit files directly',
        allowedRepoKeys: [],
        dailyTokenLimit: 25_000,
      })
      expect(detail.binding.securityMode).toBe('read_only')
      expect(detail.binding.allowedRepoKeys).toEqual([])
      expect(detail.binding.dailyTokenLimit).toBe(25_000)

      // 3. BrowserUpstreamFrame schema validates new frames
      expect(
        BrowserUpstreamFrameSchema.safeParse({
          kind: 'agent.update_config',
          reqId: 'req-1',
          roomId,
          actorId,
          patch: { securityMode: 'strict', dailyTokenLimit: null },
        }).success,
      ).toBe(true)
      expect(
        BrowserUpstreamFrameSchema.safeParse({
          kind: 'agent.memory_write',
          reqId: 'req-2',
          roomId,
          actorId,
          contentMd: '# Saved memory',
        }).success,
      ).toBe(true)
    } finally {
      bridge.dispose()
    }
  })
})
