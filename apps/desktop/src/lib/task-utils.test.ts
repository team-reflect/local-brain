import { describe, expect, it } from 'vitest'
import type { Task, UpcomingEvent } from '@local-brain/core'
import { cleanBriefMarkdown, parseDailyBriefSections } from '../components/brief-sections'
import { detectEventConflicts } from '../components/upcoming-schedule'
import {
  computeSnoozeDate,
  extractFirstName,
  formatRelativeDueDate,
  groupActiveTasks,
  groupTodayTasks,
  selectNeedsAttentionTasks,
  timeOfDayGreeting,
} from './task-utils'

function task(id: string, patch: Partial<Task> = {}): Task {
  return {
    id,
    title: id,
    description: null,
    status: 'open',
    priority: null,
    projectId: null,
    dueAt: null,
    scheduledFor: null,
    completedAt: null,
    originDocumentId: null,
    originInteractionId: null,
    sourceRecordType: null,
    sourceRecordId: null,
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-01T00:00:00.000Z',
    archivedAt: null,
    ...patch,
  }
}

function upcomingEvent(id: string, patch: Partial<UpcomingEvent> = {}): UpcomingEvent {
  return {
    id,
    kind: 'event',
    title: id,
    occurredAt: '2026-11-30T15:00:00.000Z',
    endedAt: '2026-11-30T16:00:00.000Z',
    durationSeconds: 3600,
    location: null,
    summary: null,
    channel: null,
    metadataJson: null,
    originalUrl: null,
    isAllDay: false,
    subtype: null,
    venueName: null,
    projects: [],
    people: [],
    ...patch,
  }
}

describe('groupTodayTasks', () => {
  it('assigns each actionable task to one operational bucket', () => {
    const groups = groupTodayTasks(
      [
        task('overdue', { dueAt: '2026-07-12' }),
        task('today', { dueAt: '2026-07-13', scheduledFor: '2026-07-14' }),
        task('scheduled-later', { scheduledFor: '2026-07-16' }),
        task('scheduled-sooner', { scheduledFor: '2026-07-14' }),
        task('waiting', { status: 'waiting', dueAt: '2026-07-12' }),
        task('blocked', { status: 'blocked' }),
        task('open'),
        task('done', { status: 'done' }),
        task('cancelled', { status: 'cancelled' }),
      ],
      '2026-07-13',
    )

    expect(groups.due.map((item) => item.id)).toEqual(['overdue', 'today'])
    expect(groups.scheduled.map((item) => item.id)).toEqual(['scheduled-sooner', 'scheduled-later'])
    expect(groups.waiting.map((item) => item.id)).toEqual(['waiting', 'blocked'])
    expect(groups.open.map((item) => item.id)).toEqual(['open'])
  })
})

describe('selectNeedsAttentionTasks & groupActiveTasks', () => {
  it('prioritizes due soon, then recent overdue, then scheduled and open tasks', () => {
    const selected = selectNeedsAttentionTasks(
      [
        task('open-low', { priority: 3 }),
        task('overdue-old', { dueAt: '2026-08-25' }),
        task('overdue-recent', { dueAt: '2026-11-28' }),
        task('due-tomorrow', { dueAt: '2026-11-30' }),
        task('waiting', { status: 'waiting', dueAt: '2026-11-29' }),
        task('scheduled', { scheduledFor: '2026-12-02' }),
      ],
      '2026-11-29',
    )

    expect(selected.totalCount).toBe(5)
    expect(selected.items.map((item) => item.id)).toEqual([
      'due-tomorrow',
      'overdue-recent',
      'overdue-old',
      'scheduled',
      'open-low',
    ])
  })

  it('buckets active tasks into Due Soon, Upcoming, No Due Date, and Overdue Backlog', () => {
    const buckets = groupActiveTasks(
      [
        task('overdue-aug', { dueAt: '2026-08-25' }),
        task('overdue-nov', { dueAt: '2026-11-27' }),
        task('due-tomorrow', { dueAt: '2026-11-30' }),
        task('due-this-week', { dueAt: '2026-12-05' }),
        task('upcoming', { dueAt: '2026-12-20' }),
        task('undated', { priority: 1 }),
      ],
      '2026-11-29',
    )

    expect(buckets.dueSoon.map((item) => item.id)).toEqual(['due-tomorrow', 'due-this-week'])
    expect(buckets.upcoming.map((item) => item.id)).toEqual(['upcoming'])
    expect(buckets.noDueDate.map((item) => item.id)).toEqual(['undated'])
    expect(buckets.overdue.map((item) => item.id)).toEqual(['overdue-nov', 'overdue-aug'])
  })

  it('preserves pre-completion list order when a completing undated task gets a newer updatedAt', () => {
    const top = task('top', { updatedAt: '2026-11-28T10:00:00.000Z' })
    const middle = task('middle', { updatedAt: '2026-11-27T10:00:00.000Z' })
    const bottomCompleted = task('bottom', {
      status: 'done',
      updatedAt: '2026-12-02T18:00:00.000Z',
    })
    const snapshots = new Map([['bottom', { updatedAt: '2026-11-26T10:00:00.000Z' }]])

    const buckets = groupActiveTasks([top, middle, bottomCompleted], '2026-11-29', snapshots)
    expect(buckets.noDueDate.map((item) => item.id)).toEqual(['top', 'middle', 'bottom'])

    const needsAttention = selectNeedsAttentionTasks(
      [top, middle, bottomCompleted],
      '2026-11-29',
      8,
      snapshots,
    )
    expect(needsAttention.totalCount).toBe(2)
    expect(needsAttention.items.map((item) => item.id)).toEqual(['top', 'middle', 'bottom'])
  })
})

