import { describe, expect, it } from 'vitest'
import { foldAccents, foldedGlob } from './accent-fold'

describe('foldAccents', () => {
  it('folds case and Latin accents, composed or decomposed', () => {
    expect(foldAccents('Élodie GARCÍA')).toBe('elodie garcia')
    expect(foldAccents('E\u0301lodie')).toBe('elodie')
    expect(foldAccents('Nguyễn')).toBe('nguyen')
  })

  it('keeps marks that carry meaning in other scripts', () => {
    expect(foldAccents('Андрей')).toBe('андрей')
    expect(foldAccents('हिन्दी')).toBe('हिन्दी')
  })
})

describe('foldedGlob', () => {
  it('escapes GLOB metacharacters', () => {
    expect(foldedGlob('1*?[')).toBe('1[*][?][[]')
  })
})
