import { beforeEach, describe, expect, it } from 'vitest'
import {
  bulkArchiveStaleTasks,
  db,
  getBrainHealth,
  isTaskStale,
  setBridge,
  setTaskStatus,
} from '../../index'
import { captureDbBridge } from '../../test/bridge'

const NOW = new Date('2026-11-30T12:00:00.000Z')

interface HealthQueryFixtures {
  sources?: Array<{ id: string; slug: string; name: string }>
  interactions?: Array<{ source_id: string; count: number; latest_at: string | null }>
  documents?: Array<{ source_id: string; count: number; latest_at: string | null }>
  totalChunks?: number
  embeddedChunks?: number
  staleOpenTasks?: number
  latestBriefAt?: string | null
  calendarSettingsJson?: string | null
}

function installHealthBridge(fixtures: HealthQueryFixtures = {}): void {
  setBridge({
    invoke: (command, args) => {
      if (command !== 'db_query') return Promise.resolve(1)
      const sql = String(args['sql'] ?? '')
      if (sql.includes('from "sources"')) {
        return Promise.resolve(fixtures.sources ?? [])
      }
      if (sql.includes('inner join "interactions"')) {
        return Promise.resolve(fixtures.interactions ?? [])
      }
      if (sql.includes('inner join "documents"')) {
        return Promise.resolve(fixtures.documents ?? [])
      }
      if (sql.includes('inner join "chunk_embeddings"')) {
        return Promise.resolve([{ count: fixtures.embeddedChunks ?? 0 }])
      }
      if (sql.includes('from "content_chunks"')) {
        return Promise.resolve([{ count: fixtures.totalChunks ?? 0 }])
      }
      if (sql.includes('from "tasks"')) {
        return Promise.resolve([{ count: fixtures.staleOpenTasks ?? 0 }])
      }
      if (sql.includes('from "ai_notes"')) {
        return Promise.resolve([{ latest_brief_at: fixtures.latestBriefAt ?? null }])
      }
      if (sql.includes('from "settings"')) {
        return Promise.resolve(
          fixtures.calendarSettingsJson != null
            ? [{ value_json: fixtures.calendarSettingsJson }]
            : [],
        )
      }
      return Promise.resolve([])
    },
  })
}

