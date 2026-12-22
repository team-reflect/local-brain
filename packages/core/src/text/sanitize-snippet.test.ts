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
    expect(sanitizeSnippet('--- \ntags: [arch]\n--- Engine summary.')).toBe('Engine summary.')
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

  it('keeps dates and numbers before a pipe, and prose between rules', () => {
    expect(sanitizeSnippet('2026-01-05 | Kickoff call')).toBe('2026-01-05 | Kickoff call')
    expect(sanitizeSnippet('1234567 | invoice')).toBe('1234567 | invoice')
    expect(sanitizeSnippet('---\nAgenda\n- Budget\n---\nAction items: call Dana')).toBe(
      'Agenda - Budget Action items: call Dana',
    )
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

  it('strips legacy line-based and inline calendar dump metadata while preserving highlights', () => {
    const multiline = [
      'Source calendar: gws-alicewyatt1_gmail_com',
      'Event ID: apgoveskdt3999le9umpqj18a8_20261201T163000Z',
      'Updated: 2026-10-29T13:23:00.511Z',
      'Alice Session <> Picardo',
      'Start: {"dateTime": "2026-12-01T10:30:00-06:00", "timeZone": "America/Chicago"}',
      'End: {"dateTime": "2026-12-01T11:30:00-06:00", "timeZone": "America/Chicago"}',
      'Location:',
      'Description:',
      'Attendees: [{"email": "alex@picardo.health", "responseStatus": "needsAction"}]',
    ].join('\n')

    expect(sanitizeSnippet(multiline)).toBe('Alice Session <> Picardo')

    const inlineFts =
      'Source calendar: gws-alex Event ID: evt123 Updated: 2026-10-29T13:23:00Z Q4 Review Start: {"dateTime": "2026-12-01T10:30:00-06:00"} End: {"dateTime": "2026-12-01T11:30:00-06:00"} Location: Austin HQ Description: Review [budget] and staffing Attendees: [{"email": "alex@maccaw.org"…'

    expect(sanitizeSnippet(inlineFts)).toBe('Q4 Review Austin HQ Review [budget] and staffing')
  })

  it('extracts readable text from raw JSON calendar event snippets without leaking JSON noise', () => {
    const rawJson = JSON.stringify({
      summary: 'Design Review',
      start: { dateTime: '2026-12-01T10:00:00Z' },
      end: { dateTime: '2026-12-01T11:00:00Z' },
      location: 'Room 4B',
      description: 'Walk through [prototype] flows',
      attendees: [{ email: 'alana@picardo.health', responseStatus: 'accepted' }],
    })

    expect(sanitizeSnippet(rawJson)).toBe('Design Review Room 4B Walk through [prototype] flows')
  })

  it('preserves non-calendar JSON payloads that happen to contain a numeric start key', () => {
    const nonCalendar = '{"start":0,"limit":10,"query":"budget"}'
    expect(sanitizeSnippet(nonCalendar)).toBe(nonCalendar)
  })

  it('collapses excessive whitespace and truncates cleanly when maxLength is given', () => {
    const raw = 'Line one\n\n\n   Line\t\ttwo    Line three'
    expect(sanitizeSnippet(raw)).toBe('Line one Line two Line three')
    expect(sanitizeSnippet(raw, { maxLength: 15 })).toBe('Line one Line…')
  })
})
