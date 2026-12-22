import { useState, type ReactNode } from 'react'
import { ArrowUpRight, ChevronUp } from 'lucide-react'
import {
  APPLE_CALENDAR_SOURCE_SLUG,
  type BrainHealth,
  type BrainHealthSource,
} from '@local-brain/core'
import {
  clampPct,
  classifyHealthAttention,
  classifySourceLane,
  classifySourceStatus,
  formatIndexCoverage,
  formatSyncFreshness,
  sortSourcesForDisplay,
  type SourceStatus,
} from '../lib/brain-health'
import { localCalendarDay } from '../lib/date-format'
import { useBrainHealth, useEmbeddingsStatus } from '../lib/queries'
import { cn } from '../lib/utils'
import { useOnboardingModal } from '../providers/onboarding-modal'
import { useRouter } from '../routing/router'
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover'
import { Progress } from './ui/progress'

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
  const { openOnboarding } = useOnboardingModal()
  const healthQuery = useBrainHealth()
  const semanticOff = useEmbeddingsStatus().data?.enabled === false
  const [open, setOpen] = useState(false)

  const health = providedHealth !== undefined ? providedHealth : healthQuery.data
  if (!health) return null

  const attention = classifyHealthAttention(health)
  if (semanticOff) {
    attention.embeddingsLow = false
    attention.needsAttention = attention.syncStale || attention.staleTasksHigh
  }
  const pillLabel = formatPillLabel(health, attention)
  const sortedSources = sortSourcesForDisplay(health.sources)
  const showLiveCalendar = health.liveCalendarEnabled === true
  const visibleSources = showLiveCalendar
    ? sortedSources.filter(
        (source) => source.slug.trim().toLowerCase() !== APPLE_CALENDAR_SOURCE_SLUG,
      )
    : sortedSources
  const staleSources = visibleSources.filter((source) => classifySourceLane(source) === 'stale')
  const nonStaleSources = visibleSources.filter((source) => classifySourceLane(source) !== 'stale')
  const hasAnySources = showLiveCalendar || visibleSources.length > 0
  const coveragePct = clampPct(health.embeddings.coveragePct)

  function openSyncSetup(): void {
    setOpen(false)
    openOnboarding(3)
  }

  function openSemanticSearch(): void {
    setOpen(false)
    navigate({ kind: 'settings', section: 'search' })
  }

  function openStaleTasks(): void {
    setOpen(false)
    navigate({ kind: 'tasks', view: 'stale' })
  }

  return (
    <div className={className}>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={`Sync health: ${pillLabel}`}
            data-health-state={attention.needsAttention ? 'attention' : health.latestSyncAt ? 'healthy' : 'idle'}
            className="lb-sidebar-row text-muted-foreground hover:text-foreground data-[state=open]:text-foreground"
          >
            <span
              aria-hidden
              className={cn(
                'size-2 justify-self-center rounded-full',
                attention.needsAttention
                  ? 'bg-amber-500 dark:bg-amber-400'
                  : health.latestSyncAt ? 'bg-emerald-500 dark:bg-emerald-400' : 'bg-muted-foreground/60',
              )}
            />
            <span className="truncate text-xs tabular-nums">
              {pillLabel}
            </span>
            <ChevronUp
              aria-hidden
              className={cn(
                'size-3 text-muted-foreground/70 transition-transform',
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
                  : health.latestSyncAt
                    ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                    : 'bg-secondary text-muted-foreground',
              )}
            >
              <span
                aria-hidden
                className={cn(
                  'size-1.5 rounded-full',
                  attention.needsAttention ? 'bg-amber-500' : health.latestSyncAt ? 'bg-emerald-500' : 'bg-muted-foreground/60',
                )}
              />
              {attention.needsAttention ? 'Needs attention' : formatSyncFreshness(health)}
            </span>
          </div>

          <div className="max-h-56 overflow-y-auto px-3.5 py-2.5">
            <p className="mb-1.5 text-[11px] font-medium text-muted-foreground">Sources</p>
            {hasAnySources ? (
              <ul className="flex flex-col gap-1.5">
                {staleSources.map((source) => renderSourceRow(source))}
                {showLiveCalendar ? (
                  <li
                    key="__live_apple_calendar__"
                    className="flex items-center justify-between gap-2 text-xs"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        aria-hidden
                        className={cn('size-1.5 shrink-0 rounded-full', SOURCE_DOT_CLASS.fresh)}
                      />
                      <span className="truncate text-foreground">Apple Calendar</span>
                    </div>
                    <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                      Live
                    </span>
                  </li>
                ) : null}
                {nonStaleSources.map((source) => renderSourceRow(source))}
              </ul>
            ) : (
              <p className="text-xs text-muted-foreground">No sources synced yet.</p>
            )}
          </div>

          <div className="flex flex-col gap-2 border-t border-border/60 bg-foreground/[0.03] px-3.5 py-2.5">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-muted-foreground">Embeddings</span>
              <span className="font-mono text-[11px] tabular-nums text-foreground">
                {semanticOff ? 'Off · Keyword search ready' : formatIndexCoverage(health)}
              </span>
            </div>
            {!semanticOff && health.embeddings.totalChunks > 0 ? (
              <Progress
                value={coveragePct}
                aria-label="Embedding coverage"
                className="h-1.5 bg-foreground/[0.08]"
                indicatorClassName={attention.embeddingsLow ? 'bg-amber-500' : undefined}
              />
            ) : null}
            <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
              <span className="font-mono tabular-nums">
                {!semanticOff && <> {health.embeddings.embeddedChunks.toLocaleString()} / {health.embeddings.totalChunks.toLocaleString()} chunks</>}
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

          <div className="flex flex-col gap-0.5 border-t border-border/60 p-1.5">
            {!sortedSources.some((source) => source.count > 0) ? (
              <button
                type="button"
                onClick={openSyncSetup}
                className="flex w-full cursor-default select-none items-center justify-between rounded-md px-2 py-1.5 text-xs font-medium text-primary transition-colors hover:bg-accent/70"
              >
                <span>Set up sync</span>
                <ArrowUpRight aria-hidden className="size-3.5" />
              </button>
            ) : null}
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

function renderSourceRow(source: BrainHealthSource): ReactNode {
  const status = classifySourceStatus(source)
  return (
    <li key={source.slug} className="flex items-center justify-between gap-2 text-xs">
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
      </div>
      <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
        {formatSourceDate(source)}
      </span>
    </li>
  )
}

const SOURCE_DOT_CLASS: Record<SourceStatus, string> = {
  fresh: 'bg-emerald-500 dark:bg-emerald-400',
  stale: 'bg-amber-500 dark:bg-amber-400',
  muted: 'bg-muted-foreground/45',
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
  return localCalendarDay(source.latestAt) ?? source.latestAt.slice(0, 10)
}
