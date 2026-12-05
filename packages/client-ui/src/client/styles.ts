import type { StateDotState } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ActorKind, AgentActivityPhase, RoomConnectionState } from 'openpals-protocol'

const STYLE_ATTR = 'data-openpals-styles'
let styleRefCount = 0
let styleElement: HTMLStyleElement | null = null

const OPENPALS_CSS = `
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

.mp-input {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 10px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-family: var(--dsw-font-family);
  font-size: 12px;
  line-height: 18px;
  outline: none;
  transition: border-color 0.15s ease;
}

.mp-input:focus {
  border-color: var(--dsw-alias-state-business-primary);
}

/* HostRoomDialog — Provisioning Motion & 3-State UX */
@keyframes mp-tunnel-bridge-grow {
  0% { transform: scaleX(0.05); opacity: 0.4; }
  100% { transform: scaleX(1); opacity: 1; }
}

@keyframes mp-tunnel-pulse-travel {
  0% { left: 0; transform: scale(0.75); opacity: 0; }
  15% { left: 12%; transform: scale(1); opacity: 1; }
  85% { left: calc(88% - 8px); transform: scale(1); opacity: 1; }
  100% { left: calc(100% - 8px); transform: scale(0.75); opacity: 0; }
}

@keyframes mp-tunnel-aura-ripple {
  0% { transform: scale(0.85); opacity: 0.85; }
  100% { transform: scale(1.6); opacity: 0; }
}

@keyframes mp-tunnel-lock-pop {
  0% { transform: scale(0.88); }
  50% { transform: scale(1.07); }
  100% { transform: scale(1); }
}

@keyframes mp-step-fade-up {
  0% { opacity: 0; transform: translateY(8px); }
  100% { opacity: 1; transform: translateY(0); }
}

@keyframes mp-step-dot-pulse {
  0%, 100% { transform: scale(1); box-shadow: 0 0 0 0 rgba(74, 108, 247, 0.35); }
  50% { transform: scale(1.1); box-shadow: 0 0 0 5px rgba(74, 108, 247, 0); }
}

@keyframes mp-prog-shimmer {
  0% { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}

.mp-provision-hero {
  position: relative;
  padding: 18px 16px 14px;
  border-radius: var(--dsw-radius-md, 14px);
  border: var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-module-platform);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  overflow: hidden;
  animation: mp-step-fade-up 0.28s cubic-bezier(0.22, 1, 0.36, 1) both;
}

.mp-provision-diagram {
  position: relative;
  width: 100%;
  max-width: 376px;
  height: 60px;
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.mp-provision-node {
  position: relative;
  z-index: 2;
  width: 84px;
  height: 54px;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-layer-2);
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.06);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
}

.mp-provision-node--local {
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4A6CF7) 40%, var(--dsw-alias-border-l3));
}

.mp-provision-node--edge {
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #10B981) 45%, var(--dsw-alias-border-l3));
}

.mp-provision-track {
  position: absolute;
  left: 86px;
  right: 86px;
  top: 50%;
  height: 2px;
  margin-top: -1px;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4A6CF7) 20%, transparent);
  border-radius: 999px;
}

.mp-provision-bridge {
  position: absolute;
  inset: 0;
  background: var(--dsw-alias-state-business-primary, #4A6CF7);
  border-radius: 999px;
  transform-origin: left center;
  animation: mp-tunnel-bridge-grow 1.1s cubic-bezier(0.22, 1, 0.36, 1) both;
}

.mp-provision-pulse {
  position: absolute;
  left: 0;
  top: -3px;
  width: 8px;
  height: 8px;
  border-radius: 999px;
  background: var(--dsw-alias-state-business-primary, #4A6CF7);
  box-shadow: 0 0 8px color-mix(in srgb, var(--dsw-alias-state-business-primary, #4A6CF7) 65%, transparent);
  animation: mp-tunnel-pulse-travel 1.75s cubic-bezier(0.4, 0, 0.2, 1) infinite;
}

.mp-provision-pulse--2 {
  background: var(--dsw-alias-state-success-primary, #10B981);
  box-shadow: 0 0 8px color-mix(in srgb, var(--dsw-alias-state-success-primary, #10B981) 65%, transparent);
  animation-delay: 0.58s;
}

.mp-provision-pulse--3 {
  animation-delay: 1.16s;
}

.mp-provision-shield-wrap {
  position: absolute;
  left: 50%;
  top: 50%;
  width: 34px;
  height: 34px;
  margin-left: -17px;
  margin-top: -17px;
  z-index: 3;
  display: flex;
  align-items: center;
  justify-content: center;
}

.mp-provision-aura {
  position: absolute;
  inset: -6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4A6CF7) 16%, transparent);
  border: 1.5px solid color-mix(in srgb, var(--dsw-alias-state-business-primary, #4A6CF7) 40%, transparent);
  animation: mp-tunnel-aura-ripple 1.6s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.mp-provision-shield {
  position: relative;
  width: 32px;
  height: 32px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1.5px solid color-mix(in srgb, var(--dsw-alias-state-business-primary, #4A6CF7) 40%, var(--dsw-alias-border-l3));
  box-shadow: 0 2px 6px rgba(15, 23, 42, 0.08);
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--dsw-alias-state-business-primary, #4A6CF7);
  animation: mp-tunnel-lock-pop 0.5s cubic-bezier(0.22, 1, 0.36, 1) both;
}

.mp-provision-prog-fill {
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(
    90deg,
    var(--dsw-alias-state-business-primary, #4A6CF7) 0%,
    color-mix(in srgb, var(--dsw-alias-state-business-primary, #4A6CF7) 75%, #ffffff) 50%,
    var(--dsw-alias-state-business-primary, #4A6CF7) 100%
  );
  background-size: 200% 100%;
  transition: width 0.55s cubic-bezier(0.22, 1, 0.36, 1);
  animation: mp-prog-shimmer 2.2s linear infinite;
}

.mp-provision-step {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 12px;
  border: var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-module-platform);
  transition: background 0.25s ease, border-color 0.25s ease;
  animation: mp-step-fade-up 0.35s cubic-bezier(0.22, 1, 0.36, 1) both;
}

.mp-provision-step--active {
  background: var(--dsw-alias-state-business-tertiary, rgba(74, 108, 247, 0.08));
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4A6CF7) 35%, var(--dsw-alias-border-l2));
}

.mp-provision-step-dot {
  width: 22px;
  height: 22px;
  border-radius: 999px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  font-weight: 600;
  flex-shrink: 0;
  transition: background 0.25s ease, color 0.25s ease, border-color 0.25s ease;
}

.mp-provision-step-dot--done {
  background: var(--dsw-alias-state-success-primary, #10B981);
  color: #ffffff;
}

.mp-provision-step-dot--active {
  background: var(--dsw-alias-state-business-primary, #4A6CF7);
  color: #ffffff;
  animation: mp-step-dot-pulse 1.5s ease-in-out infinite;
}

.mp-provision-step-dot--pending {
  background: var(--dsw-alias-bg-layer-2);
  border: 1.5px solid var(--dsw-alias-border-l3);
  color: var(--dsw-alias-label-tertiary);
}

.mp-ready-banner {
  padding: 14px 16px;
  border-radius: var(--dsw-radius-md, 14px);
  border: var(--dsh-hairline-width, 0.5px) solid color-mix(in srgb, var(--dsw-alias-state-success-primary, #10B981) 35%, var(--dsw-alias-border-l2));
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #10B981) 9%, var(--dsw-alias-bg-layer-2));
  display: flex;
  align-items: center;
  gap: 12px;
  animation: mp-step-fade-up 0.3s cubic-bezier(0.22, 1, 0.36, 1) both;
}

.mp-ready-check {
  width: 34px;
  height: 34px;
  border-radius: 999px;
  background: var(--dsw-alias-state-success-primary, #10B981);
  color: #ffffff;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 15px;
  font-weight: 700;
  flex-shrink: 0;
  animation: mp-tunnel-lock-pop 0.45s cubic-bezier(0.22, 1, 0.36, 1) both;
}

.mp-sidebar-toggle-btn {
  width: 28px;
  height: 28px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
  transition: background var(--ds-transition-duration-fast, 0.1s) var(--ds-ease-in-out),
    color var(--ds-transition-duration-fast, 0.1s) var(--ds-ease-in-out);
}

.mp-sidebar-toggle-btn:hover,
.mp-sidebar-toggle-btn[data-active='true'] {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}

.mp-drawer-resize-handle {
  width: 7px;
  margin-left: -3px;
  margin-right: -3px;
  cursor: col-resize;
  position: relative;
  z-index: 6;
  flex-shrink: 0;
  touch-action: none;
  display: flex;
  align-items: center;
  justify-content: center;
  user-select: none;
}

.mp-drawer-resize-handle::after {
  content: '';
  width: 3px;
  height: 36px;
  border-radius: 999px;
  background: transparent;
  transition: background var(--ds-transition-duration-fast, 0.12s) var(--ds-ease-in-out);
}

.mp-drawer-resize-handle:hover::after,
.mp-drawer-resize-handle[data-dragging='true']::after {
  background: var(--dsw-alias-state-business-primary, #2b6cf6);
  opacity: 0.55;
}

.mp-drawer-backdrop {
  position: absolute;
  inset: 0;
  background: rgba(15, 18, 23, 0.24);
  z-index: 24;
}

.mp-overlay-drawer-left {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  z-index: 25;
  box-shadow: var(--mp-elevation-prominent);
}

.mp-overlay-drawer-right {
  position: absolute;
  top: 0;
  bottom: 0;
  right: 0;
  z-index: 25;
  box-shadow: var(--mp-elevation-prominent);
}

.mp-back-inspector-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 8px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: none;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  font-family: var(--dsw-font-family);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  flex-shrink: 0;
  white-space: nowrap;
  transition: background var(--ds-transition-duration-fast, 0.1s) var(--ds-ease-in-out),
    color var(--ds-transition-duration-fast, 0.1s) var(--ds-ease-in-out);
}

.mp-back-inspector-btn:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}

@media (prefers-reduced-motion: reduce) {
  .mp-provision-hero,
  .mp-provision-bridge,
  .mp-provision-pulse,
  .mp-provision-aura,
  .mp-provision-shield,
  .mp-provision-prog-fill,
  .mp-provision-step,
  .mp-provision-step-dot--active,
  .mp-ready-banner,
  .mp-ready-check {
    animation: none !important;
  }
}
`

export function installOpenPalsStyles(): () => void {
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
      styleElement.textContent = OPENPALS_CSS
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
