import { useState, type ReactNode } from 'react'
import { ArrowUpRight, ChevronUp } from 'lucide-react'
import { STALE_SOURCE_DAYS, type BrainHealth, type BrainHealthSource } from '@local-brain/core'
import { useBrainHealth } from '../lib/queries'
import { cn } from '../lib/utils'
import { useRouter } from '../routing/router'
import {
  classifyHealthAttention,
  formatIndexCoverage,
  formatSyncFreshness,
} from './brain-health-strip'
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover'

/** Props for {@link SyncHealthPill}. */
export interface SyncHealthPillProps {
  /** Optional explicit health snapshot (defaults to {@link useBrainHealth}). */
  health?: BrainHealth | null
  /** Optional extra className for the trigger container. */
  className?: string
}

/**
 * Calm sidebar-footer sync & brain health pill.
 * Shows a subtle status dot (`Synced today` or `N stale sources`) and opens a
 * popover detailing per-source sync freshness, semantic embedding coverage,
 * stale open tasks, and a direct link to Settings → Semantic search.
 */
export function SyncHealthPill({ health: providedHealth, className }: SyncHealthPillProps): ReactNode {
  const { navigate } = useRouter()
  const healthQuery = useBrainHealth()
  const [open, setOpen] = useState(false)

  const health = providedHealth !== undefined ? providedHealth : healthQuery.data
  if (!health) return null

  const attention = classifyHealthAttention(health)
  const pillLabel = formatPillLabel(health, attention)
  const sortedSources = sortSourcesForDisplay(health.sources)
  const coveragePct = clampPct(health.embeddings.coveragePct)

  function openSemanticSearch(): void {
    setOpen(false)
    navigate({ kind: 'settings', section: 'search' })
  }

  function openStaleTasks(): void {
    setOpen(false)
    navigate({ kind: 'tasks', view: 'stale' })
  }

  return (
    <div className={cn('px-2.5 pb-1.5', className)}>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={`Sync health: ${pillLabel}`}
            data-health-state={attention.needsAttention ? 'attention' : 'healthy'}
            className="flex h-8 w-full cursor-default select-none items-center gap-2 rounded-md border border-border/50 bg-foreground/[0.04] px-2.5 text-left text-xs text-muted-foreground transition-colors hover:bg-foreground/[0.07] hover:text-foreground data-[state=open]:bg-foreground/[0.08] data-[state=open]:text-foreground"
          >
            <span
              aria-hidden
              className={cn(
                'size-2 shrink-0 rounded-full',
                attention.needsAttention
                  ? 'bg-amber-500 dark:bg-amber-400'
                  : 'bg-emerald-500 dark:bg-emerald-400',
              )}
            />
            <span className="min-w-0 flex-1 truncate font-medium tabular-nums">
              {pillLabel}
            </span>
            <ChevronUp
              aria-hidden
              className={cn(
                'size-3 shrink-0 text-muted-foreground/70 transition-transform',
                open && 'rotate-180',
              )}
            />
          </button>
        </PopoverTrigger>

        <PopoverContent
          side="top"
          align="start"
          sideOffset={8}
          aria-label="Sync and brain health details"
          className="lb-glass-popover w-80 gap-0 overflow-hidden p-0"
        >
          <div className="flex items-center justify-between border-b border-border/60 px-3.5 py-2.5">
            <span className="text-xs font-semibold text-foreground">Sync & brain health</span>
            <span
              className={cn(
                'inline-flex select-none items-center gap-1.5 rounded-full px-2 py-0.5 font-mono text-[10px] font-medium tabular-nums',
                attention.needsAttention
                  ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                  : 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
              )}
            >
              <span
                aria-hidden
                className={cn(
                  'size-1.5 rounded-full',
                  attention.needsAttention ? 'bg-amber-500' : 'bg-emerald-500',
                )}
              />
              {attention.needsAttention ? 'Needs attention' : formatSyncFreshness(health)}
            </span>
          </div>

          <div className="max-h-56 overflow-y-auto px-3.5 py-2.5">
            <p className="mb-1.5 text-[11px] font-medium text-muted-foreground">Sources</p>
            {sortedSources.length > 0 ? (
              <ul className="flex flex-col gap-1.5">
                {sortedSources.map((source) => {
                  const status = classifySourceStatus(source)
                  return (
                    <li
                      key={source.slug}
                      className="flex items-center justify-between gap-2 text-xs"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          aria-hidden
                          className={cn('size-1.5 shrink-0 rounded-full', SOURCE_DOT_CLASS[status])}
                        />
                        <span
                          className={cn(
                            'truncate',
                            status === 'muted' ? 'text-muted-foreground' : 'text-foreground',
                          )}
                        >
                          {source.name}
                        </span>
                        {source.supersededBy ? (
                          <span className="shrink-0 rounded bg-foreground/[0.06] px-1 py-0.5 font-mono text-[9px] text-muted-foreground">
                            legacy
                          </span>
                        ) : null}
                      </div>
                      <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                        {formatSourceDate(source)}
                      </span>
                    </li>
                  )
                })}
              </ul>
            ) : (
              <p className="text-xs text-muted-foreground">No sources synced yet.</p>
            )}
          </div>

          <div className="flex flex-col gap-2 border-t border-border/60 bg-foreground/[0.03] px-3.5 py-2.5">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-muted-foreground">Embeddings</span>
              <span className="font-mono text-[11px] tabular-nums text-foreground">
                {formatIndexCoverage(health)}
              </span>
            </div>
            {health.embeddings.totalChunks > 0 ? (
              <div
                aria-hidden
                className="h-1.5 w-full overflow-hidden rounded-full bg-foreground/[0.08]"
              >
                <div
                  className={cn(
                    'h-full rounded-full transition-all',
                    attention.embeddingsLow ? 'bg-amber-500' : 'bg-primary',
                  )}
                  style={{ width: `${coveragePct}%` }}
                />
              </div>
            ) : null}
            <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
              <span className="font-mono tabular-nums">
                {health.embeddings.embeddedChunks.toLocaleString()} / {health.embeddings.totalChunks.toLocaleString()} chunks
              </span>
              {health.staleOpenTasks > 0 ? (
                <button
                  type="button"
                  onClick={openStaleTasks}
                  className="cursor-default select-none font-mono text-[11px] tabular-nums text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                >
                  {health.staleOpenTasks} stale {health.staleOpenTasks === 1 ? 'task' : 'tasks'}
                </button>
              ) : null}
            </div>
          </div>

          <div className="border-t border-border/60 p-1.5">
            <button
              type="button"
              onClick={openSemanticSearch}
              className="flex w-full cursor-default select-none items-center justify-between rounded-md px-2 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-foreground/[0.07]"
            >
              <span>Semantic search</span>
              <ArrowUpRight aria-hidden className="size-3.5 text-muted-foreground" />
            </button>
          </div>
        </PopoverContent>
      </Popover>
    </div>
  )
}

