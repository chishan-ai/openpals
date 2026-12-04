import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BrowserUpstreamFrameSchema,
  type ActorId,
  type Handle,
  type RepoKey,
  type RoomId,
  type TaskId,
} from 'openpals-protocol'
import {
  AgentBindingsStore,
  cleanupTaskWorktree,
  defaultWorktreeBranch,
  defaultWorktreePath,
  ExecutionsStore,
  inspectExecutionDiff,
  provisionTaskWorktree,
  RepoMountsStore,
} from 'openpals-host'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initTempGitRepo(): string {
  const dir = makeTempDir('openpals-git-repo-')
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@openpals.dev'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'OpenPals Test'], { cwd: dir })
  writeFileSync(join(dir, 'README.md'), '# Sample Repo\n', 'utf8')
  writeFileSync(join(dir, '.gitignore'), '.env.local\n', 'utf8')
  writeFileSync(join(dir, '.worktreeinclude'), '.env.local\n../escape.txt\n', 'utf8')
  writeFileSync(join(dir, '.env.local'), 'API_MODE=local\n', 'utf8')
  execFileSync('git', ['add', 'README.md', '.gitignore', '.worktreeinclude'], { cwd: dir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir })
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup failures on temp dirs
    }
  }
})

describe('Workspace, Task Worktree & Agent Lifecycle (RFC)', () => {
  it('detects git vs plain_dir in RepoMountsStore and degrades plain_dir to direct_dir', () => {
    const baseDir = makeTempDir('openpals-mounts-')
    const gitRepo = initTempGitRepo()
    const plainDir = makeTempDir('openpals-plain-')
    const roomId = 'room_01testroom0000000000000001' as RoomId

    const store = new RepoMountsStore(baseDir)
    const gitMount = store.upsert({ roomId, repoKey: 'default', localPath: gitRepo })
    expect(gitMount.vcsKind).toBe('git')
    expect(gitMount.isolationMode).toBe('auto_worktree')

    const plainMount = store.upsert({
      roomId,
      repoKey: 'docs',
      localPath: plainDir,
      isolationMode: 'auto_worktree', // must degrade to direct_dir for non-git
    })
    expect(plainMount.vcsKind).toBe('plain_dir')
    expect(plainMount.isolationMode).toBe('direct_dir')

    // Reload from disk
    const reloaded = new RepoMountsStore(baseDir)
    expect(reloaded.listForRoom(roomId)).toHaveLength(2)
    expect(reloaded.get(roomId, 'default')?.isolationMode).toBe('auto_worktree')
    expect(reloaded.get(roomId, 'docs')?.isolationMode).toBe('direct_dir')
  })

  it('auto-migrates bindings.json v1 -> v2 with persistent MEMORY.md and rotates ExecutionRun session epochs', () => {
    const baseDir = makeTempDir('openpals-bindings-v2-')
    const repoDir = makeTempDir('openpals-repo-dir-')
    const roomId = 'room_01testroom0000000000000002' as RoomId
    const actorId = 'act_01agent000000000000000001' as ActorId

    // Write legacy v1 bindings.json
    writeFileSync(
      join(baseDir, 'bindings.json'),
      JSON.stringify({
        v: 1,
        bindings: [
          {
            roomId,
            actorId,
            handle: 'a1-fe',
            roleSummary: 'Frontend specialist',
            sessionId: `room_${roomId}_${actorId}`,
            workspacePath: repoDir,
            tokensUsedToday: 120,
            budgetDayUtc: '2026-12-03',
          },
        ],
      }),
      'utf8',
    )

    const bindings = new AgentBindingsStore(baseDir)
    const persisted = bindings.getPersisted(roomId, actorId)
    expect(persisted?.memoryFilePath).toBeTruthy()

    const rawMigrated = JSON.parse(readFileSync(join(baseDir, 'bindings.json'), 'utf8')) as { v: number }
    expect(rawMigrated.v).toBe(2)

    const memPath = bindings.ensureMemoryFile(roomId, actorId, 'a1-fe')
    writeFileSync(memPath, '# Memory\nAlways run pnpm test before PR.\n', 'utf8')
    expect(bindings.readMemory(roomId, actorId)).toContain('Always run pnpm test before PR.')

    // ExecutionRun session rotation increments epoch & replaces sessionId while preserving worktree metadata
    const execStore = new ExecutionsStore(baseDir)
    const run1 = execStore.upsert({
      roomId,
      actorId,
      handle: 'a1-fe' as Handle,
      scope: 'lobby',
      cwd: repoDir,
      readOnly: true,
    })
    expect(run1.epoch).toBe(1)
    expect(run1.sessionId).toBe(`room_${roomId}_${actorId}`)

    const run2 = execStore.rotateSession(run1.runId)
    expect(run2?.epoch).toBe(2)
    expect(run2?.sessionId).not.toBe(run1.sessionId)
    expect(run2?.cwd).toBe(repoDir)
    // Persistent MEMORY.md stays intact after reset
    expect(bindings.readMemory(roomId, actorId)).toContain('Always run pnpm test before PR.')
  })

  it('provisions isolated parallel Git worktrees, copies safe .worktreeinclude files, inspects diffs, and protects dirty worktrees on cleanup', async () => {
    const baseDir = makeTempDir('openpals-wt-base-')
    const repoPath = initTempGitRepo()
    const roomId = 'room_01testroom0000000000000003' as RoomId
    const t1 = 'task-1' as TaskId
    const t2 = 'task-2' as TaskId

    const wt1Path = defaultWorktreePath(baseDir, roomId, t1, 'a1-fe')
    const wt1Branch = defaultWorktreeBranch(t1, 'a1-fe')
    const wt2Path = defaultWorktreePath(baseDir, roomId, t2, 'a2-api')
    const wt2Branch = defaultWorktreeBranch(t2, 'a2-api')

    const prov1 = await provisionTaskWorktree({
      repoPath,
      worktreePath: wt1Path,
      branchName: wt1Branch,
    })
    const prov2 = await provisionTaskWorktree({
      repoPath,
      worktreePath: wt2Path,
      branchName: wt2Branch,
    })

    expect(prov1.created).toBe(true)
    expect(prov2.created).toBe(true)
    expect(prov1.copiedFiles).toEqual(['.env.local'])
    expect(existsSync(join(wt1Path, '.env.local'))).toBe(true)
    expect(existsSync(join(wt2Path, '.env.local'))).toBe(true)

    // Parallel edits in separate worktrees never collide
    writeFileSync(join(wt1Path, 'README.md'), '# Updated in task-1\n', 'utf8')
    writeFileSync(join(wt2Path, 'README.md'), '# Updated in task-2\n', 'utf8')
    expect(readFileSync(join(repoPath, 'README.md'), 'utf8')).toBe('# Sample Repo\n')

    const diff1 = await inspectExecutionDiff({
      runId: 'run-1',
      worktreePath: wt1Path,
      branchName: wt1Branch,
    })
    expect(diff1.isGit).toBe(true)
    expect(diff1.dirty).toBe(true)
    expect(diff1.files.some(f => f.path === 'README.md')).toBe(true)
    expect(diff1.diffText).toContain('Updated in task-1')

    // Refuses to delete dirty worktree without force
    const blockedCleanup = await cleanupTaskWorktree({
      repoPath,
      worktreePath: wt1Path,
      force: false,
    })
    expect(blockedCleanup.cleaned).toBe(false)
    expect(blockedCleanup.dirty).toBe(true)
    expect(existsSync(wt1Path)).toBe(true)

    // Force cleanup removes dirty worktree safely
    const forcedCleanup = await cleanupTaskWorktree({
      repoPath,
      worktreePath: wt1Path,
      force: true,
    })
    expect(forcedCleanup.cleaned).toBe(true)
    expect(existsSync(wt1Path)).toBe(false)

    // Clean worktree removes without force
    execFileSync('git', ['checkout', '--', 'README.md'], { cwd: wt2Path })
    const cleanCleanup = await cleanupTaskWorktree({
      repoPath,
      worktreePath: wt2Path,
      force: false,
    })
    expect(cleanCleanup.cleaned).toBe(true)
    expect(cleanCleanup.dirty).toBe(false)
    expect(existsSync(wt2Path)).toBe(false)
  })

  it('supports discussion-only agents without workspacePath, allowedRepoKeys, and suppresses sharedWorkspace on auto_worktree mounts', () => {
    const baseDir = makeTempDir('openpals-optional-ws-')
    const gitRepo = initTempGitRepo()
    const plainDir = makeTempDir('openpals-plain-dir-')
    const roomId = 'room_01967a8f000070008000000000000009' as RoomId

    // Protocol frame accepts omitted workspacePath and optional allowedRepoKeys
    const discussionFrame = BrowserUpstreamFrameSchema.parse({
      kind: 'registry.bind_local_agent',
      reqId: 'req_1',
      roomId,
      handle: '小林',
      displayName: '@小林',
      roleSummary: '负责需求评审与讨论',
    })
    expect(discussionFrame.kind).toBe('registry.bind_local_agent')
    if (discussionFrame.kind === 'registry.bind_local_agent') {
      expect(discussionFrame.workspacePath).toBeUndefined()
    }

    const multiRepoFrame = BrowserUpstreamFrameSchema.parse({
      kind: 'registry.bind_local_agent',
      reqId: 'req_2',
      roomId,
      handle: '知夏',
      displayName: '@知夏',
      roleSummary: 'Web UI',
      allowedRepoKeys: ['web', 'shared-ui'],
    })
    if (multiRepoFrame.kind === 'registry.bind_local_agent') {
      expect(multiRepoFrame.allowedRepoKeys).toEqual(['web', 'shared-ui'])
    }

    const mounts = new RepoMountsStore(baseDir)
    const gitMount = mounts.upsert({ roomId, repoKey: 'default' as RepoKey, localPath: gitRepo })
    expect(gitMount.isolationMode).toBe('auto_worktree')

    const store = new AgentBindingsStore(baseDir)
    store.setAutoWorktreeChecker((rid, canon) =>
      mounts.listForRoom(rid).some(m => m.isolationMode === 'auto_worktree' && realpathSync(m.localPath) === canon),
    )

    // 1. Discussion-only agent (no workspacePath)
    const b1 = store.upsert({
      roomId,
      actorId: 'act_01967a8f000070008000000000000011' as ActorId,
      handle: '小林' as Handle,
      roleSummary: '需求讨论',
    })
    expect(b1.workspacePath).toBeUndefined()
    expect(b1.sharedWorkspace).toBe(false)

    // 2. Two agents on the same Git auto_worktree repo -> sharedWorkspace stays false
    const b2 = store.upsert({
      roomId,
      actorId: 'act_01967a8f000070008000000000000012' as ActorId,
      handle: '阿杰' as Handle,
      roleSummary: '后端',
      workspacePath: gitRepo,
      allowedRepoKeys: ['default' as RepoKey],
    })
    const b3 = store.upsert({
      roomId,
      actorId: 'act_01967a8f000070008000000000000013' as ActorId,
      handle: '知夏' as Handle,
      roleSummary: '前端',
      workspacePath: gitRepo,
    })
    expect(b2.allowedRepoKeys).toEqual(['default'])
    expect(b3.sharedWorkspace).toBe(false)
    expect(store.get(roomId, b2.actorId)?.sharedWorkspace).toBe(false)

    // 3. Two agents on the same non-Git plain directory -> sharedWorkspace is true
    store.upsert({
      roomId,
      actorId: 'act_01967a8f000070008000000000000014' as ActorId,
      handle: 'doc1' as Handle,
      roleSummary: '文档1',
      workspacePath: plainDir,
    })
    const b5 = store.upsert({
      roomId,
      actorId: 'act_01967a8f000070008000000000000015' as ActorId,
      handle: 'doc2' as Handle,
      roleSummary: '文档2',
      workspacePath: plainDir,
    })
    expect(b5.sharedWorkspace).toBe(true)
  })
})
