import type { StateDotState } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ActorKind, AgentActivityPhase, RoomConnectionState } from '@dsh-multiplayer/protocol'

const STYLE_ATTR = 'data-dsh-multiplayer-styles'
let styleRefCount = 0
let styleElement: HTMLStyleElement | null = null

const MULTIPLAYER_CSS = `
body {
  --mp-elevation-panel: 0 1px 3px 0 rgba(15, 18, 23, 0.06), 0 0 0 0.5px rgba(15, 18, 23, 0.06);
  --mp-elevation-soft: 0 2px 4px 0 rgba(15, 18, 23, 0.03), 0 6px 18px -2px rgba(15, 18, 23, 0.06), 0 0 0 0.5px rgba(15, 18, 23, 0.08);
  --mp-elevation-prominent: 0 4px 10px -2px rgba(15, 18, 23, 0.05), 0 18px 40px -6px rgba(15, 18, 23, 0.14), 0 0 0 0.5px rgba(15, 18, 23, 0.09);
  --mp-error-surface: var(--dsw-static-red-50, rgb(254, 242, 242));
}

body[data-ds-dark-theme] {
  --mp-elevation-panel: 0 4px 12px -2px rgba(0, 0, 0, 0.36), 0 0 0 0.5px rgba(255, 255, 255, 0.08);
  --mp-elevation-soft: 0 8px 24px -2px rgba(0, 0, 0, 0.42), 0 0 0 0.5px rgba(255, 255, 255, 0.08);
  --mp-elevation-prominent: 0 18px 44px -6px rgba(0, 0, 0, 0.58), 0 0 0 0.5px rgba(255, 255, 255, 0.10);
  --mp-error-surface: rgb(60, 31, 27);
}

.mp-root {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  font-family: var(--dsw-font-family);
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-base);
  overflow: hidden;
  box-sizing: border-box;
}

.mp-root *, .mp-root *::before, .mp-root *::after,
.mp-modal *, .mp-modal *::before, .mp-modal *::after {
  box-sizing: border-box;
}

.mp-mono {
  font-family: var(--ds-font-family-code);
}

.mp-hairline-b {
  border-bottom: var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2);
}

.mp-hairline-t {
  border-top: var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2);
}

.mp-hairline-r {
  border-right: var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2);
}

.mp-hairline-l {
  border-left: var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2);
}

.mp-scroll {
  overflow-y: auto;
  scrollbar-width: thin;
  scrollbar-color: var(--dsw-alias-scrollbar-bg-l1) transparent;
}

.mp-scroll::-webkit-scrollbar {
  width: 6px;
  height: 6px;
}

.mp-scroll::-webkit-scrollbar-thumb {
  background: var(--dsw-alias-scrollbar-bg-l1);
  border-radius: 999px;
}

.mp-scroll::-webkit-scrollbar-thumb:hover {
  background: var(--dsw-alias-scrollbar-hover-l1);
}

.mp-switcher-btn {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-md, 12px);
  border: var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
  text-align: left;
  transition: background var(--ds-transition-duration-fast, 0.1s) var(--ds-ease-in-out);
}

.mp-switcher-btn:hover {
  background: var(--dsw-alias-interactive-bg-hover);
}

.mp-channel-row {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border-radius: var(--dsw-radius-md, 12px);
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-family: var(--ds-font-family-code);
  font-size: 12px;
  font-weight: 400;
  line-height: 18px;
  cursor: pointer;
  text-align: left;
  transition: background var(--ds-transition-duration-fast, 0.1s) var(--ds-ease-in-out);
}

.mp-channel-row:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}

.mp-channel-row[data-active='true'] {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
}

.mp-menu-popup {
  border-radius: var(--dsw-radius-lg, 16px);
  background: var(--dsw-alias-bg-layer-2);
  box-shadow: var(--mp-elevation-soft);
  padding: 4px;
}

.mp-menu-row {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border-radius: var(--dsw-radius-md, 12px);
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family);
  font-size: 13px;
  font-weight: 400;
  cursor: pointer;
  text-align: left;
}

.mp-menu-row:hover,
.mp-menu-row[data-active='true'] {
  background: var(--dsw-alias-interactive-bg-hover);
}

.mp-menu-row[data-danger='true'] {
  color: var(--dsw-alias-state-error-primary);
}

.mp-menu-row[data-danger='true']:hover {
  background: var(--dsw-alias-interactive-bg-hover-danger);
}

.mp-composer-card {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 16px;
  border-radius: var(--dsw-radius-panel, 28px);
  background: var(--dsw-alias-bg-layer-2);
  box-shadow: var(--mp-elevation-soft);
}

.mp-composer-textarea {
  width: 100%;
  border: none;
  outline: none;
  resize: none;
  padding: 0;
  margin: 0;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family);
  font-size: 13px;
  line-height: 20px;
}

.mp-composer-textarea::placeholder {
  color: var(--dsw-alias-label-tertiary);
}

.mp-thread-composer-card {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-radius: var(--dsw-radius-xl, 20px);
  background: var(--dsw-alias-bg-layer-2);
  box-shadow: var(--mp-elevation-soft);
}

.mp-circle-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 999px;
  border: none;
  padding: 0;
  cursor: pointer;
  flex-shrink: 0;
  transition: opacity var(--ds-transition-duration-fast, 0.1s) var(--ds-ease-in-out),
    background var(--ds-transition-duration-fast, 0.1s) var(--ds-ease-in-out);
}

.mp-circle-btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

.mp-circle-btn-subtle {
  width: 32px;
  height: 32px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
}

.mp-circle-btn-subtle:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}

.mp-circle-btn-send {
  width: 32px;
  height: 32px;
  background: var(--dsw-alias-state-business-primary);
  color: var(--dsw-alias-label-on-color, #fff);
}

.mp-circle-btn-send-sm {
  width: 26px;
  height: 26px;
  background: var(--dsw-alias-state-business-primary);
  color: var(--dsw-alias-label-on-color, #fff);
}

.mp-toolbar-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 10px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: none;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  font-family: var(--dsw-font-family);
  font-size: 12px;
  font-weight: 400;
  cursor: pointer;
  white-space: nowrap;
}

.mp-toolbar-chip:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}

.mp-toolbar-chip[data-active='true'] {
  background: var(--dsw-alias-state-business-tertiary);
  color: var(--dsw-alias-state-business-primary);
  font-weight: 500;
}

.mp-danger-outline-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-state-error-primary);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-state-error-primary);
  font-family: var(--dsw-font-family);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}

.mp-danger-outline-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover-danger);
}

.mp-danger-outline-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.mp-segmented-track {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px;
  border-radius: var(--dsw-radius-md, 12px);
  background: var(--dsw-alias-bg-module-platform);
}

.mp-segmented-item {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 4px 10px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-family: var(--dsw-font-family);
  font-size: 12px;
  font-weight: 400;
  line-height: 18px;
  cursor: pointer;
  white-space: nowrap;
}

.mp-segmented-item[data-active='true'] {
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
  box-shadow: var(--mp-elevation-panel);
}

body[data-ds-dark-theme] .mp-segmented-item[data-active='true'] {
  background: var(--dsw-alias-bg-layer-2);
}

.mp-icon-close-btn {
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--dsw-radius-sm, 8px);
  border: none;
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-secondary);
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
  flex-shrink: 0;
}

.mp-icon-close-btn:hover {
  background: var(--dsw-alias-interactive-bg-active);
  color: var(--dsw-alias-label-primary);
}

.mp-modal {
  width: 420px !important;
  max-width: calc(100vw - 32px) !important;
  border-radius: var(--dsw-radius-panel, 28px) !important;
  background: var(--dsw-alias-bg-layer-2) !important;
  box-shadow: var(--mp-elevation-prominent) !important;
  padding: 0 !important;
  overflow: hidden;
}

.mp-code-block {
  margin: 4px 0;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-markdown-code-block);
  color: var(--dsw-alias-label-primary);
  font-family: var(--ds-font-family-code);
  font-size: 11.5px;
  line-height: 17px;
  overflow-x: auto;
  white-space: pre;
}

.mp-inline-code {
  padding: 1px 5px;
  border-radius: var(--dsw-radius-xs, 4px);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-primary);
  font-family: var(--ds-font-family-code);
  font-size: 11.5px;
}

.mp-mention-chip {
  display: inline;
  padding: 1px 5px;
  border-radius: var(--dsw-radius-xs, 4px);
  background: var(--dsw-alias-state-business-tertiary);
  color: var(--dsw-alias-state-business-primary);
  font-family: var(--ds-font-family-code);
  font-size: 12px;
  font-weight: 500;
}

.mp-task-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 6px;
  border-radius: var(--dsw-radius-xs, 4px);
  border: var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-state-business-primary);
  font-family: var(--ds-font-family-code);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  vertical-align: baseline;
}

.mp-task-chip:hover {
  background: var(--dsw-alias-state-business-tertiary);
}

.mp-scope-chip {
  display: inline-flex;
  align-items: center;
  padding: 2px 6px;
  border-radius: var(--dsw-radius-xs, 4px);
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  font-family: var(--ds-font-family-code);
  font-size: 11px;
  line-height: 16px;
}

.mp-progress-track {
  width: 100%;
  height: 6px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-module-platform);
  overflow: hidden;
}

.mp-progress-fill {
  height: 100%;
  border-radius: 999px;
  transition: width var(--ds-transition-duration, 0.2s) var(--ds-ease-in-out);
}
`

