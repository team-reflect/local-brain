import {
  APPLE_CALENDAR_SOURCE_SLUG,
  STALE_SOURCE_DAYS,
  type BrainHealth,
  type BrainHealthSource,
} from '@local-brain/core'

export const EMBEDDING_COVERAGE_ATTENTION_THRESHOLD = 95
export const STALE_TASKS_ATTENTION_THRESHOLD = 10

/** Derived attention flags for a {@link BrainHealth} snapshot. */
export interface HealthAttentionState {
  syncStale: boolean
  embeddingsLow: boolean
  staleTasksHigh: boolean
  needsAttention: boolean
}

/** Coarse source-freshness classification used in compact status pills. */
export type SourceStatus = 'fresh' | 'stale' | 'muted'

/** Detailed source-lane state used in Settings → Sync & Automation. */
export type SourceLaneState = 'fresh' | 'stale' | 'idle'

/** Classify whether a brain health snapshot requires user attention. */
export function classifyHealthAttention(health: BrainHealth): HealthAttentionState {
  const syncStale =
    (health.daysSinceLastSync !== null && health.daysSinceLastSync > STALE_SOURCE_DAYS) ||
    health.staleSourceCount > 0
  const embeddingsLow =
    health.embeddings.totalChunks > 0 &&
    health.embeddings.coveragePct < EMBEDDING_COVERAGE_ATTENTION_THRESHOLD
  const staleTasksHigh = health.staleOpenTasks > STALE_TASKS_ATTENTION_THRESHOLD
  return {
    syncStale,
    embeddingsLow,
    staleTasksHigh,
    needsAttention: syncStale || embeddingsLow || staleTasksHigh,
  }
}

/** Classify a synced source's detailed lane state. */
export function classifySourceLane(source: BrainHealthSource): SourceLaneState {
  if (source.isRecurring === false || source.daysStale === null) return 'idle'
  return source.daysStale > STALE_SOURCE_DAYS ? 'stale' : 'fresh'
}

/** Classify a synced source for compact status indicators. */
export function classifySourceStatus(source: BrainHealthSource): SourceStatus {
  const lane = classifySourceLane(source)
  return lane === 'fresh' || lane === 'stale' ? lane : 'muted'
}

/** Sort sources with stale lanes first, then fresh and idle, breaking ties by name. */
export function sortSourcesForDisplay(sources: readonly BrainHealthSource[]): BrainHealthSource[] {
  const rank: Record<SourceLaneState, number> = { stale: 0, fresh: 1, idle: 2 }
  return [...sources].sort((a, b) => {
    const stateDiff = rank[classifySourceLane(a)] - rank[classifySourceLane(b)]
    if (stateDiff !== 0) return stateDiff
    return a.name.localeCompare(b.name)
  })
}

/** A health snapshot's sources in display order, split around the live calendar lane. */
export interface SourceLanes {
  /** Live Apple Calendar replaces its archived source with a single live lane. */
  showLiveCalendar: boolean
  /** The archived Apple Calendar source hidden behind the live lane, if any. */
  archivedCalendar: BrainHealthSource | undefined
  /** Sources that get their own lane: the stale ones followed by the rest. */
  visible: BrainHealthSource[]
  stale: BrainHealthSource[]
  nonStale: BrainHealthSource[]
}

/** Sort and split a health snapshot's sources into the lanes that status views render. */
export function partitionSourceLanes(
  health: Pick<BrainHealth, 'sources' | 'liveCalendarEnabled'>,
): SourceLanes {
  const showLiveCalendar = health.liveCalendarEnabled === true
  const isLiveCalendarSource = (source: BrainHealthSource): boolean =>
    showLiveCalendar && source.slug.trim().toLowerCase() === APPLE_CALENDAR_SOURCE_SLUG
  const isStale = (source: BrainHealthSource): boolean => classifySourceLane(source) === 'stale'

  const sorted = sortSourcesForDisplay(health.sources)
  const visible = sorted.filter((source) => !isLiveCalendarSource(source))
  return {
    showLiveCalendar,
    archivedCalendar: sorted.find(isLiveCalendarSource),
    visible,
    stale: visible.filter(isStale),
    nonStale: visible.filter((source) => !isStale(source)),
  }
}

/** Format the most recent recurring-sync watermark for compact display. */
export function formatSyncFreshness(health: Pick<BrainHealth, 'daysSinceLastSync'>): string {
  if (health.daysSinceLastSync === null) return 'No syncs yet'
  if (health.daysSinceLastSync < 1) return 'Synced today'
  const days = Math.floor(health.daysSinceLastSync)
  return `Synced ${days}d ago`
}

/** Format semantic index coverage for compact display. */
export function formatIndexCoverage(health: BrainHealth): string {
  return health.embeddings.totalChunks > 0
    ? `${health.embeddings.coveragePct}% indexed`
    : 'Index ready'
}

/** Clamp a percentage value to `[0, 100]`, mapping non-finite inputs to `0`. */
export function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, value))
}
