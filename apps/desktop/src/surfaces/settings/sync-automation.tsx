import type { ReactNode } from 'react'
import { AlertTriangle, CheckCircle2, Cpu, Database, RefreshCw, Terminal } from 'lucide-react'
import { APPLE_CALENDAR_SOURCE_SLUG, type BrainHealthSource } from '@local-brain/core'
import { SyncRunDetails } from '../../components/onboarding/sync-run-details'
import { Badge, type BadgeTone } from '../../components/badge'
import { Button } from '../../components/button'
import { QueryError } from '../../components/query-error'
import { SettingsSection } from '../../components/settings/section'
import { Progress } from '../../components/ui/progress'
import {
  clampPct,
  classifySourceLane,
  EMBEDDING_COVERAGE_ATTENTION_THRESHOLD,
  formatIndexCoverage,
  formatSyncFreshness,
  sortSourcesForDisplay,
  type SourceLaneState,
} from '../../lib/brain-health'
import { formatRelativeTimestamp } from '../../lib/date-format'
import { useActiveBrain, useBrainHealth, useCliStatus, useSkillStatus, useSyncRunReport, useEmbeddingsStatus } from '../../lib/queries'
import { cn } from '../../lib/utils'
import { useOnboardingModal } from '../../providers/onboarding-modal'

function sourceStatusBadge(state: SourceLaneState): { label: string; tone: BadgeTone } {
  switch (state) {
    case 'fresh':
      return { label: 'Fresh', tone: 'success' }
    case 'stale':
      return { label: 'Stale', tone: 'warning' }
    case 'idle':
      return { label: 'Idle', tone: 'neutral' }
  }
}

function sourceDetailLine(source: BrainHealthSource, state: SourceLaneState): string {
  const itemText = `${source.count.toLocaleString()} ${source.count === 1 ? 'item' : 'items'}`
  if (state === 'stale' && source.daysStale !== null) {
    const days = Math.max(1, Math.round(source.daysStale))
    return `${itemText} · ${days}d behind — refresh via daily import`
  }
  if (source.isRecurring === false) {
    return `${itemText} · One-off / manual source`
  }
  if (!source.latestAt) {
    return `${itemText} · No records synced yet`
  }
  return itemText
}

function renderSourceLaneItem(source: BrainHealthSource): ReactNode {
  const state = classifySourceLane(source)
  const pill = sourceStatusBadge(state)
  const detail = sourceDetailLine(source, state)
  return (
    <li
      key={source.slug}
      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-3 py-2.5"
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span
            aria-hidden
            className={cn(
              'size-2 shrink-0 rounded-full',
              state === 'fresh'
                ? 'bg-emerald-500 dark:bg-emerald-400'
                : state === 'stale'
                  ? 'bg-amber-500 dark:bg-amber-400'
                  : 'bg-muted-foreground/40',
            )}
          />
          <span className="truncate text-sm font-medium text-foreground">{source.name}</span>
          <Badge tone={pill.tone}>{pill.label}</Badge>
        </div>
        <p
          className={cn(
            'mt-0.5 pl-4 text-xs',
            state === 'stale' ? 'text-amber-700 dark:text-amber-300' : 'text-muted-foreground',
          )}
        >
          {detail}
        </p>
      </div>
      <div className="shrink-0 text-right">
        <span
          title={source.latestAt ?? 'Never synced'}
          className="font-mono text-[11px] tabular-nums text-muted-foreground"
        >
          {formatRelativeTimestamp(source.latestAt, Date.now(), 'Never')}
        </span>
      </div>
    </li>
  )
}

function cliReadiness(state: string | undefined): { label: string; tone: BadgeTone } {
  switch (state) {
    case 'current':
      return { label: 'Ready', tone: 'success' }
    case 'stale':
      return { label: 'Needs repair', tone: 'warning' }
    case 'conflict':
      return { label: 'Conflict', tone: 'danger' }
    default:
      return { label: 'Not installed', tone: 'neutral' }
  }
}

/**
 * Sync & Automation settings section powered by {@link useBrainHealth}.
 * Displays live local background OS readiness (CLI, MCP, semantic coverage)
 * alongside per-source sync freshness lanes.
 */