export function installMultiplayerStyles(): () => void {
  if (typeof document === 'undefined') {
    return () => {}
  }
  styleRefCount += 1
  if (!styleElement) {
    const existing = document.head.querySelector(`style[${STYLE_ATTR}]`) as HTMLStyleElement | null
    if (existing) {
      styleElement = existing
    } else {
      styleElement = document.createElement('style')
      styleElement.setAttribute(STYLE_ATTR, '1')
      styleElement.textContent = MULTIPLAYER_CSS
      document.head.appendChild(styleElement)
    }
  }
  let cleaned = false
  return () => {
    if (cleaned) return
    cleaned = true
    styleRefCount = Math.max(0, styleRefCount - 1)
    if (styleRefCount === 0 && styleElement) {
      styleElement.remove()
      styleElement = null
    }
  }
}

export function connectionToDotState(conn: RoomConnectionState): StateDotState {
  switch (conn) {
    case 'hosting':
    case 'connected':
      return 'done'
    case 'connecting':
      return 'ongoing'
    case 'waiting_pairing':
      return 'warning'
    case 'host_offline':
      return 'error'
    case 'idle':
      return 'idle'
  }
}

export function activityToDotState(phase?: AgentActivityPhase, online = true): StateDotState {
  if (!online) return 'idle'
  switch (phase) {
    case 'thinking':
    case 'running_tool':
      return 'ongoing'
    case 'waiting_local_approval':
      return 'warning'
    case 'budget_paused':
      return 'error'
    case 'idle':
    case undefined:
      return 'idle'
  }
}

