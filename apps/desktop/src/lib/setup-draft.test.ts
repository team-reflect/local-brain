// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearDraft, newDraft, readDraft, saveDraft } from './setup-draft'

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('setup draft storage', () => {
  it('round-trips and clears a draft for one folder', () => {
    const draft = newDraft()
    saveDraft('/a', draft)
    expect(localStorage.getItem('onboarding.draft.v1:/a')).toBe(JSON.stringify(draft))
    expect(readDraft('/a')).toEqual(draft)
    expect(readDraft('/b')).toBeNull()
    clearDraft('/a')
    expect(readDraft('/a')).toBeNull()
  })

  it('ignores an empty root and unusable stored values', () => {
    saveDraft('', newDraft())
    expect(localStorage.length).toBe(0)
    expect(readDraft('')).toBeNull()
    localStorage.setItem('onboarding.draft.v1:/a', '{not json')
    expect(readDraft('/a')).toBeNull()
    localStorage.setItem('onboarding.draft.v1:/a', '{"step":9}')
    expect(readDraft('/a')).toBeNull()
  })

  it('stays usable when storage throws', () => {
    const locked = (): never => {
      throw new Error('denied')
    }
    vi.stubGlobal('localStorage', {
      getItem: locked,
      setItem: locked,
      removeItem: locked,
      clear: () => undefined,
    })
    expect(readDraft('/a')).toBeNull()
    expect(() => saveDraft('/a', newDraft())).not.toThrow()
    expect(() => clearDraft('/a')).not.toThrow()
  })
})
