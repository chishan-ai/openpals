import { useRef } from 'react'
import type { KeyboardEvent } from 'react'

export const IME_POST_COMPOSITION_GUARD_MS = 100

export interface ImeCompositionState {
  readonly composing: boolean
  readonly lastCompositionEndAt: number
}

export interface ImeKeyboardEventLike {
  readonly key: string
  readonly keyCode?: number
  readonly nativeEvent?: {
    readonly isComposing?: boolean
    readonly keyCode?: number
  }
}

/**
 * Detect whether a keydown event belongs to an IME composition session
 * (e.g. pressing Enter in Chinese/Japanese/Korean IME to commit Latin text or a candidate).
 *
 * Covers both:
 * - Standard browsers where `isComposing` / `keyCode === 229` / `key === 'Process'` is set on `keydown`.
 * - macOS Safari / WebKit (and some Electron/IME combinations) where `compositionend` fires
 *   just before the committing `keydown` (`Enter`) event.
 */
export function isImeKeyEvent(
  event: ImeKeyboardEventLike,
  state: ImeCompositionState,
  now = Date.now(),
): boolean {
  if (
    state.composing ||
    event.nativeEvent?.isComposing === true ||
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229 ||
    event.key === 'Process'
  ) {
    return true
  }
  if (
    event.key === 'Enter' &&
    state.lastCompositionEndAt > 0 &&
    now - state.lastCompositionEndAt < IME_POST_COMPOSITION_GUARD_MS
  ) {
    return true
  }
  return false
}

export function useImeCompositionGuard() {
  const composingRef = useRef(false)
  const lastCompositionEndAtRef = useRef(0)

  return {
    compositionProps: {
      onCompositionStart: () => {
        composingRef.current = true
      },
      onCompositionEnd: () => {
        composingRef.current = false
        lastCompositionEndAtRef.current = Date.now()
      },
    },
    isImeEvent: (event: KeyboardEvent<HTMLElement>): boolean =>
      isImeKeyEvent(event, {
        composing: composingRef.current,
        lastCompositionEndAt: lastCompositionEndAtRef.current,
      }),
  }
}
