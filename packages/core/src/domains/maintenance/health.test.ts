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
    })
    expect(health.sources.map((source) => source.slug)).toEqual([
      'gmail',
      'reflect',
      'whatsapp',
      'manual',
      'legacy_export',
    ])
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