describe('getBrainHealth', () => {
  beforeEach(() => {
    installHealthBridge()
  })

  it('returns clean defaults for an empty brain', async () => {
    const health = await getBrainHealth(db, { now: NOW })
    expect(health).toEqual({
      sources: [],
      liveCalendarEnabled: false,
      staleSourceCount: 0,
      latestSyncAt: null,
      daysSinceLastSync: null,
      embeddings: {
        totalChunks: 0,
        embeddedChunks: 0,
        coveragePct: 100,
      },
      staleOpenTasks: 0,
      latestBriefAt: null,
    })
  })

  it('aggregates source freshness, excludes manual and >90d sources from staleSourceCount', async () => {
    installHealthBridge({
      sources: [
        { id: 's-gmail', slug: 'gmail', name: 'Gmail' },
        { id: 's-wa', slug: 'whatsapp', name: 'WhatsApp' },
        { id: 's-reflect', slug: 'reflect', name: 'Reflect' },
        { id: 's-old', slug: 'legacy_export', name: 'Legacy Export' },
        { id: 's-manual', slug: 'manual', name: 'Manual' },
      ],
      interactions: [
        { source_id: 's-gmail', count: 42, latest_at: '2026-11-29T12:00:00.000Z' },
        { source_id: 's-wa', count: 18, latest_at: '2026-11-25T12:00:00.000Z' },
        { source_id: 's-reflect', count: 2, latest_at: '2026-11-26T12:00:00.000Z' },
        { source_id: 's-old', count: 100, latest_at: '2026-06-01T12:00:00.000Z' },
        { source_id: 's-manual', count: 5, latest_at: '2026-11-20T12:00:00.000Z' },
      ],
      documents: [
        { source_id: 's-reflect', count: 10, latest_at: '2026-11-27T00:00:00.000Z' },
      ],
      totalChunks: 200,
      embeddedChunks: 150,
      staleOpenTasks: 14,
      latestBriefAt: '2026-11-30T07:30:00.000Z',
    })

    const health = await getBrainHealth(db, { now: NOW })

    expect(health.staleSourceCount).toBe(2) // whatsapp (5d) + reflect (3.5d); gmail (1d) fresh, legacy (>90d), manual excluded
    expect(health.latestSyncAt).toBe('2026-11-29T12:00:00.000Z')
    expect(health.daysSinceLastSync).toBe(1)
    expect(health.embeddings).toEqual({
      totalChunks: 200,
      embeddedChunks: 150,
      coveragePct: 75,
    })
    expect(health.staleOpenTasks).toBe(14)
    expect(health.latestBriefAt).toBe('2026-11-30T07:30:00.000Z')

    const reflect = health.sources.find((source) => source.slug === 'reflect')
    expect(reflect).toEqual({
      slug: 'reflect',
      name: 'Reflect',
      count: 12,
      latestAt: '2026-11-27T00:00:00.000Z',
      daysStale: 3.5,
      isRecurring: true,
      supersededBy: null,
    })
    expect(health.sources.map((source) => source.slug)).toEqual([
      'gmail',
      'reflect',
      'whatsapp',
      'manual',
      'legacy_export',
    ])
  })

  it('ignores non-recurring/internal sources in staleSourceCount and latestSyncAt while keeping them visible', async () => {
    installHealthBridge({
      sources: [
        { id: 's-gws', slug: 'gmail_gws', name: 'Gmail (GWS)' },
        { id: 's-manual', slug: 'manual', name: 'Manual' },
        { id: 's-agent', slug: 'agent', name: 'Agent' },
        { id: 's-file', slug: 'file', name: 'File' },
        { id: 's-ai', slug: 'ai_extraction', name: 'AI Extraction' },
        { id: 's-web', slug: 'public_web', name: 'Public Web' },
        { id: 's-dr', slug: 'daily_review', name: 'Daily Review' },
        { id: 's-dir', slug: 'daily_import_review', name: 'Daily Import Review' },
        { id: 's-gdrive', slug: 'google_drive', name: 'Google Drive' },
        { id: 's-apple-cal', slug: 'apple_calendar', name: 'Apple Calendar' },
      ],
      interactions: [
        { source_id: 's-gws', count: 50, latest_at: '2026-11-29T12:00:00.000Z' },
        { source_id: 's-manual', count: 5, latest_at: '2026-11-20T12:00:00.000Z' },
        { source_id: 's-agent', count: 8, latest_at: '2026-11-30T11:30:00.000Z' },
        { source_id: 's-file', count: 3, latest_at: '2026-11-21T12:00:00.000Z' },
        { source_id: 's-ai', count: 12, latest_at: '2026-11-22T12:00:00.000Z' },
        { source_id: 's-web', count: 4, latest_at: '2026-11-23T12:00:00.000Z' },
        { source_id: 's-dr', count: 6, latest_at: '2026-11-24T12:00:00.000Z' },
        { source_id: 's-dir', count: 7, latest_at: '2026-11-25T12:00:00.000Z' },
        { source_id: 's-gdrive', count: 9, latest_at: '2026-11-26T12:00:00.000Z' },
        { source_id: 's-apple-cal', count: 14, latest_at: '2026-11-24T18:00:00.000Z' },
      ],
    })

    const health = await getBrainHealth(db, { now: NOW })
    expect(health.staleSourceCount).toBe(0)
    // Agent is newer than gmail_gws, but non-recurring slugs are ignored for latestSyncAt.
    expect(health.latestSyncAt).toBe('2026-11-29T12:00:00.000Z')
    expect(health.daysSinceLastSync).toBe(1)
    expect(health.sources).toHaveLength(10)

    for (const slug of [
      'manual',
      'agent',
      'file',
      'ai_extraction',
      'public_web',
      'daily_review',
      'daily_import_review',
      'google_drive',
      'apple_calendar',
    ]) {
      const entry = health.sources.find((s) => s.slug === slug)
      expect(entry?.isRecurring).toBe(false)
      expect(entry?.supersededBy).toBeNull()
    }
    expect(health.sources.find((s) => s.slug === 'gmail_gws')?.isRecurring).toBe(true)
  })

  it('excludes superseded legacy sources when a newer replacement lane exists', async () => {
    installHealthBridge({
      sources: [
        { id: 's-gmail', slug: 'gmail', name: 'Gmail (Legacy)' },
        { id: 's-gmail-gws', slug: 'gmail_gws', name: 'Gmail (GWS)' },
        { id: 's-gmail-plugin', slug: 'gmail_plugin', name: 'Gmail Plugin' },
        { id: 's-gmail-picardo', slug: 'gmail_picardo', name: 'Gmail Picardo' },
        { id: 's-reflect-notes', slug: 'reflect_notes', name: 'Reflect Notes' },
        { id: 's-reflect', slug: 'reflect', name: 'Reflect' },
      ],
      interactions: [
        { source_id: 's-gmail', count: 100, latest_at: '2026-11-10T12:00:00.000Z' },
        { source_id: 's-gmail-gws', count: 40, latest_at: '2026-11-30T06:00:00.000Z' },
        { source_id: 's-gmail-plugin', count: 80, latest_at: '2026-11-12T12:00:00.000Z' },
        { source_id: 's-gmail-picardo', count: 25, latest_at: '2026-11-29T18:00:00.000Z' },
      ],
      documents: [
        { source_id: 's-reflect-notes', count: 60, latest_at: '2026-11-15T12:00:00.000Z' },
        { source_id: 's-reflect', count: 30, latest_at: '2026-11-29T12:00:00.000Z' },
      ],
    })

    const health = await getBrainHealth(db, { now: NOW })
    expect(health.staleSourceCount).toBe(0)
    expect(health.latestSyncAt).toBe('2026-11-30T06:00:00.000Z')
    expect(health.sources).toHaveLength(6)

    expect(health.sources.find((s) => s.slug === 'gmail')?.supersededBy).toBe('gmail_gws')
    expect(health.sources.find((s) => s.slug === 'gmail_plugin')?.supersededBy).toBe('gmail_picardo')
    expect(health.sources.find((s) => s.slug === 'reflect_notes')?.supersededBy).toBe('reflect')
    expect(health.sources.find((s) => s.slug === 'gmail_gws')?.supersededBy).toBeNull()
  })

  it('keeps legacy sources active when replacement lane has no newer timestamp', async () => {
    installHealthBridge({
      sources: [
        { id: 's-gmail', slug: 'gmail', name: 'Gmail (Legacy)' },
        { id: 's-gmail-gws', slug: 'gmail_gws', name: 'Gmail (GWS)' },
      ],
      interactions: [
        { source_id: 's-gmail', count: 50, latest_at: '2026-11-25T12:00:00.000Z' },
        { source_id: 's-gmail-gws', count: 10, latest_at: '2026-11-20T12:00:00.000Z' },
      ],
    })

    const health = await getBrainHealth(db, { now: NOW })
    expect(health.sources.find((s) => s.slug === 'gmail')?.supersededBy).toBeNull()
    expect(health.staleSourceCount).toBe(2)
  })

  it('flags sync staleness past the 48-hour threshold', async () => {
    installHealthBridge({
      sources: [{ id: 's-gmail', slug: 'gmail', name: 'Gmail' }],
      interactions: [{ source_id: 's-gmail', count: 10, latest_at: '2026-11-28T09:00:00.000Z' }],
    })

    const health = await getBrainHealth(db, { now: NOW })
    expect(health.daysSinceLastSync).toBe(2.1)
    expect(health.staleSourceCount).toBe(1)
  })

  it('marks legacy Google Calendar lanes superseded by apple_calendar when live Apple Calendar is enabled', async () => {
    installHealthBridge({
      sources: [
        { id: 's-gmail-gws', slug: 'gmail_gws', name: 'Gmail (gws)' },
        { id: 's-gcal', slug: 'google_calendar', name: 'Google Calendar' },
        { id: 's-gcal-picardo', slug: 'google_calendar_picardo', name: 'Google Calendar (Picardo)' },
        { id: 's-gcal-short', slug: 'gcal', name: 'GCal' },
      ],
      interactions: [
        { source_id: 's-gmail-gws', count: 100, latest_at: '2026-11-30T08:00:00.000Z' },
        { source_id: 's-gcal', count: 831, latest_at: '2026-11-25T19:00:00.000Z' },
        { source_id: 's-gcal-picardo', count: 12, latest_at: '2026-11-24T15:00:00.000Z' },
        { source_id: 's-gcal-short', count: 5, latest_at: '2026-11-24T12:00:00.000Z' },
      ],
      calendarSettingsJson: JSON.stringify({
        enabled: true,
        selectedCalendarIds: ['cal-1', 'cal-2'],
      }),
    })

    const health = await getBrainHealth(db, { now: NOW })
    expect(health.liveCalendarEnabled).toBe(true)
    expect(health.staleSourceCount).toBe(0)
    expect(health.latestSyncAt).toBe('2026-11-30T08:00:00.000Z')
    expect(health.sources.find((s) => s.slug === 'google_calendar')?.supersededBy).toBe(
      'apple_calendar',
    )
    expect(health.sources.find((s) => s.slug === 'google_calendar_picardo')?.supersededBy).toBe(
      'apple_calendar',
    )
    expect(health.sources.find((s) => s.slug === 'gcal')?.supersededBy).toBe('apple_calendar')
    expect(health.sources.find((s) => s.slug === 'gmail_gws')?.supersededBy).toBeNull()
  })

  it('keeps Google Calendar lanes active when live Apple Calendar is disabled', async () => {
    installHealthBridge({
      sources: [
        { id: 's-gcal', slug: 'google_calendar', name: 'Google Calendar' },
        { id: 's-gcal-picardo', slug: 'google_calendar_picardo', name: 'Google Calendar (Picardo)' },
      ],
      interactions: [
        { source_id: 's-gcal', count: 831, latest_at: '2026-11-25T19:00:00.000Z' },
        { source_id: 's-gcal-picardo', count: 12, latest_at: '2026-11-24T15:00:00.000Z' },
      ],
      calendarSettingsJson: JSON.stringify({
        enabled: false,
        selectedCalendarIds: null,
      }),
    })

    const health = await getBrainHealth(db, { now: NOW })
    expect(health.liveCalendarEnabled).toBe(false)
    expect(health.staleSourceCount).toBe(2)
    expect(health.sources.find((s) => s.slug === 'google_calendar')?.supersededBy).toBeNull()
    expect(health.sources.find((s) => s.slug === 'google_calendar_picardo')?.supersededBy).toBeNull()
  })
})