describe('date, snooze, and greeting helpers', () => {
  it('formats relative due dates with semantic tones', () => {
    expect(formatRelativeDueDate('2026-08-25', '2026-11-29')).toEqual({
      label: 'Overdue · Aug 25',
      tone: 'danger',
      isOverdue: true,
    })
    expect(formatRelativeDueDate('2026-11-29', '2026-11-29')).toEqual({
      label: 'Today',
      tone: 'warning',
      isOverdue: false,
    })
    expect(formatRelativeDueDate('2026-11-30', '2026-11-29')).toEqual({
      label: 'Tomorrow',
      tone: 'warning',
      isOverdue: false,
    })
    expect(formatRelativeDueDate('2026-12-15', '2026-11-29')).toEqual({
      label: 'Dec 15',
      tone: 'muted',
      isOverdue: false,
    })
  })

  it('computes +7d snooze dates from today or future due date', () => {
    expect(computeSnoozeDate(null, '2026-11-29', 7)).toBe('2026-12-06')
    expect(computeSnoozeDate('2026-08-25', '2026-11-29', 7)).toBe('2026-12-06')
    expect(computeSnoozeDate('2026-12-03', '2026-11-29', 7)).toBe('2026-12-10')
  })

  it('extracts first name and time-of-day greeting cleanly', () => {
    expect(extractFirstName(null, 'Alex MacCaw')).toBe('Alex')
    expect(extractFirstName('Al', 'Alex MacCaw')).toBe('Al')
    expect(extractFirstName(null, null)).toBe('there')

    expect(timeOfDayGreeting(new Date(2026, 10, 29, 9, 0))).toBe('Good morning')
    expect(timeOfDayGreeting(new Date(2026, 10, 29, 14, 0))).toBe('Good afternoon')
    expect(timeOfDayGreeting(new Date(2026, 10, 29, 19, 0))).toBe('Good evening')
  })
})

describe('detectEventConflicts', () => {
  it('flags overlapping timed events on the same day while ignoring all-day and sequential ones', () => {
    const conflicts = detectEventConflicts([
      upcomingEvent('all-day', { isAllDay: true, occurredAt: '2026-11-30T00:00:00.000Z' }),
      upcomingEvent('a', {
        occurredAt: '2026-11-30T15:00:00.000Z',
        endedAt: '2026-11-30T16:00:00.000Z',
      }),
      upcomingEvent('b', {
        occurredAt: '2026-11-30T15:30:00.000Z',
        endedAt: '2026-11-30T16:30:00.000Z',
      }),
      upcomingEvent('c', {
        occurredAt: '2026-11-30T16:30:00.000Z',
        endedAt: '2026-11-30T17:00:00.000Z',
      }),
    ])

    expect([...conflicts].sort()).toEqual(['a', 'b'])
  })
})

describe('parseDailyBriefSections', () => {
  it('strips redundant daily brief title, tightens padded metadata, and counts bullets', () => {
    const raw = [
      '# Daily Brief — Sunday, November 29, 2026',
      '',
      '## Top Immediate Personal Priorities',
      '- Confirm walkthrough (  due 2026-11-30  )',
      '- Renew Texas Gas autopay ( `due 2026-12-14` )',
      '',
      '## Key Waiting Items',
      '- Waiting on CPA quote',
      '- Waiting on roof permit',
      '- Waiting on flight refund',
    ].join('\n')

    const parsed = parseDailyBriefSections(raw)
    expect(parsed.intro).toBe('')
    expect(parsed.sections).toHaveLength(2)
    expect(parsed.sections[0]?.title).toBe('Top Immediate Personal Priorities')
    expect(parsed.sections[0]?.bulletCount).toBe(2)
    expect(parsed.sections[0]?.body).toContain('(`due 2026-11-30`)')
    expect(parsed.sections[0]?.body).toContain('(`due 2026-12-14`)')
    expect(parsed.sections[1]?.title).toBe('Key Waiting Items')
    expect(parsed.sections[1]?.bulletCount).toBe(3)
    expect(cleanBriefMarkdown('Daily Brief — Sunday, Nov 29\n\nHello world')).toBe('Hello world')
  })
})
