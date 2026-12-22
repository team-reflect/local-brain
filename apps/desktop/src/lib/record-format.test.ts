import { describe, expect, it } from 'vitest'
import { formatBodyProse } from './record-format'

describe('formatBodyProse', () => {
  it('drops import artifacts but keeps dates, numbers, and prose between rules', () => {
    expect(formatBodyProse('---\ntitle: Kickoff\n---\nBody')).toBe('Body')
    expect(formatBodyProse('abc123def | Kickoff')).toBe('Kickoff')
    expect(formatBodyProse('2026-01-05 | Kickoff call')).toBe('2026-01-05 | Kickoff call')
    const ruled = '---\nAgenda\n- Budget\n---\nAction items'
    expect(formatBodyProse(ruled)).toBe(ruled)
  })
})