describe('task staleness and bulk triage helpers', () => {
  it('classifies stale undated active tasks accurately', () => {
    expect(
      isTaskStale(
        { status: 'open', dueAt: null, updatedAt: '2026-10-15T00:00:00.000Z', archivedAt: null },
        NOW,
      ),
    ).toBe(true)
    expect(
      isTaskStale(
        { status: 'waiting', dueAt: null, updatedAt: '2026-10-15T00:00:00.000Z', archivedAt: null },
        NOW,
      ),
    ).toBe(true)
    expect(
      isTaskStale(
        { status: 'open', dueAt: '2026-12-01', updatedAt: '2026-10-15T00:00:00.000Z', archivedAt: null },
        NOW,
      ),
    ).toBe(false)
    expect(
      isTaskStale(
        { status: 'open', dueAt: null, updatedAt: '2026-11-20T00:00:00.000Z', archivedAt: null },
        NOW,
      ),
    ).toBe(false)
    expect(
      isTaskStale(
        { status: 'done', dueAt: null, updatedAt: '2026-10-15T00:00:00.000Z', archivedAt: null },
        NOW,
      ),
    ).toBe(false)
  })

  it('bulkArchiveStaleTasks cancels unique task ids and appends triage reason', async () => {
    const calls = captureDbBridge()
    const affected = await bulkArchiveStaleTasks(['t1', 't2', 't1'], 'Cleared stale backlog')

    expect(affected).toBe(1)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.command).toBe('db_execute')
    const sql = String(calls[0]?.args['sql'] ?? '')
    expect(sql).toContain('update "tasks"')
    expect(calls[0]?.args['params']).toContain('cancelled')
    expect(calls[0]?.args['params']).toContain('[Cancelled: Cleared stale backlog]')
    expect(calls[0]?.args['params']).toContain('t1')
    expect(calls[0]?.args['params']).toContain('t2')
  })

  it('bulkArchiveStaleTasks is a no-op for an empty list', async () => {
    const calls = captureDbBridge()
    expect(await bulkArchiveStaleTasks([])).toBe(0)
    expect(calls).toHaveLength(0)
  })

  it('setTaskStatus updates lifecycle status through db_execute', async () => {
    const calls = captureDbBridge()
    await setTaskStatus('t1', 'waiting')
    expect(calls[0]?.command).toBe('db_execute')
    expect(calls[0]?.args['params']).toContain('waiting')
    expect(calls[0]?.args['params']).toContain(null)
  })
})
