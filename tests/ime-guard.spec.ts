import { describe, expect, it } from 'vitest'
import {
  IME_POST_COMPOSITION_GUARD_MS,
  isImeKeyEvent,
} from '../packages/client-ui/src/client/ime-utils.js'

describe('isImeKeyEvent', () => {
  it('allows a normal Enter keydown when not composing', () => {
    expect(
      isImeKeyEvent(
        { key: 'Enter', keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } },
        { composing: false, lastCompositionEndAt: 0 },
        1000,
      ),
    ).toBe(false)
  })

  it('blocks Enter while compositionstart is active', () => {
    expect(
      isImeKeyEvent(
        { key: 'Enter', keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } },
        { composing: true, lastCompositionEndAt: 0 },
        1000,
      ),
    ).toBe(true)
  })

  it('blocks Enter when nativeEvent.isComposing is true', () => {
    expect(
      isImeKeyEvent(
        { key: 'Enter', keyCode: 13, nativeEvent: { isComposing: true, keyCode: 13 } },
        { composing: false, lastCompositionEndAt: 0 },
        1000,
      ),
    ).toBe(true)
  })

  it('blocks keydown with keyCode 229 or key Process', () => {
    expect(
      isImeKeyEvent(
        { key: 'Enter', keyCode: 229, nativeEvent: { isComposing: false, keyCode: 229 } },
        { composing: false, lastCompositionEndAt: 0 },
        1000,
      ),
    ).toBe(true)

    expect(
      isImeKeyEvent(
        { key: 'Process', keyCode: 229, nativeEvent: { isComposing: false, keyCode: 229 } },
        { composing: false, lastCompositionEndAt: 0 },
        1000,
      ),
    ).toBe(true)
  })

  it('blocks Enter immediately after compositionend (Safari/WebKit IME commit order)', () => {
    const endAt = 5000
    expect(
      isImeKeyEvent(
        { key: 'Enter', keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } },
        { composing: false, lastCompositionEndAt: endAt },
        endAt + IME_POST_COMPOSITION_GUARD_MS - 1,
      ),
    ).toBe(true)

    // Non-Enter keys right after compositionend should still pass through
    expect(
      isImeKeyEvent(
        { key: 'Escape', keyCode: 27, nativeEvent: { isComposing: false, keyCode: 27 } },
        { composing: false, lastCompositionEndAt: endAt },
        endAt + 10,
      ),
    ).toBe(false)

    // Enter after the guard window expires should submit normally
    expect(
      isImeKeyEvent(
        { key: 'Enter', keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } },
        { composing: false, lastCompositionEndAt: endAt },
        endAt + IME_POST_COMPOSITION_GUARD_MS,
      ),
    ).toBe(false)
  })
})
