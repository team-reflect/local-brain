import { describe, expect, it } from 'vitest'
import { formatInteractionNotes } from './format-interaction-notes'

describe('formatInteractionNotes', () => {
  it('returns an empty string for null, undefined, or whitespace-only input', () => {
    expect(formatInteractionNotes(null)).toBe('')
    expect(formatInteractionNotes(undefined)).toBe('')
    expect(formatInteractionNotes('   \n\t  ')).toBe('')
  })

  it('strips YAML frontmatter and Reflect UUID pipe prefixes while preserving normal Markdown', () => {
    const raw = `---
title: Investor Sync
updated: 2026-10-07T18:17:57.621Z
---

f47ac10b-58cc-4372-a567-0e02b2c3d479|## Key Takeaways

- Follow up with **Alana** on Q1 hiring.
- Share deck by Friday.`

    expect(formatInteractionNotes(raw)).toBe(
      '## Key Takeaways\n\n- Follow up with **Alana** on Q1 hiring.\n- Share deck by Friday.',
    )
  })

  it('formats line-based legacy Google Calendar dumps into clean Markdown without noisy internal headers', () => {
    const raw = [
      'Source calendar: gws-alicewyatt1_gmail_com',
      'Event ID: apgoveskdt3999le9umpqj18a8_20261201T163000Z',
      'Updated: 2026-10-29T13:23:00.511Z',
      'Alice Session <> Picardo',
      'Start: {"dateTime": "2026-12-01T10:30:00-06:00", "timeZone": "America/Chicago"}',
      'End: {"dateTime": "2026-12-01T11:30:00-06:00", "timeZone": "America/Chicago"}',
      'Location:',
      'Description:',
      'Attendees: [{"email": "alex@picardo.health", "responseStatus": "needsAction"}, {"email": "alana@picardo.health", "organizer": true, "responseStatus": "accepted"}]',
    ].join('\n')

    const formatted = formatInteractionNotes(raw)
    expect(formatted).not.toContain('Source calendar:')
    expect(formatted).not.toContain('Event ID:')
    expect(formatted).not.toContain('Updated:')
    expect(formatted).not.toContain('{"dateTime"')
    expect(formatted).not.toContain('Location:')
    expect(formatted).not.toContain('Description:')
    expect(formatted).toContain('- **Start:** Tue, Dec 1, 2026, 10:30 AM CST')
    expect(formatted).toContain('- **End:** Tue, Dec 1, 2026, 11:30 AM CST')
    expect(formatted).toContain('### Attendees')
    expect(formatted).toContain('- alex@picardo.health — pending')
    expect(formatted).toContain('- alana@picardo.health — organizer, accepted')
  })

  it('handles Calendar source / Calendar event ID headers, all-day dates, location, and multiline HTML description', () => {
    const raw = [
      'Calendar source: calendar-merari.json',
      'Calendar event ID: evt-merari-99',
      'Updated: 2026-11-01T09:00:00Z',
      'Offsite Retreat',
      'Start: {"date": "2026-12-04"}',
      'End: {"date": "2026-12-05"}',
      'Location: Barton Creek Resort',
      'Description: <p>Bring <b>notebooks</b>.</p>',
      'Second line of agenda.',
      '-::~:~::~:~:~::~:~::-',
      'Join with Google Meet: https://meet.google.com/abc-defg-hij',
      '-::~:~::~:~:~::~:~::-',
      'Attendees: [{"displayName": "Lauren Brandenburgh", "email": "lauren@picardo.health", "responseStatus": "tentative"}]',
    ].join('\n')

    const formatted = formatInteractionNotes(raw)
    expect(formatted).not.toContain('Calendar source:')
    expect(formatted).not.toContain('Calendar event ID:')
    expect(formatted).not.toContain('Join with Google Meet')
    expect(formatted).toContain('- **Start:** Fri, Dec 4, 2026 (all day)')
    expect(formatted).toContain('- **End:** Sat, Dec 5, 2026 (all day)')
    expect(formatted).toContain('- **Location:** Barton Creek Resort')
    expect(formatted).toContain('Bring **notebooks**.\n\nSecond line of agenda.')
    expect(formatted).toContain(
      '- Lauren Brandenburgh (lauren@picardo.health) — tentative',
    )
  })

  it('formats raw JSON calendar event payloads into readable Markdown', () => {
    const raw = JSON.stringify({
      summary: 'Design Review',
      start: { dateTime: '2026-12-01T16:30:00Z' },
      end: { dateTime: '2026-12-01T17:15:00Z' },
      location: 'Conference Room B',
      description: 'Review <a href="https://example.com/spec">spec</a>.',
      attendees: [
        { displayName: 'Alana Podrx', email: 'alana@picardo.health', organizer: true, responseStatus: 'accepted' },
        { email: 'alex@picardo.health', responseStatus: 'accepted' },
      ],
    })

    const formatted = formatInteractionNotes(raw)
    expect(formatted).not.toContain('{"summary"')
    expect(formatted).toContain('- **Start:** Tue, Dec 1, 2026, 4:30 PM UTC')
    expect(formatted).toContain('- **End:** Tue, Dec 1, 2026, 5:15 PM UTC')
    expect(formatted).toContain('- **Location:** Conference Room B')
    expect(formatted).toContain('Review [spec](https://example.com/spec).')
    expect(formatted).toContain('- Alana Podrx (alana@picardo.health) — organizer, accepted')
    expect(formatted).toContain('- alex@picardo.health — accepted')
  })

  it('leaves normal notes that mention Event ID, Location, or Start untouched', () => {
    const prose = 'Start: Kick off Q1 planning\nLocation: Austin office\nNotes: Bring laptop.'
    expect(formatInteractionNotes(prose)).toBe(prose)

    const incident = 'Incident notes\nEvent ID: auth-failure-42\nLocation: login handler\nDo not retry until audit completes.'
    expect(formatInteractionNotes(incident)).toBe(incident)
  })

  it('keeps dates, numbers, and words before a pipe while stripping hex ids', () => {
    const table = '2026-01-05 | Kickoff call\n1234567 | invoice\nfacade | paint colour'
    expect(formatInteractionNotes(table)).toBe(table)
    expect(formatInteractionNotes('abc123def | Kickoff call')).toBe('Kickoff call')
  })

  it('keeps prose that sits between two horizontal rules', () => {
    const prose = '---\nAgenda\n- Budget\n- Hiring\n---\nAction items: call Dana'
    expect(formatInteractionNotes(prose)).toBe(prose)
    const labelled = '---\nAttendees: Dana, Lee\nNext step: send deck\n---\nNotes'
    expect(formatInteractionNotes(labelled)).toBe(labelled)
    expect(formatInteractionNotes('---\ntitle: Sync\ntags:\n  - a\n- b\n---\nBody')).toBe('Body')
  })

  it('leaves an email with an event id and a human-written start time untouched', () => {
    const email = [
      'Your ticket is confirmed',
      'Event ID: 8841',
      'Start: 7pm Friday',
      'Doors open at 6pm, gate code 4412.',
      'Bring photo ID.',
    ].join('\n')
    expect(formatInteractionNotes(email)).toBe(email)
  })

  it('keeps unlabelled lines found inside a legacy calendar dump', () => {
    const formatted = formatInteractionNotes(
      'Event ID: evt-1\nOffsite\nStart: 2026-12-01\nGate code 4412.',
    )
    expect(formatted).toBe('- **Start:** Tue, Dec 1, 2026 (all day)\n\nGate code 4412.')
  })

  it('preserves header-like lines inside a legacy calendar dump description', () => {
    const raw = [
      'Source calendar: gws-alex_picardo_health',
      'Event ID: evt-desc-1',
      'Start: {"dateTime": "2026-12-01T10:30:00-06:00"}',
      'Description: Agenda',
      'Location: Discuss launch cities',
      'Continue with the budget review.',
      'Attendees: [{"email": "alex@picardo.health", "responseStatus": "accepted"}]',
    ].join('\n')

    const formatted = formatInteractionNotes(raw)
    expect(formatted).toContain('Agenda\nLocation: Discuss launch cities\nContinue with the budget review.')
    expect(formatted).toContain('- alex@picardo.health — accepted')
  })
})
