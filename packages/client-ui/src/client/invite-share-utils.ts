import type { Handle } from 'openpals-protocol'

export interface SoloSandboxAgentSpec {
  readonly handle: Handle
  readonly displayName: string
  readonly roleSummary: string
}

export interface SoloSandboxPreset {
  readonly roomName: string
  readonly starterPrompt: string
  readonly agents: readonly SoloSandboxAgentSpec[]
}

const INVITE_URI_RE = /dshm:\/\/[^\s<>"'`）】》」』]+/i
const TRAILING_NOISE_RE = /[.,;!?。，；！？)\]】》」』]+$/

/**
 * Extract the first `dshm://...` invite URI from arbitrary pasted text
 * (either a bare invite URI or a full multi-line team invite message).
 * Never logs or transforms the `#psk` fragment.
 */
export function extractInviteUri(raw: string): string | null {
  const match = INVITE_URI_RE.exec(raw)
  if (!match) return null
  const cleaned = match[0].replace(TRAILING_NOISE_RE, '')
  if (!cleaned.toLowerCase().startsWith('dshm://') || cleaned.length <= 'dshm://'.length) {
    return null
  }
  return cleaned
}

/**
 * Format a ready-to-send bilingual team invite card containing a 1-line
 * OpenPals install hint for teammates alongside the encrypted `dshm://` URI.
 */
export function formatTeamInviteMessage(params: {
  readonly inviteUri: string
  readonly roomName?: string
  readonly locale: 'zh' | 'en'
}): string {
  const cleanUri = params.inviteUri.trim()
  const room = params.roomName?.trim()

  if (params.locale === 'en') {
    const title = room
      ? `Join my OpenPals multiplayer AI coding room "${room}" (end-to-end encrypted; your code & approvals stay local).`
      : 'Join my OpenPals multiplayer AI coding room (end-to-end encrypted; your code & approvals stay local).'
    return [
      title,
      '1. Install OpenPals in DeepSeek Harness: Plugins -> Add plugin -> `openpals` (or run `npx openpals join`)',
      '2. Open OpenPals -> Join room and paste this entire message (or the link below):',
      cleanUri,
    ].join('\n')
  }

  const title = room
    ? `邀请你加入我的 OpenPals 多人 AI 编程房间「${room}」（端到端加密，代码与高危审批仅留各自本机）。`
    : '邀请你加入我的 OpenPals 多人 AI 编程房间（端到端加密，代码与高危审批仅留各自本机）。'
  return [
    title,
    '1. 还没装插件？在 DeepSeek Harness「插件 → 添加插件」搜索安装 `openpals`（或终端运行 `npx openpals join`）',
    '2. 打开左侧 OpenPals → 加入房间，直接粘贴整段消息或下方邀请链接即可加入：',
    cleanUri,
  ].join('\n')
}

export function getSoloSandboxPreset(locale: 'zh' | 'en'): SoloSandboxPreset {
  if (locale === 'en') {
    return {
      roomName: 'Local Dual-Agent Sandbox',
      starterPrompt:
        '@fe-dev @reviewer Collaborate on a login API design with rate limiting and graceful fallback: @fe-dev propose the UI flow & payload schema, then @reviewer audit edge cases and security.',
      agents: [
        {
          handle: 'fe-dev' as Handle,
          displayName: 'Frontend Partner',
          roleSummary: 'Frontend UX, component breakdown & API schema draft (discussion-only sandbox)',
        },
        {
          handle: 'reviewer' as Handle,
          displayName: 'Code Reviewer',
          roleSummary: 'Security checks, edge-case review & architecture critique (discussion-only sandbox)',
        },
      ],
    }
  }

  return {
    roomName: '本地双 Agent 演练房',
    starterPrompt:
      '@fe-dev @reviewer 一起协作设计一个带限流与降级提示的登录接口方案：请 @fe-dev 先给出前端交互与接口字段草案，再请 @reviewer 补充安全与边界审查要点。',
    agents: [
      {
        handle: 'fe-dev' as Handle,
        displayName: '前端搭档',
        roleSummary: '负责前端交互拆解、组件设计与接口字段草案（纯讨论演练）',
      },
      {
        handle: 'reviewer' as Handle,
        displayName: '审校搭档',
        roleSummary: '负责安全边界检查、异常兜底与技术方案评审（纯讨论演练）',
      },
    ],
  }
}
