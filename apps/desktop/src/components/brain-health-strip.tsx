import type { ReactNode } from 'react'
import { AlertCircle, CheckCircle2 } from 'lucide-react'
import { STALE_SOURCE_DAYS, type BrainHealth } from '@local-brain/core'
import { cn } from '../lib/utils'

export const EMBEDDING_COVERAGE_ATTENTION_THRESHOLD = 95
export const STALE_TASKS_ATTENTION_THRESHOLD = 10

const LINK_CLASS =
  'cursor-pointer font-mono text-[11px] tabular-nums underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:rounded-sm'

/** Props for {@link BrainHealthStrip}. */
export interface BrainHealthStripProps {
  /** Freshness, index coverage, and stale-task snapshot for the active brain. */
  health: BrainHealth
  /** Navigate to the Tasks surface filtered to stale (>30d) tasks. */
  onOpenStaleTasks: () => void
  /** Navigate to Settings → Semantic Search to inspect or rebuild embeddings. */
  onOpenSemanticSearch: () => void
}

/** Derived attention flags for a {@link BrainHealth} snapshot. */
export interface HealthAttentionState {
  syncStale: boolean
  embeddingsLow: boolean
  staleTasksHigh: boolean
  needsAttention: boolean
}

/**
 * Compact freshness and hygiene indicator.
 * Displays a quiet single-line summary when healthy, or a restrained amber
 * status bar highlighting stale sources, low embedding coverage, or stale task
 * drift. Prefer {@link SyncHealthPill} in the sidebar footer for persistent
 * workspace chrome.
 */
export function BrainHealthStrip({
  health,
  onOpenStaleTasks,
  onOpenSemanticSearch,
}: BrainHealthStripProps): ReactNode {
  const { syncStale, embeddingsLow, staleTasksHigh, needsAttention } =
    classifyHealthAttention(health)
  const syncLabel = formatSyncFreshness(health)
  const indexLabel = formatIndexCoverage(health)
  const indexTitle = `${health.embeddings.embeddedChunks} / ${health.embeddings.totalChunks} chunks embedded`
  const staleTasksLabel = formatStaleTasksLabel(health.staleOpenTasks)

  if (!needsAttention) {
    return (
      <div
        aria-label="Brain health"
        data-health-state="healthy"
        className="-mt-3 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground"
      >
        <CheckCircle2
          aria-hidden
          className="size-3.5 shrink-0 text-emerald-600/80 dark:text-emerald-400/80"
        />
        <span className="font-mono text-[11px] tabular-nums">{syncLabel}</span>
        <span aria-hidden className="text-border">·</span>
        <button
          type="button"
          onClick={onOpenSemanticSearch}
          title={indexTitle}
          className={cn(LINK_CLASS, 'text-muted-foreground hover:text-foreground')}
        >
          {indexLabel}
        </button>
        {staleTasksLabel ? (
          <>
            <span aria-hidden className="text-border">·</span>
            <button
              type="button"
              onClick={onOpenStaleTasks}
              className={cn(LINK_CLASS, 'text-muted-foreground hover:text-foreground')}
            >
              {staleTasksLabel}
            </button>
          </>
        ) : null}
      </div>
    )
  }

  return (
    <div
      role="status"
      aria-label="Brain health"
      data-health-state="attention"
      className="-mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 rounded-lg border border-amber-500/25 bg-amber-500/8 px-3 py-2 text-xs text-foreground"
    >
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
        <AlertCircle aria-hidden className="size-3.5 shrink-0 text-amber-700 dark:text-amber-400" />
        <span
          className={cn(
            'font-mono text-[11px] tabular-nums',
            syncStale ? 'text-amber-800 dark:text-amber-300' : 'text-muted-foreground',
          )}
        >
          {syncLabel}
        </span>
        {health.staleSourceCount > 0 ? (
          <>
            <span aria-hidden className="text-amber-500/40">·</span>
            <span className="font-mono text-[11px] tabular-nums text-amber-800 dark:text-amber-300">
              {health.staleSourceCount} stale {health.staleSourceCount === 1 ? 'source' : 'sources'}
            </span>
          </>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <button
          type="button"
          onClick={onOpenSemanticSearch}
          title={indexTitle}
          className={cn(
            LINK_CLASS,
            embeddingsLow
              ? 'font-medium text-amber-800 dark:text-amber-300'
              : 'text-muted-foreground hover:text-foreground',
          )}
        >
          {indexLabel}
        </button>
        {staleTasksLabel ? (
          <button
            type="button"
            onClick={onOpenStaleTasks}
            className={cn(
              LINK_CLASS,
              staleTasksHigh
                ? 'font-medium text-amber-800 dark:text-amber-300'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {staleTasksLabel}
          </button>
        ) : null}
      </div>
    </div>
  )
}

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

function formatStaleTasksLabel(count: number): string | null {
  if (count <= 0) return null
  return `${count} stale ${count === 1 ? 'task' : 'tasks'}`
}
