import { execFile } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { ExecutionDiffFile, ExecutionDiffSummary, RoomId, TaskId } from 'openpals-protocol'

const execFileAsync = promisify(execFile)
const MAX_DIFF_CHARS = 60_000

async function runGit(cwd: string, args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync('git', [...args], {
    cwd,
    maxBuffer: 4 * 1024 * 1024,
  })
  return { stdout: String(stdout), stderr: String(stderr) }
}

export function sanitizePathSegment(raw: string): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return clean || 'agent'
}

export function defaultWorktreePath(
  baseDir: string,
  roomId: RoomId,
  taskId: TaskId,
  handle: string,
  customRoot?: string,
): string {
  const root = customRoot ? resolve(customRoot) : join(baseDir, 'worktrees', roomId)
  return join(root, `${sanitizePathSegment(taskId)}-${sanitizePathSegment(handle)}`)
}

export function defaultWorktreeBranch(taskId: TaskId, handle: string): string {
  return `openpals/${sanitizePathSegment(taskId)}-${sanitizePathSegment(handle)}`
}

function readWorktreeIncludeList(repoPath: string, extraCopyFiles?: readonly string[]): string[] {
  const entries = new Set<string>()
  const includeFile = join(repoPath, '.worktreeinclude')
  if (existsSync(includeFile)) {
    try {
      const text = readFileSync(includeFile, 'utf8')
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line || line.startsWith('#')) continue
        entries.add(line)
      }
    } catch {
      // ignore unreadable .worktreeinclude
    }
  }
  for (const item of extraCopyFiles ?? []) {
    const trimmed = item.trim()
    if (trimmed) entries.add(trimmed)
  }
  return [...entries]
}

function copySafeBootstrapFiles(repoPath: string, worktreePath: string, relPaths: readonly string[]): string[] {
  const copied: string[] = []
  const realRepo = resolve(repoPath)
  const realWt = resolve(worktreePath)
  for (const rel of relPaths) {
    if (isAbsolute(rel)) continue
    const src = resolve(realRepo, rel)
    const dst = resolve(realWt, rel)
    const srcRel = relative(realRepo, src)
    const dstRel = relative(realWt, dst)
    if (srcRel.startsWith('..') || isAbsolute(srcRel) || dstRel.startsWith('..') || isAbsolute(dstRel)) {
      continue
    }
    if (!existsSync(src)) continue
    try {
      const st = statSync(src)
      if (!st.isFile()) continue
      mkdirSync(dirname(dst), { recursive: true })
      copyFileSync(src, dst)
      copied.push(rel)
    } catch {
      // skip uncopyable bootstrap file
    }
  }
  return copied
}

export interface ProvisionWorktreeResult {
  readonly worktreePath: string
  readonly branchName: string
  readonly created: boolean
  readonly copiedFiles: string[]
}

/**
 * Provision (or reuse) an isolated Git worktree for a Task ExecutionRun.
 * - Creates a dedicated branch `openpals/<taskId>-<handle>` (or checks out existing branch if already present).
 * - Copies safe gitignored files listed in `.worktreeinclude` and `copyFiles`.
 */
