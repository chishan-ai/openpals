import { describe, expect, it } from 'vitest'
import type { LocalAgentBinding, TaskView, ThreadId, ThreadView } from 'openpals-protocol'
import { pickCompanionThread, resolveBindingForSession } from '../packages/client-ui/src/client/companion-utils.js'

function binding(overrides: Partial<LocalAgentBinding> = {}): LocalAgentBinding {
  return {
    roomId: 'room_01a237026fc8724fb65baf35181d8b72',
    actorId: 'act_agent',
    handle: 'b1-api',
    roleSummary: 'frontend',
    sessionId: 'room_room_01a237026fc8724fb65baf35181d8b72_act_agent',
    sharedWorkspace: false,
    ...overrides,
  } as LocalAgentBinding
}

function thread(overrides: Partial<ThreadView> & { threadId: ThreadId }): ThreadView {
  return {
    channelId: 'general',
    title: 'Thread',
    status: 'open',
    lastMessageAt: 0,
    createdAt: 0,
    ...overrides,
  } as ThreadView
}

function task(overrides: Partial<TaskView>): TaskView {
  return {
    taskId: 'task-1',
    revision: 1,
    subject: 't',
    description: '',
    status: 'pending',
    creatorActorId: 'act_human',
    writeScopes: [],
    gitRef: {},
    resultSummary: '',
    lastHop: 0,
    updatedAt: 0,
    createdAt: 0,
    ...overrides,
  } as TaskView
}

describe('resolveBindingForSession', () => {
  it('matches the reserved session id of exactly one binding', () => {
    const other = binding({ actorId: 'act_other', sessionId: 'room_other' })
    const target = binding()
    expect(resolveBindingForSession([other, target], target.sessionId)).toBe(target)
  })

  it('returns undefined for unbound sessions instead of guessing a room', () => {
    expect(resolveBindingForSession([binding()], 'plain-session')).toBeUndefined()
    expect(resolveBindingForSession([binding()], undefined)).toBeUndefined()
  })
})

describe('pickCompanionThread', () => {
  const older = thread({ threadId: 'thread_old' as ThreadId, lastMessageAt: 100 })
  const newer = thread({ threadId: 'thread_new' as ThreadId, lastMessageAt: 900 })

  it('prefers the thread requested through navigation params', () => {
    expect(
      pickCompanionThread({
        threads: [older, newer],
        tasks: [],
        ownerActorId: 'act_agent',
        requestedThreadId: 'thread_old' as ThreadId,
      }),
    ).toBe(older)
  })

  it('ignores a stale requested thread id and falls back', () => {
    expect(
      pickCompanionThread({
        threads: [older, newer],
        tasks: [],
        ownerActorId: 'act_agent',
        requestedThreadId: 'thread_gone' as ThreadId,
      }),
    ).toBe(newer)
  })

  it('prefers the thread that derived the agent in-progress task', () => {
    const taskThread = thread({ threadId: 'thread_task' as ThreadId, lastMessageAt: 50 })
    expect(
      pickCompanionThread({
        threads: [older, newer, taskThread],
        tasks: [task({ status: 'in_progress', ownerActorId: 'act_agent', sourceThreadId: 'thread_task' as ThreadId })],
        ownerActorId: 'act_agent',
      }),
    ).toBe(taskThread)
  })

  it('ignores tasks owned by other agents or not in progress', () => {
    const taskThread = thread({ threadId: 'thread_task' as ThreadId, lastMessageAt: 50 })
    expect(
      pickCompanionThread({
        threads: [older, newer, taskThread],
        tasks: [
          task({ status: 'in_progress', ownerActorId: 'act_someone_else', sourceThreadId: 'thread_task' as ThreadId }),
          task({ status: 'completed', ownerActorId: 'act_agent', sourceThreadId: 'thread_task' as ThreadId }),
        ],
        ownerActorId: 'act_agent',
      }),
    ).toBe(newer)
  })

  it('falls back to the most recently active thread and to none when empty', () => {
    expect(pickCompanionThread({ threads: [older, newer], tasks: [], ownerActorId: 'act_agent' })).toBe(newer)
    expect(pickCompanionThread({ threads: [], tasks: [], ownerActorId: 'act_agent' })).toBeUndefined()
  })
})
