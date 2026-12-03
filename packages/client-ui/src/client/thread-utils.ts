import { extractMentions, type ActorView, type MessageView } from 'openpals-protocol'

/**
 * Strip lightweight Markdown syntax into a clean single-line preview for the ChannelView
 * Thread Preview Strip (Figma Screen 5 / Phase 2).
 */
export function stripMarkdownForPreview(bodyMd: string, maxLen = 120): string {
  const cleaned = bodyMd
    .replace(/```[a-zA-Z0-9_+-]*\n?([\s\S]*?)```/g, ' [code] ')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/(^|\n)\s{0,3}#{1,6}\s+/g, '$1')
    .replace(/(^|\n)\s*[-*•]\s+/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length <= maxLen) return cleaned
  return `${cleaned.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`
}

export type ThreadWakeHint =
  | { readonly mode: 'single_auto_wake'; readonly targetAgent: ActorView; readonly participantAgents: readonly ActorView[] }
  | { readonly mode: 'multi_agent'; readonly participantAgents: readonly ActorView[] }
  | { readonly mode: 'explicit_in_draft'; readonly participantAgents: readonly ActorView[] }
  | { readonly mode: 'none'; readonly participantAgents: readonly ActorView[] }

/**
 * Mirror Hub's single-agent implicit wakeup rule (L1 v6.9 / conversation-and-threading.md §3.3)
 * so ThreadPane shows transparent zero-surprise wakeup hints matching server behavior 1:1.
 */
export function analyzeThreadWakeState(params: {
  readonly rootMsg?: MessageView
  readonly replyMsgs: readonly MessageView[]
  readonly actors: readonly ActorView[]
  readonly draft: string
}): ThreadWakeHint {
  const activeActors = params.actors.filter(a => a.enabled)
  const activeById = new Map(activeActors.map(a => [a.actorId, a]))
  const activeByHandle = new Map(activeActors.map(a => [a.handle, a]))

  const seenAgentIds = new Set<string>()
  const participantAgents: ActorView[] = []
  const addAgent = (actor: ActorView | undefined) => {
    if (!actor || actor.kind === 'human' || seenAgentIds.has(actor.actorId)) return
    seenAgentIds.add(actor.actorId)
    participantAgents.push(actor)
  }

  for (const m of [params.rootMsg, ...params.replyMsgs]) {
    if (!m) continue
    addAgent(activeById.get(m.senderActorId))
    for (const h of m.mentions) {
      addAgent(activeByHandle.get(h))
    }
  }

  if (participantAgents.length === 0) {
    return { mode: 'none', participantAgents }
  }

  if (participantAgents.length >= 2) {
    return { mode: 'multi_agent', participantAgents }
  }

  const draftMentions = extractMentions(params.draft, undefined, activeByHandle.keys())
  const hasExplicitValidMention = draftMentions.some(h => activeByHandle.has(h))
  if (hasExplicitValidMention) {
    return { mode: 'explicit_in_draft', participantAgents }
  }

  return {
    mode: 'single_auto_wake',
    targetAgent: participantAgents[0]!,
    participantAgents,
  }
}