export function SyncAutomationSettings(): ReactNode {
  const { openOnboarding, draft } = useOnboardingModal()
  const root = useActiveBrain().data?.rootPath
  const report = useSyncRunReport(root ?? '')
  const semanticOff = useEmbeddingsStatus().data?.enabled === false
  const healthQuery = useBrainHealth()
  const cliStatus = useCliStatus()
  const skillStatus = useSkillStatus()
  const health = healthQuery.data

  const cliState = cliStatus.data?.installState
  const cliBadge = cliReadiness(cliState)
  const mcpReady = cliState === 'current'
  const installedSkillsCount =
    skillStatus.data?.skills.filter((skill) => skill.installState === 'current').length ?? 0
  const totalSkillsCount = skillStatus.data?.skills.length ?? 0

  const coveragePct = health ? clampPct(health.embeddings.coveragePct) : 0
  const embeddingsLow =
    health !== undefined &&
    health.embeddings.totalChunks > 0 &&
    coveragePct < EMBEDDING_COVERAGE_ATTENTION_THRESHOLD

  const sortedSources = health ? sortSourcesForDisplay(health.sources) : []
  const showLiveCalendar = health?.liveCalendarEnabled === true
  const archivedAppleCalendarSource = showLiveCalendar
    ? sortedSources.find(
        (source) => source.slug.trim().toLowerCase() === APPLE_CALENDAR_SOURCE_SLUG,
      )
    : undefined
  const archivedCalendarCount = archivedAppleCalendarSource?.count ?? 0
  const visibleSources = showLiveCalendar
    ? sortedSources.filter(
        (source) => source.slug.trim().toLowerCase() !== APPLE_CALENDAR_SOURCE_SLUG,
      )
    : sortedSources
  const staleSources = visibleSources.filter((source) => classifySourceLane(source) === 'stale')
  const nonStaleSources = visibleSources.filter((source) => classifySourceLane(source) !== 'stale')
  const totalLaneCount = visibleSources.length + (showLiveCalendar ? 1 : 0)
  const liveCalendarDetail =
    archivedCalendarCount > 0
      ? `Read live via macOS EventKit · ${archivedCalendarCount.toLocaleString()} past ${archivedCalendarCount === 1 ? 'event' : 'events'} archived`
      : 'Read live via macOS EventKit'

  return (
    <SettingsSection id="sync">
      <div className="rounded-xl border border-border p-3" aria-live="polite">
        {report.data ? <SyncRunDetails report={report.data} /> :
          <p className="text-sm">{report.isPending ? 'Checking for a daily report…' :
            report.isError ? 'Couldn’t read the agent’s daily sync report.' :
              draft.matched ? 'Managed in Antigravity · No daily run verified yet.' :
                'No daily run verified yet. Check your assistant for schedule details.'}</p>}
      </div>
      <div className="px-4 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-sm font-medium text-foreground">Local agent OS status</div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Readiness of your local CLI, MCP server, and semantic index powering automated syncs.
            </p>
          </div>
          <div className="flex items-center gap-2">
            {health ? (
              <Badge tone={health.staleSourceCount > 0 ? 'warning' : 'success'}>
                {health.staleSourceCount > 0
                  ? `${health.staleSourceCount} stale ${health.staleSourceCount === 1 ? 'lane' : 'lanes'}`
                  : formatSyncFreshness(health)}
              </Badge>
            ) : null}
            <Button variant="outline" size="sm" onClick={() => openOnboarding(1)}>
              Setup guide
            </Button>
          </div>
        </div>

        <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
          <div className="rounded-lg border border-border bg-background/70 p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
                <Terminal aria-hidden className="size-3.5 text-muted-foreground" />
                <code>brain</code> CLI
              </span>
              <Badge tone={cliBadge.tone}>{cliBadge.label}</Badge>
            </div>
            <p className="mt-1.5 truncate font-mono text-[11px] text-muted-foreground">
              {cliStatus.data?.bundledVersion ?? 'Checking CLI…'}
            </p>
          </div>

          <div className="rounded-lg border border-border bg-background/70 p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
                <Cpu aria-hidden className="size-3.5 text-muted-foreground" />
                <code>brain mcp</code>
              </span>
              <Badge tone={mcpReady ? 'success' : 'neutral'}>
                {mcpReady ? 'Ready' : 'Requires CLI'}
              </Badge>
            </div>
            <p className="mt-1.5 truncate font-mono text-[11px] tabular-nums text-muted-foreground">
              {totalSkillsCount > 0
                ? `${installedSkillsCount}/${totalSkillsCount} agent skills installed`
                : 'Checking agent skills…'}
            </p>
          </div>

          <div className="rounded-lg border border-border bg-background/70 p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
                <Database aria-hidden className="size-3.5 text-muted-foreground" />
                Semantic index
              </span>
              {health ? (
                <Badge tone={semanticOff ? 'neutral' : embeddingsLow ? 'warning' : 'success'}>
                  {semanticOff ? 'Off' : formatIndexCoverage(health)}
                </Badge>
              ) : null}
            </div>
            {semanticOff ? <p className="mt-1 text-xs text-muted-foreground">Keyword search is ready.</p> : health ? (
              <div className="mt-1.5 flex flex-col gap-1.5">
                <p className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  {health.embeddings.embeddedChunks.toLocaleString()} /{' '}
                  {health.embeddings.totalChunks.toLocaleString()} chunks
                </p>
                {health.embeddings.totalChunks > 0 ? (
                  <Progress
                    value={coveragePct}
                    aria-label="Sync semantic index coverage"
                    className="h-1.5"
                  />
                ) : null}
              </div>
            ) : (
              <p className="mt-1.5 font-mono text-[11px] text-muted-foreground">Checking index…</p>
            )}
          </div>
        </div>

        {health && (health.latestBriefAt || health.staleOpenTasks > 0) ? (
          <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {health.latestBriefAt ? (
              <span className="inline-flex items-center gap-1.5 font-mono text-[11px] tabular-nums">
                <CheckCircle2 aria-hidden className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                Daily brief: {formatRelativeTimestamp(health.latestBriefAt, Date.now(), 'Never')}
              </span>
            ) : null}
            {health.staleOpenTasks > 0 ? (
              <span className="inline-flex items-center gap-1.5 font-mono text-[11px] tabular-nums text-amber-700 dark:text-amber-400">
                <AlertTriangle aria-hidden className="size-3.5" />
                {health.staleOpenTasks} stale open{' '}
                {health.staleOpenTasks === 1 ? 'task' : 'tasks'} (&gt;30d)
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="px-4 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1.5">
              <RefreshCw aria-hidden className="size-3.5 text-muted-foreground" />
              <span className="text-sm font-medium text-foreground">Synced source lanes</span>
            </span>
            {health ? (
              <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                {totalLaneCount} {totalLaneCount === 1 ? 'source' : 'sources'}
              </span>
            ) : null}
          </div>
          <Button
            variant={totalLaneCount === 0 ? 'primary' : 'outline'}
            size="sm"
            onClick={() => openOnboarding(3)}
          >
            Set up sync…
          </Button>
        </div>

        {healthQuery.isLoading && !health ? (
          <p className="mt-2.5 text-xs text-muted-foreground">Checking sync lanes…</p>
        ) : healthQuery.isError && !health ? (
          <div className="mt-2.5">
            <QueryError
              title="Could not load sync status"
              error={healthQuery.error}
              onRetry={() => void healthQuery.refetch()}
            />
          </div>
        ) : totalLaneCount === 0 ? (
          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed border-border bg-background/50 p-3.5">
            <p className="min-w-0 flex-1 text-xs text-muted-foreground">
              No synced source lanes yet. Pick your sources to generate a tailored backfill and
              recurring sync prompt for your agent or the{' '}
              <code className="lb-inline-code">brain</code> CLI.
            </p>
            <Button variant="outline" size="sm" onClick={() => openOnboarding(3)}>
              Configure sync
            </Button>
          </div>
        ) : (
          <ul
            aria-label="Synced source lanes"
            className="mt-3 divide-y divide-border/70 rounded-lg border border-border bg-background/50"
          >
            {staleSources.map((source) => renderSourceLaneItem(source))}
            {showLiveCalendar ? (
              <li
                key="__live_apple_calendar__"
                className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-3 py-2.5"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span
                      aria-hidden
                      className="size-2 shrink-0 rounded-full bg-emerald-500 dark:bg-emerald-400"
                    />
                    <span className="truncate text-sm font-medium text-foreground">
                      Apple Calendar
                    </span>
                    <Badge tone="success">Live</Badge>
                  </div>
                  <p className="mt-0.5 pl-4 text-xs text-muted-foreground">
                    {liveCalendarDetail}
                  </p>
                </div>
                <div className="shrink-0 text-right">
                  <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                    Live
                  </span>
                </div>
              </li>
            ) : null}
            {nonStaleSources.map((source) => renderSourceLaneItem(source))}
          </ul>
        )}
      </div>
    </SettingsSection>
  )
}
