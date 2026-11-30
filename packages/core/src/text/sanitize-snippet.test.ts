import { describe, expect, it } from 'vitest'
import { sanitizeSnippet } from './sanitize-snippet'

describe('sanitizeSnippet', () => {
  it('returns an empty string for null, undefined, or whitespace-only input', () => {
    expect(sanitizeSnippet(null)).toBe('')
    expect(sanitizeSnippet(undefined)).toBe('')
    expect(sanitizeSnippet('   \n\t  ')).toBe('')
  })

  it('strips multiline YAML frontmatter blocks', () => {
    const raw = `---
title: Quarterly Plan
updated: 2026-10-07T18:17:57.621Z
tags: [planning, q4]
---

### Goals
Ship the new search experience.`

    expect(sanitizeSnippet(raw)).toBe('Goals Ship the new search experience.')
  })

  it('strips single-line collapsed YAML frontmatter', () => {
    const raw = '--- title: Kitchen Remodel updated: 2026-10-07T18:17:57.621Z --- Countertop quote arrived.'
    expect(sanitizeSnippet(raw)).toBe('Countertop quote arrived.')
  })

  it('strips Reflect UUID and hex pipe prefixes at start or after ellipsis', () => {
    expect(sanitizeSnippet('f47ac10b-58cc-4372-a567-0e02b2c3d479|Project kickoff notes')).toBe(
      'Project kickoff notes',
    )
    expect(sanitizeSnippet('…deadbeef1234| [budget] review with Alex')).toBe(
      '…[budget] review with Alex',
    )
    expect(sanitizeSnippet('abc123def | Follow up tomorrow')).toBe('Follow up tomorrow')
  })

  it('strips raw ISO 8601 timestamps while preserving plain dates and prose', () => {
    const raw =
      'Logged at 2026-10-07T18:17:57.621Z and synced 2026-10-08T09:00:00Z (+offset 2026-10-09T12:30:00-05:00) for 2026-10-12 review.'
    expect(sanitizeSnippet(raw)).toBe('Logged at and synced (+offset ) for 2026-10-12 review.')
  })

  it('strips markdown heading hashes while preserving hashtags and FTS highlights', () => {
    const raw = '### Weekly Sync\n## Action Items\nReview [proposal] tagged #travel and #q4-plan.'
    expect(sanitizeSnippet(raw)).toBe('Weekly Sync Action Items Review [proposal] tagged #travel and #q4-plan.')
  })

  it('collapses excessive whitespace and truncates cleanly when maxLength is given', () => {
    const raw = 'Line one\n\n\n   Line\t\ttwo    Line three'
    expect(sanitizeSnippet(raw)).toBe('Line one Line two Line three')
    expect(sanitizeSnippet(raw, { maxLength: 15 })).toBe('Line one Line…')
  })
})
