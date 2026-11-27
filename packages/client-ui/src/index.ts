import type { Context } from '@deepseek-ai/cordis'

export const name = 'multiplayer-ui'

/** Host half of a `dsh.client` package is a deliberate no-op (same as `ui-schedule`). */
export function apply(_ctx: Context): void {}
