import { describe, expect, it } from 'vitest'
import { safeSlice } from './safe-slice'

describe('safeSlice', () => {
  it('slices plain text exactly like String.slice', () => {
    expect(safeSlice('abcdef', 3)).toBe('abc')
    expect(safeSlice('abc', 10)).toBe('abc')
    expect(safeSlice('abc', 0)).toBe('')
    expect(safeSlice('abc', -1)).toBe('')
  })

  it('drops an emoji the cut would split and keeps one that fits', () => {
    expect(safeSlice('ab😀cd', 3)).toBe('ab')
    expect(safeSlice('ab😀cd', 4)).toBe('ab😀')
    expect(safeSlice('😀', 1)).toBe('')
  })
})
