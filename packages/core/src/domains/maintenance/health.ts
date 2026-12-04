import { sql, type Kysely } from 'kysely'
import type { Database } from '@local-brain/db'
import { db } from '../../db/client'
import { EMBEDDING_MODEL_ID } from '../../embeddings/model'
import { DAILY_BRIEF_NOTE_KIND } from '../../reports/daily-brief-note'
import { CALENDAR_SETTINGS_KEY, calendarSettingsSchema } from '../settings/calendar'
import { OPEN_TASK_STATUSES, STALE_TASK_DAYS } from '../tasks/lifecycle'

const MS_PER_DAY = 86_400_000

/** A recently-active source older than this many days is counted as stale. */
export const STALE_SOURCE_DAYS = 2

/** Only sources with activity within this window count toward `staleSourceCount`. */
export const ACTIVE_SOURCE_WINDOW_DAYS = 90

/** Source slugs excluded from automated sync freshness metrics (kept for backwards compatibility). */
export const MANUAL_SOURCE_SLUGS: ReadonlySet<string> = new Set(['manual'])

/** Non-recurring or internal source slugs excluded from sync freshness and staleness metrics. */
export const NON_RECURRING_SOURCE_SLUGS: ReadonlySet<string> = new Set([
  'manual',
  'agent',
  'file',
  'ai_extraction',
  'public_web',
  'daily_review',
  'daily_import_review',
  'google_drive',
  'apple_calendar',
])

/**
 * Legacy source slugs mapped to the active replacement lane that supersedes them.
 * Retained for backwards compatibility with pre-migration local brains whose
 * historical `sources` rows still carry legacy slugs.
 */
export const SUPERSEDED_SOURCE_SLUGS: Readonly<Record<string, string>> = {
  gmail: 'gmail_gws',
  gmail_plugin: 'gmail_picardo',
  reflect_notes: 'reflect',
}

/**
 * Replacement lane identifier used when live macOS Apple Calendar
 * (`settings['calendar.v1'].enabled === true`) supersedes legacy batch-imported
 * calendar sources.
 */
export const LIVE_CALENDAR_SUPERSEDED_BY = 'apple_calendar'

/** Return `true` for legacy batch-imported Google Calendar source slugs. */
export function isLegacyCalendarSourceSlug(slug: string): boolean {
  const normalized = normalizeSourceSlug(slug)
  return (
    normalized === 'google_calendar' ||
    normalized.startsWith('google_calendar_') ||
    normalized === 'gcal' ||
    normalized.startsWith('gcal_')
  )
}

/** Per-source import volume and freshness summary. */
export interface BrainHealthSource {
  slug: string
  name: string
  count: number
  latestAt: string | null
  daysStale: number | null
  /** Active replacement lane slug when this legacy source is superseded by a newer lane. */
  supersededBy?: string | null
  /** Whether this source represents a recurring sync lane counted toward freshness. */
  isRecurring?: boolean
}

/** Semantic-index chunk coverage summary. */
export interface BrainHealthEmbeddings {
  totalChunks: number
  embeddedChunks: number
  coveragePct: number
}

/** High-level freshness and hygiene snapshot for the active brain. */
export interface BrainHealth {
  sources: BrainHealthSource[]
  /** Whether live macOS Apple Calendar (`settings['calendar.v1'].enabled`) is enabled. */
  liveCalendarEnabled?: boolean
  /** Active recurring, non-superseded sources (seen within 90d) that are >2 days stale. */
  staleSourceCount: number
  /** Most recent import timestamp across active recurring, non-superseded sources. */
  latestSyncAt: string | null
  /** Days since `latestSyncAt`, or `null` when no active recurring imports exist. */
  daysSinceLastSync: number | null
  embeddings: BrainHealthEmbeddings
  /** Open undated tasks not updated in more than 30 days. */
  staleOpenTasks: number
  /** Most recent `daily_brief` AI note timestamp, or `null` if none exists. */
  latestBriefAt: string | null
}

/** Optional evaluation overrides (used by tests for deterministic timestamps). */
export interface BrainHealthOptions {
  now?: Date
}

interface SourceRow {
  id: string
  slug: string
  name: string
}

interface SourceStatRow {
  sourceId: string
  count: number
  latestAt: string | null
}

interface SourceAggregate {
  sourceId: string
  count: number
  latestAt: string | null
}

interface SourceFreshnessSummary {
  staleSourceCount: number
  latestSyncAt: string | null
}

function maxIso(a: string | null, b: string | null): string | null {
  if (!a) return b
  if (!b) return a
  const ta = Date.parse(a)
  const tb = Date.parse(b)
  if (Number.isNaN(ta)) return b
  if (Number.isNaN(tb)) return a
  return ta >= tb ? a : b
}

