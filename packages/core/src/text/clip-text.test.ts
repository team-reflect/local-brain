import { describe, expect, it } from 'vitest'
import { clipText } from './clip-text'

describe('clipText', () => {
  it('returns text that fits unchanged', () => {
    expect(clipText('hello', 5)).toBe('hello')
  })

  it('ends clipped text with an ellipsis and no space before it', () => {
    expect(clipText('hello world', 7)).toBe('hello…')
  })

  it('drops an emoji at the cut whole instead of leaving half a surrogate pair', () => {
    expect(clipText('ab😀cd', 4)).toBe('ab…')
    expect(clipText('ab😀cd', 5)).toBe('ab😀…')
  })
})
