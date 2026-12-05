import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import {
  SkillIdSchema,
  type ActorId,
  type LocalRepoMount,
  type LocalSkillItem,
  type LocalSkillSource,
  type PublishedSkillSummary,
  type RoomId,
  type SkillId,
} from 'openpals-protocol'

const MAX_SKILL_FILE_BYTES = 64 * 1024
const MAX_SKILL_BODY_CHARS = 32 * 1024
const MAX_INDEXED_SKILLS = 30

export interface DiscoveredSkill {
  readonly id: SkillId
  readonly name: string
  readonly description: string
  readonly source: LocalSkillSource
  readonly sourceLabel: string
  readonly bodyMd: string
  readonly filePath: string
}

/**
 * Lightweight YAML frontmatter parser for `SKILL.md` (`name`, `description`) with zero native deps.
 */
export function parseSkillMarkdown(raw: string, fallbackSlug: string): {
  name: string
  description: string
  bodyMd: string
} {
  const normalized = raw.replace(/\r\n/g, '\n')
  let name = fallbackSlug
  let description = ''
  let bodyMd = normalized

  if (normalized.startsWith('---\n')) {
    const endIdx = normalized.indexOf('\n---', 4)
    if (endIdx !== -1) {
      const fm = normalized.slice(4, endIdx)
      bodyMd = normalized.slice(endIdx + 4).replace(/^\n+/, '')
      for (const line of fm.split('\n')) {
        const m = line.match(/^(name|description)\s*:\s*(.*)$/i)
        if (!m) continue
        const key = (m[1] ?? '').toLowerCase()
        let val = (m[2] ?? '').trim()
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1).trim()
        }
        if (key === 'name' && val) name = val.slice(0, 80)
        if (key === 'description' && val) description = val.slice(0, 400)
      }
    }
  }

  if (!description) {
    const firstTextLine = bodyMd
      .split('\n')
      .map(l => l.replace(/^#+\s*/, '').trim())
      .find(l => l.length > 0 && !l.startsWith('<!--'))
    description = (firstTextLine ?? '').slice(0, 200)
  }

  return {
    name: name.slice(0, 80),
    description: description.slice(0, 400),
    bodyMd: bodyMd.slice(0, MAX_SKILL_BODY_CHARS),
  }
}

function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  return candidateReal === rootReal || candidateReal.startsWith(`${rootReal}/`) || candidateReal.startsWith(`${rootReal}\\`)
}

function scanSkillsDirectory(
  skillsRoot: string,
  source: LocalSkillSource,
  sourceLabel: string,
): DiscoveredSkill[] {
  if (!existsSync(skillsRoot)) return []
  let rootReal: string
  try {
    rootReal = realpathSync(skillsRoot)
  } catch {
    return []
  }

  let entries: string[]
  try {
    entries = readdirSync(rootReal)
  } catch {
    return []
  }

  const out: DiscoveredSkill[] = []
  for (const dirName of entries) {
    const slugLower = dirName.toLowerCase()
    const parsedId = SkillIdSchema.safeParse(slugLower)
    if (!parsedId.success) continue
    const candidateFile = join(rootReal, dirName, 'SKILL.md')
    if (!existsSync(candidateFile)) continue
    try {
      const stat = lstatSync(candidateFile)
      if (!stat.isFile() || stat.size > MAX_SKILL_FILE_BYTES) continue
      const realFile = realpathSync(candidateFile)
      if (!isInsideRoot(rootReal, realFile)) continue
      const raw = readFileSync(realFile, 'utf8')
      const { name, description, bodyMd } = parseSkillMarkdown(raw, parsedId.data)
      out.push({
        id: parsedId.data,
        name,
        description,
        source,
        sourceLabel,
        bodyMd,
        filePath: realFile,
      })
    } catch {
      // Skip unreadable or invalid skill file
    }
  }
  return out
}

/**
 * Discovers local `SKILL.md` skills across 3 tiers (`agent_local > repo > global`)
 * and provides safe, enabled-only progressive disclosure for room agents.
 */
export class AgentSkillManager {
  private readonly baseDir: string
  private readonly globalSkillDirs: readonly string[]

  constructor(baseDir: string, globalSkillDirs?: readonly string[]) {
    this.baseDir = baseDir
    if (globalSkillDirs) {
      this.globalSkillDirs = globalSkillDirs
    } else {
      const home = homedir()
      this.globalSkillDirs = [
        resolve(baseDir, '..', 'skills'),
        join(home, '.agents', 'skills'),
      ]
    }
  }

  agentSkillsDir(roomId: RoomId, actorId: ActorId): string {
    return join(this.baseDir, 'agents', roomId, actorId, 'skills')
  }