function computeDaysStale(iso: string | null, nowMs: number): number | null {
  if (!iso) return null
  const ts = Date.parse(iso)
  if (Number.isNaN(ts)) return null
  const ageDays = Math.max(0, (nowMs - ts) / MS_PER_DAY)
  return Math.round(ageDays * 10) / 10
}

function normalizeSourceSlug(slug: string): string {
  return slug.trim().toLowerCase()
}

function isRecurringSource(slug: string): boolean {
  return !NON_RECURRING_SOURCE_SLUGS.has(normalizeSourceSlug(slug))
}

function isNewerTimestamp(candidate: string | null, baseline: string | null): boolean {
  if (!candidate) return false
  const candidateMs = Date.parse(candidate)
  if (Number.isNaN(candidateMs)) return false
  if (!baseline) return true
  const baselineMs = Date.parse(baseline)
  if (Number.isNaN(baselineMs)) return true
  return candidateMs > baselineMs
}

function aggregateSourceStats(
  interactionStats: readonly SourceStatRow[],
  documentStats: readonly SourceStatRow[],
): Map<string, SourceAggregate> {
  const statsBySource = new Map<string, SourceAggregate>()
  for (const row of [...interactionStats, ...documentStats]) {
    const existing = statsBySource.get(row.sourceId)
    const rowCount = Number(row.count ?? 0)
    if (!existing) {
      statsBySource.set(row.sourceId, {
        sourceId: row.sourceId,
        count: rowCount,
        latestAt: row.latestAt ?? null,
      })
    } else {
      existing.count += rowCount
      existing.latestAt = maxIso(existing.latestAt, row.latestAt ?? null)
    }
  }
  return statsBySource
}

function compareHealthSources(a: BrainHealthSource, b: BrainHealthSource): number {
  if (a.latestAt && b.latestAt && a.latestAt !== b.latestAt) {
    const diff = Date.parse(b.latestAt) - Date.parse(a.latestAt)
    if (!Number.isNaN(diff) && diff !== 0) return diff
  }
  if (a.latestAt && !b.latestAt) return -1
  if (!a.latestAt && b.latestAt) return 1
  return a.slug.localeCompare(b.slug)
}

function parseLiveCalendarEnabled(rawValueJson: string | undefined): boolean {
  if (!rawValueJson) return false
  try {
    const parsed: unknown = JSON.parse(rawValueJson)
    return calendarSettingsSchema.parse(parsed).enabled
  } catch {
    return false
  }
}

function buildHealthSources(
  sourcesList: readonly SourceRow[],
  statsBySource: ReadonlyMap<string, SourceAggregate>,
  nowMs: number,
  liveCalendarEnabled: boolean,
): BrainHealthSource[] {
  const baseSources = sourcesList.map((source) => {
    const aggregate = statsBySource.get(source.id)
    const latestAt = aggregate?.latestAt ?? null
    return {
      slug: source.slug,
      name: source.name,
      count: aggregate?.count ?? 0,
      latestAt,
      daysStale: computeDaysStale(latestAt, nowMs),
    }
  })

  const latestAtBySlug = new Map<string, string | null>()
  for (const source of baseSources) {
    const normalized = normalizeSourceSlug(source.slug)
    const existing = latestAtBySlug.get(normalized) ?? null
    latestAtBySlug.set(normalized, maxIso(existing, source.latestAt))
  }

  return baseSources
    .map((source): BrainHealthSource => {
      const normalized = normalizeSourceSlug(source.slug)
      const replacementSlug = SUPERSEDED_SOURCE_SLUGS[normalized]
      const supersededBy =
        liveCalendarEnabled && isLegacyCalendarSourceSlug(normalized)
          ? LIVE_CALENDAR_SUPERSEDED_BY
          : replacementSlug &&
              latestAtBySlug.has(replacementSlug) &&
              isNewerTimestamp(latestAtBySlug.get(replacementSlug) ?? null, source.latestAt)
            ? replacementSlug
            : null
      return {
        ...source,
        isRecurring: isRecurringSource(source.slug),
        supersededBy,
      }
    })
    .sort(compareHealthSources)
}

function summarizeSourceFreshness(sources: readonly BrainHealthSource[]): SourceFreshnessSummary {
  let staleSourceCount = 0
  let latestSyncAt: string | null = null
  for (const source of sources) {
    if (!source.isRecurring || source.supersededBy) continue
    latestSyncAt = maxIso(latestSyncAt, source.latestAt)
    if (
      source.daysStale !== null &&
      source.daysStale > STALE_SOURCE_DAYS &&
      source.daysStale <= ACTIVE_SOURCE_WINDOW_DAYS
    ) {
      staleSourceCount += 1
    }
  }
  return { staleSourceCount, latestSyncAt }
}

