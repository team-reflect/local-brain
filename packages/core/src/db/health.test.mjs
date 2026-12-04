import { beforeEach, describe, expect, it } from 'vitest'
import {
  EMBEDDING_MODEL_ID,
  bulkArchiveStaleTasks,
  db,
  getBrainHealth,
  getTask,
  latestDailyBriefNote,
  setTaskStatus,
} from '../index'
import { freshDatabase, installSqliteBridge } from './sqlite-harness.mjs'

describe('brain health and task triage (real SQLite)', () => {
  let sqlite

  beforeEach(() => {
    sqlite = freshDatabase()
    installSqliteBridge(sqlite)
  })

  it('computes source freshness, embedding coverage, stale tasks, and latest brief from SQLite', async () => {
    const now = new Date('2026-11-30T12:00:00.000Z')

    sqlite
      .prepare(
        "INSERT INTO sources (id, slug, name) VALUES ('src-gmail', 'gmail_gws', 'Gmail'), ('src-reflect', 'reflect_sync', 'Reflect')",
      )
      .run()
    sqlite
      .prepare(
        "INSERT INTO interactions (id, kind, title, occurred_at, created_at, updated_at) VALUES ('int-1', 'email', 'Fresh thread', '2026-11-29T12:00:00.000Z', '2026-11-29T12:00:00.000Z', '2026-11-29T12:00:00.000Z'), ('int-2', 'email', 'Archived thread', '2026-11-30T10:00:00.000Z', '2026-11-30T10:00:00.000Z', '2026-11-30T10:00:00.000Z')",
      )
      .run()
    sqlite
      .prepare("UPDATE interactions SET archived_at = '2026-11-30T11:00:00.000Z' WHERE id = 'int-2'")
      .run()
    sqlite
      .prepare(
        "INSERT INTO documents (id, kind, title, occurred_at, created_at, updated_at) VALUES ('doc-1', 'note', 'Stale note', '2026-11-25T12:00:00.000Z', '2026-11-25T12:00:00.000Z', '2026-11-25T12:00:00.000Z')",
      )
      .run()
    sqlite
      .prepare(
        "INSERT INTO external_identities (id, entity_type, entity_id, source_id, external_id) VALUES ('ei-1', 'interaction', 'int-1', 'src-gmail', 'msg-1'), ('ei-2', 'interaction', 'int-2', 'src-gmail', 'msg-2'), ('ei-3', 'document', 'doc-1', 'src-reflect', 'note-1')",
      )
      .run()
    sqlite
      .prepare(
        "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash) VALUES ('c1', 'interaction', 'int-1', 0, 'Fresh thread', 'h1'), ('c2', 'document', 'doc-1', 0, 'Stale note', 'h2')",
      )
      .run()
    sqlite
      .prepare(
        'INSERT INTO chunk_embeddings (id, chunk_id, content_hash, model_id) VALUES (1, ?, ?, ?)',
      )
      .run('c1', 'h1', EMBEDDING_MODEL_ID)
    sqlite
      .prepare(
        `INSERT INTO tasks (id, title, status, due_at, created_at, updated_at) VALUES
          ('t-stale-open', 'Old undated task', 'open', NULL, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z'),
          ('t-stale-waiting', 'Old waiting task', 'waiting', NULL, '2026-09-10T00:00:00.000Z', '2026-09-10T00:00:00.000Z'),
          ('t-dated', 'Old dated task', 'open', '2026-12-05', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z'),
          ('t-fresh', 'Fresh task', 'open', NULL, '2026-11-28T00:00:00.000Z', '2026-11-28T00:00:00.000Z'),
          ('t-done', 'Done old task', 'done', NULL, '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')`,
      )
      .run()
    sqlite
      .prepare(
        "INSERT INTO ai_notes (id, kind, subject_type, subject_id, title, content, generated_at) VALUES ('brief-1', 'daily_brief', 'daily_brief', '2026-11-30', 'Daily brief - 2026-11-30', '## Today\n- Ship it', '2026-11-30T08:00:00.000Z')",
      )
      .run()

    const health = await getBrainHealth(db, { now })
    expect(health.staleSourceCount).toBe(1) // reflect is 5d stale; gmail is 1d fresh (archived int-2 excluded)
    expect(health.latestSyncAt).toBe('2026-11-29T12:00:00.000Z')
    expect(health.daysSinceLastSync).toBe(1)
    expect(health.embeddings).toEqual({
      totalChunks: 2,
      embeddedChunks: 1,
      coveragePct: 50,
    })
    expect(health.staleOpenTasks).toBe(2)
    expect(health.latestBriefAt).toBe('2026-11-30T08:00:00.000Z')
  })

  it('excludes non-recurring and superseded legacy sources from staleSourceCount in SQLite', async () => {
    const now = new Date('2026-11-30T12:00:00.000Z')

    // Note: `gmail`, `reflect_notes`, and `agent` are pre-seeded by 0004_seed.sql.
    sqlite
      .prepare(
        `INSERT INTO sources (id, slug, name) VALUES
          ('src-gmail-gws', 'gmail_gws', 'Gmail GWS'),
          ('src-gmail-plugin', 'gmail_plugin', 'Gmail Plugin'),
          ('src-gmail-picardo', 'gmail_picardo', 'Gmail Picardo'),
          ('src-reflect', 'reflect', 'Reflect'),
          ('src-gdrive', 'google_drive', 'Google Drive'),
          ('src-dir', 'daily_import_review', 'Daily Import Review')`,
      )
      .run()
    sqlite
      .prepare(
        `INSERT INTO interactions (id, kind, title, occurred_at, created_at, updated_at) VALUES
          ('i-old-gmail', 'email', 'Legacy gmail', '2026-11-10T12:00:00.000Z', '2026-11-10T12:00:00.000Z', '2026-11-10T12:00:00.000Z'),
          ('i-new-gmail', 'email', 'Fresh gws', '2026-11-30T08:00:00.000Z', '2026-11-30T08:00:00.000Z', '2026-11-30T08:00:00.000Z'),
          ('i-old-plugin', 'email', 'Legacy plugin', '2026-11-12T12:00:00.000Z', '2026-11-12T12:00:00.000Z', '2026-11-12T12:00:00.000Z'),
          ('i-new-picardo', 'email', 'Fresh picardo', '2026-11-29T18:00:00.000Z', '2026-11-29T18:00:00.000Z', '2026-11-29T18:00:00.000Z'),
          ('i-agent', 'note', 'Agent touch', '2026-11-30T11:30:00.000Z', '2026-11-30T11:30:00.000Z', '2026-11-30T11:30:00.000Z')`,
      )
      .run()
    sqlite
      .prepare(
        `INSERT INTO documents (id, kind, title, occurred_at, created_at, updated_at) VALUES
          ('d-old-reflect', 'note', 'Legacy reflect', '2026-11-14T12:00:00.000Z', '2026-11-14T12:00:00.000Z', '2026-11-14T12:00:00.000Z'),
          ('d-new-reflect', 'note', 'Fresh reflect', '2026-11-29T20:00:00.000Z', '2026-11-29T20:00:00.000Z', '2026-11-29T20:00:00.000Z'),
          ('d-gdrive', 'file', 'One-off drive doc', '2026-11-18T12:00:00.000Z', '2026-11-18T12:00:00.000Z', '2026-11-18T12:00:00.000Z'),
          ('d-dir', 'note', 'Review snapshot', '2026-11-19T12:00:00.000Z', '2026-11-19T12:00:00.000Z', '2026-11-19T12:00:00.000Z')`,
      )
      .run()
    sqlite
      .prepare(
        `INSERT INTO external_identities (id, entity_type, entity_id, source_id, external_id) VALUES
          ('ei-1', 'interaction', 'i-old-gmail', 'source_gmail', 'm1'),
          ('ei-2', 'interaction', 'i-new-gmail', 'src-gmail-gws', 'm2'),
          ('ei-3', 'interaction', 'i-old-plugin', 'src-gmail-plugin', 'm3'),
          ('ei-4', 'interaction', 'i-new-picardo', 'src-gmail-picardo', 'm4'),
          ('ei-5', 'interaction', 'i-agent', 'source_agent', 'm5'),
          ('ei-6', 'document', 'd-old-reflect', 'source_reflect_notes', 'n1'),
          ('ei-7', 'document', 'd-new-reflect', 'src-reflect', 'n2'),
          ('ei-8', 'document', 'd-gdrive', 'src-gdrive', 'g1'),
          ('ei-9', 'document', 'd-dir', 'src-dir', 'r1')`,
      )
      .run()

    const health = await getBrainHealth(db, { now })
    expect(health.staleSourceCount).toBe(0)
    expect(health.latestSyncAt).toBe('2026-11-30T08:00:00.000Z')
    expect(health.sources.find((s) => s.slug === 'gmail')?.supersededBy).toBe('gmail_gws')
    expect(health.sources.find((s) => s.slug === 'gmail_plugin')?.supersededBy).toBe('gmail_picardo')
    expect(health.sources.find((s) => s.slug === 'reflect_notes')?.supersededBy).toBe('reflect')
    expect(health.sources.find((s) => s.slug === 'agent')?.isRecurring).toBe(false)
    expect(health.sources.find((s) => s.slug === 'google_drive')?.isRecurring).toBe(false)
    expect(health.sources.find((s) => s.slug === 'daily_import_review')?.isRecurring).toBe(false)
  })

  it('supersedes legacy Google Calendar lanes in SQLite when settings[calendar.v1].enabled is true', async () => {
    const now = new Date('2026-11-30T12:00:00.000Z')

    // Note: `google_calendar` (`source_google_calendar`) is pre-seeded by 0004_seed.sql.
    sqlite
      .prepare(
        `INSERT INTO sources (id, slug, name) VALUES
          ('src-gmail-gws', 'gmail_gws', 'Gmail (gws)'),
          ('src-gcal-picardo', 'google_calendar_picardo', 'Google Calendar (Picardo)'),
          ('src-apple-cal', 'apple_calendar', 'Apple Calendar')`,
      )
      .run()
    sqlite
      .prepare(
        `INSERT INTO interactions (id, kind, title, occurred_at, created_at, updated_at) VALUES
          ('i-gmail', 'email', 'Fresh email', '2026-11-30T08:00:00.000Z', '2026-11-30T08:00:00.000Z', '2026-11-30T08:00:00.000Z'),
          ('i-gcal', 'event', 'Legacy personal event', '2026-11-24T19:00:00.000Z', '2026-11-24T19:00:00.000Z', '2026-11-24T19:00:00.000Z'),
          ('i-gcal-pic', 'meeting', 'Legacy picardo meeting', '2026-11-23T15:00:00.000Z', '2026-11-23T15:00:00.000Z', '2026-11-23T15:00:00.000Z'),
          ('i-apple-cal', 'meeting', 'Archived Apple Calendar meeting', '2026-11-24T14:00:00.000Z', '2026-11-24T14:00:00.000Z', '2026-11-24T14:00:00.000Z')`,
      )
      .run()
    sqlite
      .prepare(
        `INSERT INTO external_identities (id, entity_type, entity_id, source_id, external_id) VALUES
          ('ei-1', 'interaction', 'i-gmail', 'src-gmail-gws', 'm1'),
          ('ei-2', 'interaction', 'i-gcal', 'source_google_calendar', 'e1'),
          ('ei-3', 'interaction', 'i-gcal-pic', 'src-gcal-picardo', 'e2'),
          ('ei-4', 'interaction', 'i-apple-cal', 'src-apple-cal', 'e3')`,
      )
      .run()

    const beforeEnable = await getBrainHealth(db, { now })
    expect(beforeEnable.liveCalendarEnabled).toBe(false)
    expect(beforeEnable.staleSourceCount).toBe(2)
    expect(beforeEnable.sources.find((s) => s.slug === 'apple_calendar')?.isRecurring).toBe(false)
    expect(beforeEnable.sources.find((s) => s.slug === 'apple_calendar')?.supersededBy).toBeNull()

    sqlite
      .prepare(
        `INSERT INTO settings (key, value_json) VALUES ('calendar.v1', '{"enabled":true,"selectedCalendarIds":["cal-1"]}')`,
      )
      .run()

    const afterEnable = await getBrainHealth(db, { now })
    expect(afterEnable.liveCalendarEnabled).toBe(true)
    expect(afterEnable.staleSourceCount).toBe(0)
    expect(afterEnable.sources.find((s) => s.slug === 'google_calendar')?.supersededBy).toBe(
      'apple_calendar',
    )
    expect(afterEnable.sources.find((s) => s.slug === 'google_calendar_picardo')?.supersededBy).toBe(
      'apple_calendar',
    )
    expect(afterEnable.sources.find((s) => s.slug === 'apple_calendar')?.isRecurring).toBe(false)
    expect(afterEnable.sources.find((s) => s.slug === 'apple_calendar')?.supersededBy).toBeNull()
  })

  it('cancels stale tasks in bulk with provenance note and updates status inline', async () => {
    sqlite
      .prepare(
        `INSERT INTO tasks (id, title, description, status, created_at, updated_at) VALUES
          ('t-1', 'Old task 1', NULL, 'open', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z'),
          ('t-2', 'Old task 2', 'Original note', 'waiting', '2026-09-02T00:00:00.000Z', '2026-09-02T00:00:00.000Z'),
          ('t-3', 'Keep task', NULL, 'open', '2026-11-28T00:00:00.000Z', '2026-11-28T00:00:00.000Z')`,
      )
      .run()

    const affected = await bulkArchiveStaleTasks(['t-1', 't-2'], 'Cleared stale backlog (>30d)')
    expect(affected).toBe(2)

    const t1 = await getTask('t-1')
    const t2 = await getTask('t-2')
    const t3 = await getTask('t-3')
    expect(t1?.status).toBe('cancelled')
    expect(t1?.description).toBe('[Cancelled: Cleared stale backlog (>30d)]')
    expect(t2?.status).toBe('cancelled')
    expect(t2?.description).toBe('Original note\n\n[Cancelled: Cleared stale backlog (>30d)]')
    expect(t3?.status).toBe('open')

    await setTaskStatus('t-3', 'waiting')
    expect((await getTask('t-3'))?.status).toBe('waiting')
  })

  it('loads CLI-written daily briefs keyed either by subject or by date title', async () => {
    sqlite
      .prepare(
        "INSERT INTO ai_notes (id, kind, subject_type, subject_id, title, content, generated_at) VALUES ('cli-brief', 'daily_brief', 'brain', 'default', 'Daily brief - 2026-11-30', '**CLI Brief:** Ready.', '2026-11-30T07:15:00.000Z')",
      )
      .run()

    const note = await latestDailyBriefNote('2026-11-30')
    expect(note?.id).toBe('cli-brief')
    expect(note?.content).toBe('**CLI Brief:** Ready.')
  })
})