export async function provisionTaskWorktree(opts: {
  repoPath: string
  worktreePath: string
  branchName: string
  baseBranch?: string
  copyFiles?: readonly string[]
}): Promise<ProvisionWorktreeResult> {
  const repoPath = resolve(opts.repoPath)
  const worktreePath = resolve(opts.worktreePath)

  if (existsSync(join(worktreePath, '.git'))) {
    return {
      worktreePath,
      branchName: opts.branchName,
      created: false,
      copiedFiles: [],
    }
  }

  mkdirSync(dirname(worktreePath), { recursive: true })

  // Check if branch already exists locally
  let branchExists = false
  try {
    await runGit(repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${opts.branchName}`])
    branchExists = true
  } catch {
    branchExists = false
  }

  if (branchExists) {
    await runGit(repoPath, ['worktree', 'add', worktreePath, opts.branchName])
  } else {
    const args = ['worktree', 'add', '-b', opts.branchName, worktreePath]
    if (opts.baseBranch) {
      // Verify baseBranch ref exists; otherwise fall back to HEAD
      try {
        await runGit(repoPath, ['rev-parse', '--verify', '--quiet', opts.baseBranch])
        args.push(opts.baseBranch)
      } catch {
        // default to current HEAD
      }
    }
    await runGit(repoPath, args)
  }

  const includeList = readWorktreeIncludeList(repoPath, opts.copyFiles)
  const copiedFiles = copySafeBootstrapFiles(repoPath, worktreePath, includeList)

  return {
    worktreePath,
    branchName: opts.branchName,
    created: true,
    copiedFiles,
  }
}

/**
 * Inspect `git status` and `git diff` inside an ExecutionRun directory.
 * Gracefully degrades for plain (non-Git) directories.
 */
export async function inspectExecutionDiff(opts: {
  runId: string
  cwd?: string
  branchName?: string
  worktreePath?: string
}): Promise<ExecutionDiffSummary> {
  const targetDir = opts.worktreePath ?? opts.cwd
  if (!targetDir || !existsSync(targetDir) || !existsSync(join(targetDir, '.git'))) {
    return {
      runId: opts.runId,
      ...(opts.branchName !== undefined ? { branchName: opts.branchName } : {}),
      ...(opts.worktreePath !== undefined ? { worktreePath: opts.worktreePath } : {}),
      isGit: false,
      dirty: false,
      files: [],
      diffText: '',
    }
  }

  const { stdout: statusOut } = await runGit(targetDir, ['status', '--porcelain'])
  const files: ExecutionDiffFile[] = []
  for (const line of statusOut.split(/\r?\n/)) {
    if (!line.trim()) continue
    const status = line.slice(0, 2).trim() || '?'
    const filePath = line.slice(3).trim()
    if (filePath) files.push({ path: filePath, status })
  }

  let diffText = ''
  try {
    const { stdout } = await runGit(targetDir, ['diff', 'HEAD'])
    diffText = stdout
  } catch {
    try {
      const { stdout } = await runGit(targetDir, ['diff'])
      diffText = stdout
    } catch {
      diffText = ''
    }
  }

  let truncated = false
  if (diffText.length > MAX_DIFF_CHARS) {
    diffText = `${diffText.slice(0, MAX_DIFF_CHARS)}\n\n... (diff truncated)`
    truncated = true
  }

  let branchName = opts.branchName
  if (!branchName) {
    try {
      const { stdout } = await runGit(targetDir, ['rev-parse', '--abbrev-ref', 'HEAD'])
      branchName = stdout.trim() || undefined
    } catch {
      // ignore
    }
  }

  return {
    runId: opts.runId,
    ...(branchName !== undefined ? { branchName } : {}),
    ...(opts.worktreePath !== undefined ? { worktreePath: opts.worktreePath } : {}),
    isGit: true,
    dirty: files.length > 0,
    files,
    diffText,
    ...(truncated ? { truncated: true } : {}),
  }
}

export interface CleanupWorktreeResult {
  readonly cleaned: boolean
  readonly dirty: boolean
  readonly reason?: string
}

/**
 * Safely remove a Git worktree. Refuses to delete dirty worktrees unless `force: true`.
 */
export async function cleanupTaskWorktree(opts: {
  repoPath: string
  worktreePath: string
  force?: boolean
}): Promise<CleanupWorktreeResult> {
  const repoPath = resolve(opts.repoPath)
  const worktreePath = resolve(opts.worktreePath)

  if (!existsSync(worktreePath)) {
    try {
      await runGit(repoPath, ['worktree', 'prune'])
    } catch {
      // ignore prune error
    }
    return { cleaned: true, dirty: false }
  }

  let dirty = false
  try {
    const { stdout } = await runGit(worktreePath, ['status', '--porcelain'])
    dirty = stdout.trim().length > 0
  } catch {
    dirty = false
  }

  if (dirty && !opts.force) {
    return {
      cleaned: false,
      dirty: true,
      reason: 'Worktree has uncommitted changes. Commit/stash them or force cleanup.',
    }
  }

  const removeArgs = ['worktree', 'remove']
  if (opts.force) removeArgs.push('--force')
  removeArgs.push(worktreePath)

  await runGit(repoPath, removeArgs)
  await runGit(repoPath, ['worktree', 'prune'])
  return { cleaned: true, dirty }
}
