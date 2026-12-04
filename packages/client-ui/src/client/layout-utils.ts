export type LayoutTier = 'wide' | 'medium' | 'narrow'

export const LAYOUT_WIDE_MIN_PX = 1100
export const LAYOUT_MEDIUM_MIN_PX = 800

export const ROOM_SIDEBAR_WIDTH_WIDE = 220
export const ROOM_SIDEBAR_WIDTH_MEDIUM = 216
export const ROOM_SIDEBAR_WIDTH_OVERLAY = 240

export const CONTEXT_DRAWER_DEFAULT_WIDTH = 380
export const CONTEXT_DRAWER_MIN_WIDTH = 320
export const CONTEXT_DRAWER_MAX_WIDTH = 520
export const CHAT_MIN_COMFORT_WIDTH = 420

export const DRAWER_WIDTH_STORAGE_KEY = 'openpals:drawerWidth'

export function resolveLayoutTier(containerWidth: number): LayoutTier {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return 'wide'
  if (containerWidth >= LAYOUT_WIDE_MIN_PX) return 'wide'
  if (containerWidth >= LAYOUT_MEDIUM_MIN_PX) return 'medium'
  return 'narrow'
}

export function resolveSidebarWidth(tier: LayoutTier): number {
  switch (tier) {
    case 'wide':
      return ROOM_SIDEBAR_WIDTH_WIDE
    case 'medium':
      return ROOM_SIDEBAR_WIDTH_MEDIUM
    case 'narrow':
      return ROOM_SIDEBAR_WIDTH_OVERLAY
  }
}

export function clampDrawerWidth(
  requested: number,
  containerWidth?: number,
  sidebarVisibleWidth = 0,
): number {
  const base = Number.isFinite(requested) ? Math.round(requested) : CONTEXT_DRAWER_DEFAULT_WIDTH
  let maxAllowed = CONTEXT_DRAWER_MAX_WIDTH
  if (containerWidth !== undefined && Number.isFinite(containerWidth) && containerWidth > 0) {
    const budget = Math.floor(containerWidth - sidebarVisibleWidth - CHAT_MIN_COMFORT_WIDTH)
    if (budget >= CONTEXT_DRAWER_MIN_WIDTH) {
      maxAllowed = Math.min(maxAllowed, budget)
    } else {
      maxAllowed = CONTEXT_DRAWER_MIN_WIDTH
    }
  }
  return Math.max(CONTEXT_DRAWER_MIN_WIDTH, Math.min(maxAllowed, base))
}

export function loadSavedDrawerWidth(): number {
  try {
    const raw = globalThis.localStorage?.getItem(DRAWER_WIDTH_STORAGE_KEY)
    if (!raw) return CONTEXT_DRAWER_DEFAULT_WIDTH
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) return CONTEXT_DRAWER_DEFAULT_WIDTH
    return clampDrawerWidth(parsed)
  } catch {
    return CONTEXT_DRAWER_DEFAULT_WIDTH
  }
}

export function saveDrawerWidth(width: number): void {
  try {
    globalThis.localStorage?.setItem(DRAWER_WIDTH_STORAGE_KEY, String(clampDrawerWidth(width)))
  } catch {
    // Ignore storage quota or SSR errors
  }
}

export interface HostSidebarState {
  readonly found: boolean
  readonly frameEl: HTMLElement | null
  readonly collapsed: boolean
  readonly drawer: boolean
}

/**
 * Inspects ancestor DOM nodes to locate the DeepSeek Harness AppFrame
 * and read its sidebar collapsed / drawer state without mutating host DOM.
 */
export function detectHostSidebarState(rootEl: HTMLElement | null): HostSidebarState {
  if (!rootEl) {
    return { found: false, frameEl: null, collapsed: false, drawer: false }
  }
  let cur: HTMLElement | null = rootEl.parentElement
  while (cur) {
    const hasCollapsedAttr = cur.hasAttribute('data-sidebar-collapsed')
    const hasDrawerAttr = cur.hasAttribute('data-sidebar-drawer')
    if (hasCollapsedAttr || hasDrawerAttr) {
      return {
        found: true,
        frameEl: cur,
        collapsed: hasCollapsedAttr,
        drawer: hasDrawerAttr,
      }
    }
    // DSH AppFrame wraps centerCol + rightbarCol (`[data-rightbar-col]`)
    if (cur.querySelector(':scope > [data-rightbar-col]')) {
      return {
        found: true,
        frameEl: cur,
        collapsed: false,
        drawer: false,
      }
    }
    cur = cur.parentElement
  }
  return { found: false, frameEl: null, collapsed: false, drawer: false }
}