type SourceStatus = 'fresh' | 'stale' | 'muted'

const SOURCE_DOT_CLASS: Record<SourceStatus, string> = {
  fresh: 'bg-emerald-500 dark:bg-emerald-400',
  stale: 'bg-amber-500 dark:bg-amber-400',
  muted: 'bg-muted-foreground/45',
}

function classifySourceStatus(source: BrainHealthSource): SourceStatus {
  if (source.supersededBy || source.isRecurring === false || source.daysStale === null) {
    return 'muted'
  }
  return source.daysStale > STALE_SOURCE_DAYS ? 'stale' : 'fresh'
}

function sortSourcesForDisplay(sources: readonly BrainHealthSource[]): BrainHealthSource[] {
  const rank: Record<SourceStatus, number> = { stale: 0, fresh: 1, muted: 2 }
  return [...sources].sort((a, b) => {
    const statusDiff = rank[classifySourceStatus(a)] - rank[classifySourceStatus(b)]
    if (statusDiff !== 0) return statusDiff
    return a.name.localeCompare(b.name)
  })
}

function formatPillLabel(
  health: BrainHealth,
  attention: ReturnType<typeof classifyHealthAttention>,
): string {
  if (health.staleSourceCount > 0) {
    return `${health.staleSourceCount} stale ${health.staleSourceCount === 1 ? 'source' : 'sources'}`
  }
  if (attention.embeddingsLow) {
    return `${health.embeddings.coveragePct}% indexed`
  }
  return formatSyncFreshness(health)
}

function formatSourceDate(source: BrainHealthSource): string {
  if (!source.latestAt) return 'Never'
  return source.latestAt.slice(0, 10)
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, value))
}
