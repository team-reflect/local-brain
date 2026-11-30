import { describe, expect, it } from 'vitest'
import { getProjectColor } from './project-colors'

describe('getProjectColor', () => {
  it('maps curated life areas to expected subtle colors case-insensitively', () => {
    expect(getProjectColor('House').dot).toContain('orange')
    expect(getProjectColor('house remodel').dot).toContain('orange')
    expect(getProjectColor('Finance').dot).toContain('emerald')
    expect(getProjectColor('Travel').dot).toContain('sky')
    expect(getProjectColor('Health').dot).toContain('rose')
    expect(getProjectColor('Picardo').dot).toContain('indigo')
    expect(getProjectColor('Personal').dot).toContain('violet')
    expect(getProjectColor('Reflect').dot).toContain('amber')
  })

  it('returns deterministic tokens for arbitrary project names', () => {
    const first = getProjectColor('Apollo Launch')
    const second = getProjectColor('  apollo launch  ')

    expect(first).toEqual(second)
    expect(first.dot).toMatch(/^bg-/)
    expect(first.badge).toContain('text-')
    expect(first.text).toMatch(/^text-/)
    expect(first.hex).toMatch(/^#[0-9A-F]{6}$/i)
  })

  it('handles empty names gracefully', () => {
    const color = getProjectColor('   ')
    expect(color.hex).toMatch(/^#[0-9A-F]{6}$/i)
  })
})