function computeEmbeddingCoverage(
  rawTotalChunks: number,
  rawEmbeddedChunks: number,
): BrainHealthEmbeddings {
  const totalChunks = Math.max(0, Number(rawTotalChunks))
  const embeddedChunks = Math.min(totalChunks, Math.max(0, Number(rawEmbeddedChunks)))
  const coveragePct = totalChunks === 0 ? 100 : Math.round((embeddedChunks / totalChunks) * 100)
  return { totalChunks, embeddedChunks, coveragePct }
}

/**
 * Compute freshness, source watermarks, embedding coverage, stale-task drift,
 * and daily-brief recency for the brain backed by `database`.
 */
export async function getBrainHealth(
  database: Kysely<Database> = db,
  options: BrainHealthOptions = {},
): Promise<BrainHealth> {
  const now = options.now ?? new Date()
  const nowMs = now.getTime()
  const nowIso = now.toISOString()
  const staleTaskCutoffIso = new Date(nowMs - STALE_TASK_DAYS * MS_PER_DAY).toISOString()

  const [
    sourcesList,
    interactionStats,
    documentStats,
    totalChunksRow,
    embeddedChunksRow,
    staleTasksRow,
    latestBriefRow,
    calendarSettingRow,
  ] = await Promise.all([
    database.selectFrom('sources').select(['id', 'slug', 'name']).orderBy('slug', 'asc').execute(),
    database
      .selectFrom('externalIdentities as ei')
      .innerJoin('interactions as i', 'i.id', 'ei.entityId')
      .where('ei.entityType', '=', 'interaction')
      .where('i.archivedAt', 'is', null)
      .groupBy('ei.sourceId')
      .select([
        'ei.sourceId as sourceId',
        sql<number>`count(*)`.as('count'),
        sql<string | null>`max(case when i.occurred_at is not null and i.occurred_at <= ${nowIso} then i.occurred_at else coalesce(i.updated_at, i.created_at) end)`.as('latestAt'),
      ])
      .execute(),
    database
      .selectFrom('externalIdentities as ei')
      .innerJoin('documents as d', 'd.id', 'ei.entityId')
      .where('ei.entityType', '=', 'document')
      .where('d.archivedAt', 'is', null)
      .groupBy('ei.sourceId')
      .select([
        'ei.sourceId as sourceId',
        sql<number>`count(*)`.as('count'),
        sql<string | null>`max(case when coalesce(d.occurred_at, d.authored_at) is not null and coalesce(d.occurred_at, d.authored_at) <= ${nowIso} then coalesce(d.occurred_at, d.authored_at) else coalesce(d.updated_at, d.created_at) end)`.as('latestAt'),
      ])
      .execute(),
    database
      .selectFrom('contentChunks')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .executeTakeFirst(),
    database
      .selectFrom('contentChunks as cc')
      .innerJoin('chunkEmbeddings as ce', (join) =>
        join.onRef('ce.chunkId', '=', 'cc.id').on('ce.modelId', '=', EMBEDDING_MODEL_ID),
      )
      .where(sql<boolean>`ce.content_hash is cc.content_hash`)
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .executeTakeFirst(),
    database
      .selectFrom('tasks')
      .where('archivedAt', 'is', null)
      .where('status', 'in', [...OPEN_TASK_STATUSES])
      .where('dueAt', 'is', null)
      .where('updatedAt', '<', staleTaskCutoffIso)
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .executeTakeFirst(),
    database
      .selectFrom('aiNotes')
      .where('kind', '=', DAILY_BRIEF_NOTE_KIND)
      .select(sql<string | null>`max(coalesce(generated_at, updated_at, created_at))`.as('latestBriefAt'))
      .executeTakeFirst(),
    database
      .selectFrom('settings')
      .select('valueJson')
      .where('key', '=', CALENDAR_SETTINGS_KEY)
      .executeTakeFirst(),
  ])

  const liveCalendarEnabled = parseLiveCalendarEnabled(calendarSettingRow?.valueJson)
  const statsBySource = aggregateSourceStats(interactionStats, documentStats)
  const sources = buildHealthSources(sourcesList, statsBySource, nowMs, liveCalendarEnabled)
  const { staleSourceCount, latestSyncAt } = summarizeSourceFreshness(sources)
  const embeddings = computeEmbeddingCoverage(
    totalChunksRow?.count ?? 0,
    embeddedChunksRow?.count ?? 0,
  )

  return {
    sources,
    liveCalendarEnabled,
    staleSourceCount,
    latestSyncAt,
    daysSinceLastSync: computeDaysStale(latestSyncAt, nowMs),
    embeddings,
    staleOpenTasks: Number(staleTasksRow?.count ?? 0),
    latestBriefAt: latestBriefRow?.latestBriefAt ?? null,
  }
}