  /**
   * Discover all candidate skills for `(roomId, actorId)` with precedence `agent_local > repo > global`.
   */
  discover(params: {
    roomId: RoomId
    actorId: ActorId
    mounts: readonly LocalRepoMount[]
    allowedRepoKeys?: readonly string[]
  }): DiscoveredSkill[] {
    const byId = new Map<SkillId, DiscoveredSkill>()

    // Tier 3 (lowest precedence): global skills
    for (const dir of this.globalSkillDirs) {
      for (const s of scanSkillsDirectory(dir, 'global', 'DSH / Global')) {
        if (!byId.has(s.id)) byId.set(s.id, s)
      }
    }

    // Tier 2: repo-local skills from allowed room mounts
    const allowedSet = params.allowedRepoKeys === undefined ? null : new Set(params.allowedRepoKeys)
    for (const mount of params.mounts) {
      if (mount.roomId !== params.roomId) continue
      if (allowedSet !== null && !allowedSet.has(mount.repoKey)) continue
      const repoLabel = mount.repoKey || basename(mount.localPath)
      for (const sub of ['.agents/skills', '.claude/skills']) {
        for (const s of scanSkillsDirectory(join(mount.localPath, sub), 'repo', repoLabel)) {
          byId.set(s.id, s)
        }
      }
    }

    // Tier 1 (highest precedence): agent-local skills
    const agentDir = this.agentSkillsDir(params.roomId, params.actorId)
    for (const s of scanSkillsDirectory(agentDir, 'agent_local', 'Agent Local')) {
      byId.set(s.id, s)
    }

    return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id))
  }

  /**
   * Build UI-ready skill list with enabled/published flags resolved against binding config.
   */
  listForAgent(params: {
    roomId: RoomId
    actorId: ActorId
    mounts: readonly LocalRepoMount[]
    allowedRepoKeys?: readonly string[]
    enabledSkillIds?: readonly SkillId[]
    publishedSkillIds?: readonly SkillId[]
  }): LocalSkillItem[] {
    const discovered = this.discover(params)
    const explicitEnabled = params.enabledSkillIds === undefined ? null : new Set(params.enabledSkillIds)
    const publishedSet = new Set(params.publishedSkillIds ?? [])

    return discovered.map((s) => {
      // Default when unset: enable agent_local + repo skills, leave global opt-in
      const enabled = explicitEnabled !== null
        ? explicitEnabled.has(s.id)
        : (s.source === 'agent_local' || s.source === 'repo')
      return {
        id: s.id,
        name: s.name,
        description: s.description,
        source: s.source,
        sourceLabel: s.sourceLabel,
        enabled,
        published: enabled && publishedSet.has(s.id),
        bodyPreview: s.bodyMd,
      }
    })
  }

  /** Build sanitized public skill summaries safe to sync across Hub (`AgentPublicProfile.publishedSkills`). */
  buildPublishedSummaries(items: readonly LocalSkillItem[]): PublishedSkillSummary[] {
    return items
      .filter(s => s.enabled && s.published)
      .slice(0, 20)
      .map(s => ({
        id: s.id,
        name: s.name,
        description: s.description.slice(0, 200),
      }))
  }

  /** Format compact metadata index for `room:skills_index` system prompt context (order 128). */
  formatSkillsIndexPrompt(items: readonly LocalSkillItem[]): string {
    const enabled = items.filter(s => s.enabled).slice(0, MAX_INDEXED_SKILLS)
    if (enabled.length === 0) return ''
    const lines = [
      'Enabled local skills (call `room_read_skill` with `skill_id` to load full instructions on demand):',
      ...enabled.map(s => `- ${s.id}: ${s.name}${s.description ? ` — ${s.description.slice(0, 160)}` : ''}`),
    ]
    return lines.join('\n')
  }

  /** Safely read an enabled skill's full markdown body for `room_read_skill`. */
  readEnabledSkillBody(params: {
    roomId: RoomId
    actorId: ActorId
    mounts: readonly LocalRepoMount[]
    allowedRepoKeys?: readonly string[]
    enabledSkillIds?: readonly SkillId[]
    skillId: string
  }): { ok: true; id: SkillId; name: string; bodyMd: string } | { ok: false; error: string } {
    const parsed = SkillIdSchema.safeParse(params.skillId.trim().toLowerCase())
    if (!parsed.success) {
      return { ok: false, error: `Invalid skill_id "${params.skillId}"` }
    }
    const list = this.listForAgent(params)
    const match = list.find(s => s.id === parsed.data)
    if (!match || !match.enabled) {
      return { ok: false, error: `Skill "${parsed.data}" is not enabled for this agent` }
    }
    return {
      ok: true,
      id: match.id,
      name: match.name,
      bodyMd: match.bodyPreview ?? '',
    }
  }
}
