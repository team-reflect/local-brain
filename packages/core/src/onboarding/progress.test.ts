import { describe, expect, it } from 'vitest'
import { setBridge } from '../ipc/bridge'
import { importProgress, syncRunReport, syncRunState, type SyncRunReport } from './progress'

interface Database {
  exec(sql: string): void
  close(): void
}

describe('first import progress', () => {
  it('rejects a switch before the initial database read', async () => {
    mockReport(null)
    await expect(
      importProgress('/other/brain.sqlite', ['gmail'], '2026-01-02T01:00:00Z', null),
    ).rejects.toThrow('active brain changed')
  })

  it('counts new parent identities by selected source and folder, independent of meeting date', async () => {
    const harnessPath: string = '../db/sqlite-harness.mjs'
    const { freshDatabase, installSqliteBridge } = (await import(
      /* @vite-ignore */ harnessPath
    )) as {
      freshDatabase(): Database
      installSqliteBridge(database: Database): void
    }
    const db = freshDatabase()
    try {
      installSqliteBridge(db)
      db.exec(`
        INSERT INTO interactions (id, occurred_at, archived_at) VALUES
          ('meeting', '2024-01-01', NULL), ('old', '2026-01-03', NULL),
          ('deleted', '2026-01-03', '2026-01-04');
        INSERT INTO documents (id, original_path) VALUES
          ('file', '/notes/sub/a.txt'), ('other', '/notes-old/b.txt');
        INSERT INTO external_identities (id, source_id, entity_type, entity_id, external_id, created_at) VALUES
          ('one', 'source_granola', 'interaction', 'meeting', '1', '2026-01-03T01:00:00Z'),
          ('alias', 'source_granola', 'interaction', 'meeting', '2', '2026-01-03T01:00:00Z'),
          ('two', 'source_gmail', 'interaction', 'old', '3', '2026-01-01T10:00:00Z'),
          ('three', 'source_gmail', 'interaction', 'deleted', '4', '2026-01-03T00:00:00Z'),
          ('four', 'source_file', 'document', 'file', '5', '2026-01-03T00:00:00Z'),
          ('five', 'source_file', 'document', 'other', '6', '2026-01-03T00:00:00Z');
      `)
      const since = '2026-01-02T01:00:00Z'
      expect(await importProgress('/test/brain.sqlite', ['gmail', 'files', 'granola'], since, '/notes/')).toEqual([
        { source: 'gmail', count: 0, example: null },
        { source: 'files', count: 1, example: { kind: 'document', id: 'file' } },
        { source: 'granola', count: 1, example: { kind: 'interaction', id: 'meeting' } },
      ])
      expect(await importProgress('/test/brain.sqlite', ['files'], since, null)).toEqual([
        { source: 'files', count: 0, example: null },
      ])
    } finally {
      db.close()
    }
  })
})

const report: SyncRunReport = {
  version: 1,
  brainRoot: '/test',
  finishedAt: '2026-01-01T09:00:00Z',
  nextRunAt: '2026-01-02T09:00:00Z',
  status: 'complete',
  taskAudit: true,
  briefReadBack: true,
  sources: [{ name: 'Meetings', status: 'ok', detail: 'Complete' }],
}

function mockReport(value: string | null): void {
  setBridge({
    invoke: async (command) =>
      command === 'active_database_identity'
        ? { databasePath: '/test/brain.sqlite', generation: 1 }
        : value,
  })
}

describe('agent run reports', () => {
  it('accepts a missing report, rejects malformed content, conflicting roots and invalid dates', async () => {
    mockReport(null)
    expect(await syncRunReport('/test')).toBeNull()
    mockReport('{}')
    await expect(syncRunReport('/test')).rejects.toThrow()
    mockReport(JSON.stringify(report))
    await expect(syncRunReport('/wrong')).rejects.toThrow('folder')
    expect(await syncRunReport('/test')).toEqual(report)
    mockReport(JSON.stringify({ ...report, nextRunAt: report.finishedAt }))
    await expect(syncRunReport('/test')).rejects.toThrow('times')
  })

  it('checks underlying results even when the top-level status says complete', () => {
    const now = Date.parse(report.finishedAt)
    expect(syncRunState(report, now)).toBe('complete')
    expect(
      syncRunState(
        {
          ...report,
          sources: [{ name: 'Messages', status: 'blocked', detail: 'Review permissions' }],
        },
        now,
      ),
    ).toBe('partial')
    expect(syncRunState({ ...report, taskAudit: false }, now)).toBe('partial')
    expect(syncRunState({ ...report, briefReadBack: false }, now)).toBe('partial')
    expect(syncRunState({ ...report, status: 'failed' }, now)).toBe('failed')
  })

  it('allows one hour after the reported next run and never guesses the schedule', () => {
    const grace = Date.parse('2026-01-02T10:00:00Z')
    expect(syncRunState(report, grace)).toBe('complete')
    expect(syncRunState(report, grace + 1)).toBe('overdue')
    expect(syncRunState({ ...report, nextRunAt: null }, grace + 1)).toBe('complete')
  })
})
