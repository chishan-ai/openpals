import { describe, expect, it } from 'vitest'
import type { MessageId, ThreadId } from 'openpals-protocol'
import {
  clampDrawerWidth,
  CONTEXT_DRAWER_DEFAULT_WIDTH,
  CONTEXT_DRAWER_MAX_WIDTH,
  CONTEXT_DRAWER_MIN_WIDTH,
  LAYOUT_MEDIUM_MIN_PX,
  LAYOUT_WIDE_MIN_PX,
  resolveLayoutTier,
  resolveSidebarWidth,
  ROOM_SIDEBAR_WIDTH_MEDIUM,
  ROOM_SIDEBAR_WIDTH_OVERLAY,
  ROOM_SIDEBAR_WIDTH_WIDE,
} from '../packages/client-ui/src/client/layout-utils.js'
import { ClientRoomModel } from '../packages/client-ui/src/client/model.js'

function createStubSocket() {
  return {
    readyState: 3, // CLOSED so reconnect timer is harmless and no network is touched
    addEventListener() {},
    removeEventListener() {},
    send() {},
    close() {},
  } as unknown as WebSocket
}

describe('responsive 3-column layout utilities', () => {
  it('resolves wide, medium, and narrow breakpoints accurately', () => {
    expect(resolveLayoutTier(1440)).toBe('wide')
    expect(resolveLayoutTier(LAYOUT_WIDE_MIN_PX)).toBe('wide')
    expect(resolveLayoutTier(LAYOUT_WIDE_MIN_PX - 1)).toBe('medium')
    expect(resolveLayoutTier(1024)).toBe('medium')
    expect(resolveLayoutTier(LAYOUT_MEDIUM_MIN_PX)).toBe('medium')
    expect(resolveLayoutTier(LAYOUT_MEDIUM_MIN_PX - 1)).toBe('narrow')
    expect(resolveLayoutTier(640)).toBe('narrow')
    // Non-positive or non-finite values fall back safely to wide
    expect(resolveLayoutTier(0)).toBe('wide')
    expect(resolveLayoutTier(Number.NaN)).toBe('wide')
  })

  it('returns slim sidebar widths per breakpoint tier', () => {
    expect(resolveSidebarWidth('wide')).toBe(ROOM_SIDEBAR_WIDTH_WIDE)
    expect(resolveSidebarWidth('medium')).toBe(ROOM_SIDEBAR_WIDTH_MEDIUM)
    expect(resolveSidebarWidth('narrow')).toBe(ROOM_SIDEBAR_WIDTH_OVERLAY)
  })

  it('clamps right context drawer width within [320, 520] and preserves chat comfort width', () => {
    expect(clampDrawerWidth(CONTEXT_DRAWER_DEFAULT_WIDTH)).toBe(380)
    expect(clampDrawerWidth(200)).toBe(CONTEXT_DRAWER_MIN_WIDTH)
    expect(clampDrawerWidth(700)).toBe(CONTEXT_DRAWER_MAX_WIDTH)
    expect(clampDrawerWidth(Number.NaN)).toBe(CONTEXT_DRAWER_DEFAULT_WIDTH)

    // Container 1100px, sidebar 220px -> chat needs >= 420px -> max drawer = 1100 - 220 - 420 = 460
    expect(clampDrawerWidth(520, 1100, 220)).toBe(460)
    expect(clampDrawerWidth(400, 1100, 220)).toBe(400)
    // Even if container is very tight, never drops below min width (320px)
    expect(clampDrawerWidth(400, 800, 220)).toBe(CONTEXT_DRAWER_MIN_WIDTH)
  })
})

describe('ClientRoomModel right ContextDrawer mutual exclusion', () => {
  it('enforces single-slot exclusivity between ThreadPane and RoomInspector while remembering lastInspectorTab', () => {
    const model = new ClientRoomModel(() => createStubSocket())
    try {
      expect(model.current.inspectorTab).toBe('tasks')
      expect(model.current.lastInspectorTab).toBe('tasks')
      expect(model.current.activeThreadId).toBeNull()

      // Opening a thread hides Inspector and remembers 'tasks'
      model.selectThread('th-1' as ThreadId)
      expect(model.current.activeThreadId).toBe('th-1')
      expect(model.current.inspectorTab).toBeNull()
      expect(model.current.lastInspectorTab).toBe('tasks')

      // Switching back to an Inspector tab closes the thread
      model.openInspectorTab('members')
      expect(model.current.inspectorTab).toBe('members')
      expect(model.current.lastInspectorTab).toBe('members')
      expect(model.current.activeThreadId).toBeNull()
      expect(model.current.draftThreadRootMessageId).toBeNull()

      // Starting a draft thread hides Inspector and remembers 'members'
      model.startDraftThread('msg-42' as MessageId)
      expect(model.current.draftThreadRootMessageId).toBe('msg-42')
      expect(model.current.inspectorTab).toBeNull()
      expect(model.current.lastInspectorTab).toBe('members')

      // Toggling execution tab closes draft thread
      model.setInspectorTab('execution')
      expect(model.current.inspectorTab).toBe('execution')
      expect(model.current.lastInspectorTab).toBe('execution')
      expect(model.current.draftThreadRootMessageId).toBeNull()

      // Closing a thread leaves right drawer collapsed (inspectorTab stays null)
      model.selectThread('th-2' as ThreadId)
      expect(model.current.lastInspectorTab).toBe('execution')
      model.selectThread(null)
      expect(model.current.activeThreadId).toBeNull()
      expect(model.current.inspectorTab).toBeNull()
    } finally {
      model.dispose()
    }
  })
})