export function roomInitials(roomName: string): string {
  const trimmed = roomName.trim()
  if (!trimmed) return 'RM'
  const parts = trimmed.split(/[\s_-]+/).filter(Boolean)
  if (parts.length >= 2) {
    const a = [...parts[0]!][0] ?? ''
    const b = [...parts[1]!][0] ?? ''
    return `${a}${b}`.toUpperCase()
  }
  return [...trimmed].slice(0, 2).join('').toUpperCase()
}

export function actorAvatarLabel(handle: string, kind: ActorKind): string {
  const clean = handle.trim().replace(/^@+/, '')
  if (!clean) return '?'
  if (kind === 'human') {
    return ([...clean][0] ?? '?').toUpperCase()
  }
  const prefix = clean.split('-')[0] ?? clean
  return [...prefix].slice(0, 2).join('').toUpperCase()
}

export function formatSasDisplay(sas?: string, wide = false): string {
  if (!sas || !/^\d{6}$/.test(sas)) return '--- - ---'
  const left = sas.slice(0, 3)
  const right = sas.slice(3, 6)
  if (wide) {
    return `${left.split('').join(' ')}  -  ${right.split('').join(' ')}`
  }
  return `${left} - ${right}`
}

export function formatCountdownMMSS(expiresAt: number, nowMs: number): string {
  const sec = Math.max(0, Math.ceil((expiresAt - nowMs) / 1000))
  const mm = String(Math.floor(sec / 60)).padStart(2, '0')
  const ss = String(sec % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

export function formatHHMM(tsMs: number): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return ''
  const d = new Date(tsMs)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

export function formatRelativeShort(tsMs: number, nowMs: number, isEn: boolean): string {
  const diffSec = Math.max(0, Math.floor((nowMs - tsMs) / 1000))
  if (diffSec < 60) return isEn ? 'just now' : '刚刚'
  const mins = Math.floor(diffSec / 60)
  if (mins < 60) return isEn ? `${mins}m ago` : `${mins} 分钟前`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return isEn ? `${hrs}h ago` : `${hrs} 小时前`
  const days = Math.floor(hrs / 24)
  return isEn ? `${days}d ago` : `${days} 天前`
}

export function formatTokenCompact(tokens: number): string {
  if (tokens >= 1_000_000) {
    const v = tokens / 1_000_000
    return `${Number.isInteger(v) ? v : v.toFixed(1)}M`
  }
  if (tokens >= 1_000) {
    const v = tokens / 1_000
    return `${Number.isInteger(v) ? v : v.toFixed(1)}k`
  }
  return String(tokens)
}

export function formatShortFingerprint(hexOrFallback: string): string {
  const clean = hexOrFallback.replace(/^SHA256:/i, '').trim()
  if (clean.length >= 12) {
    return `SHA256:${clean.slice(0, 4)}...${clean.slice(-4)}`
  }
  return `SHA256:${clean}`
}

export async function computeBrowserPubKeyShortFp(publicKeyB64: string): Promise<string | null> {
  try {
    if (!globalThis.crypto?.subtle) return null
    const norm = publicKeyB64.replace(/-/g, '+').replace(/_/g, '/')
    const pad = norm.length % 4 === 0 ? '' : '='.repeat(4 - (norm.length % 4))
    const bin = atob(norm + pad)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i)
    }
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes)
    const hex = Array.from(new Uint8Array(digest))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('')
    return formatShortFingerprint(hex)
  } catch {
    return null
  }
}
