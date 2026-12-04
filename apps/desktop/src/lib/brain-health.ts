import {
  LIVE_CALENDAR_SUPERSEDED_BY,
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
export type SourceLaneState = 'fresh' | 'stale' | 'superseded' | 'idle'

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
  if (source.supersededBy) return 'superseded'
  if (source.isRecurring === false || source.daysStale === null) return 'idle'
  return source.daysStale > STALE_SOURCE_DAYS ? 'stale' : 'fresh'
}

/** Classify a synced source for compact status indicators. */
export function classifySourceStatus(source: BrainHealthSource): SourceStatus {
  const lane = classifySourceLane(source)
  return lane === 'fresh' || lane === 'stale' ? lane : 'muted'
}

/** Sort sources with stale lanes first, then fresh, idle, and superseded, breaking ties by name. */
export function sortSourcesForDisplay(sources: readonly BrainHealthSource[]): BrainHealthSource[] {
  const rank: Record<SourceLaneState, number> = { stale: 0, fresh: 1, idle: 2, superseded: 3 }
  return [...sources].sort((a, b) => {
    const stateDiff = rank[classifySourceLane(a)] - rank[classifySourceLane(b)]
    if (stateDiff !== 0) return stateDiff
    return a.name.localeCompare(b.name)
  })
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

/** Format a `supersededBy` replacement lane identifier for user-facing copy. */
export function formatSupersededReplacement(supersededBy: string): string {
  if (supersededBy === LIVE_CALENDAR_SUPERSEDED_BY) return 'Apple Calendar (live)'
  return supersededBy
}

/** Clamp a percentage value to `[0, 100]`, mapping non-finite inputs to `0`. */
export function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, value))
}
