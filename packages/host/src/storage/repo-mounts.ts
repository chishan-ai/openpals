import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  LocalRepoMountSchema,
  type LocalRepoMount,
  type RepoIsolationMode,
  type RepoKey,
  type RoomId,
} from 'openpals-protocol'
import { z } from 'zod'
import { atomicWriteJson, readJsonFile } from './local-files.js'

const RepoMountsFileSchema = z.object({
  v: z.literal(1),
  mounts: z.array(LocalRepoMountSchema),
})

function mountKey(roomId: RoomId, repoKey: RepoKey): string {
  return `${roomId}::${repoKey}`
}

/** Detect whether `localPath` is a Git repository (standard `.git` dir or worktree `.git` file). */
export function detectVcsKind(localPath: string): 'git' | 'plain_dir' {
  return existsSync(join(resolve(localPath), '.git')) ? 'git' : 'plain_dir'
}

/**
 * `$DSH_HOME/openpals/repo-mounts.json` (`0600`):
 * Machine-local mapping from `(roomId, repoKey)` to a physical local folder and isolation policy.
 * Never synced to RoomHub or peers.
 */
export class RepoMountsStore {
  readonly path: string
  private readonly byKey = new Map<string, LocalRepoMount>()

  constructor(baseDir: string) {
    this.path = join(baseDir, 'repo-mounts.json')
    const parsed = readJsonFile(this.path, RepoMountsFileSchema)
    for (const item of parsed?.mounts ?? []) {
      this.byKey.set(mountKey(item.roomId, item.repoKey), item)
    }
  }

  get(roomId: RoomId, repoKey: RepoKey = 'default'): LocalRepoMount | undefined {
    return this.byKey.get(mountKey(roomId, repoKey))
  }

  list(): LocalRepoMount[] {
    return [...this.byKey.values()]
  }

  listForRoom(roomId: RoomId): LocalRepoMount[] {
    return this.list().filter(m => m.roomId === roomId)
  }

  upsert(input: {
    roomId: RoomId
    repoKey?: RepoKey
    localPath: string
    isolationMode?: RepoIsolationMode
    worktreeRoot?: string
    setupCommand?: string
    copyFiles?: string[]
    allowLobbyWrite?: boolean
    now?: number
  }): LocalRepoMount {
    const repoKey = input.repoKey ?? 'default'
    const absPath = resolve(input.localPath)
    const vcsKind = detectVcsKind(absPath)
    const prev = this.byKey.get(mountKey(input.roomId, repoKey))
    const isolationMode: RepoIsolationMode = vcsKind === 'plain_dir'
      ? 'direct_dir'
      : (input.isolationMode ?? prev?.isolationMode ?? 'auto_worktree')

    const validated = LocalRepoMountSchema.parse({
      roomId: input.roomId,
      repoKey,
      localPath: absPath,
      vcsKind,
      isolationMode,
      ...(input.worktreeRoot !== undefined
        ? { worktreeRoot: resolve(input.worktreeRoot) }
        : prev?.worktreeRoot !== undefined
          ? { worktreeRoot: prev.worktreeRoot }
          : {}),
      ...(input.setupCommand !== undefined
        ? (input.setupCommand.trim() ? { setupCommand: input.setupCommand.trim() } : {})
        : prev?.setupCommand !== undefined
          ? { setupCommand: prev.setupCommand }
          : {}),
      ...(input.copyFiles !== undefined
        ? { copyFiles: input.copyFiles }
        : prev?.copyFiles !== undefined
          ? { copyFiles: prev.copyFiles }
          : {}),
      ...(input.allowLobbyWrite !== undefined
        ? { allowLobbyWrite: input.allowLobbyWrite }
        : prev?.allowLobbyWrite !== undefined
          ? { allowLobbyWrite: prev.allowLobbyWrite }
          : {}),
      updatedAt: input.now ?? Date.now(),
    })

    this.byKey.set(mountKey(validated.roomId, validated.repoKey), validated)
    this.persist()
    return validated
  }

  remove(roomId: RoomId, repoKey: RepoKey): boolean {
    const deleted = this.byKey.delete(mountKey(roomId, repoKey))
    if (deleted) this.persist()
    return deleted
  }

  removeAllForRoom(roomId: RoomId): number {
    let count = 0
    for (const [k, v] of [...this.byKey.entries()]) {
      if (v.roomId === roomId) {
        this.byKey.delete(k)
        count++
      }
    }
    if (count > 0) this.persist()
    return count
  }

  private persist(): void {
    atomicWriteJson(this.path, {
      v: 1,
      mounts: [...this.byKey.values()],
    })
  }
}
