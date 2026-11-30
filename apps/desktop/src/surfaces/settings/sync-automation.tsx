import type { ReactNode } from 'react'
import { AlertTriangle, CheckCircle2, Cpu, Database, RefreshCw, Terminal } from 'lucide-react'
import { STALE_SOURCE_DAYS, type BrainHealthSource } from '@local-brain/core'
import { Badge, type BadgeTone } from '../../components/badge'
import {
  EMBEDDING_COVERAGE_ATTENTION_THRESHOLD,
  formatIndexCoverage,
  formatSyncFreshness,
} from '../../components/brain-health-strip'
import { QueryError } from '../../components/query-error'
import { SettingsSection } from '../../components/settings/section'
import { Progress } from '../../components/ui/progress'
import { useBrainHealth, useCliStatus, useSkillStatus } from '../../lib/queries'
import { cn } from '../../lib/utils'

type LaneState = 'fresh' | 'stale' | 'superseded' | 'idle'

const MONTH_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const

function classifySourceLane(source: BrainHealthSource): LaneState {
  if (source.supersededBy) return 'superseded'
  if (source.isRecurring === false || source.daysStale === null) return 'idle'
  return source.daysStale > STALE_SOURCE_DAYS ? 'stale' : 'fresh'
}

function sortSourceLanes(sources: readonly BrainHealthSource[]): BrainHealthSource[] {
  const rank: Record<LaneState, number> = { stale: 0, fresh: 1, idle: 2, superseded: 3 }
  return [...sources].sort((a, b) => {
    const stateDiff = rank[classifySourceLane(a)] - rank[classifySourceLane(b)]
    if (stateDiff !== 0) return stateDiff
    return a.name.localeCompare(b.name)
  })
}

function formatLastSync(iso: string | null, now = new Date()): string {
  if (!iso) return 'Never'
  const ts = Date.parse(iso)
  if (Number.isNaN(ts)) return iso.slice(0, 10)
  const diffMs = now.getTime() - ts
  if (diffMs < 0) return iso.slice(0, 10)
  const minutes = Math.floor(diffMs / 60_000)
  if (minutes < 1) return 'Just now'
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days}d ago`
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso)
  if (!match) return iso.slice(0, 10)
  const month = MONTH_NAMES[Number(match[2]) - 1]
  const day = Number(match[3])
  const year = Number(match[1])
  if (!month) return iso.slice(0, 10)
  return year === now.getFullYear() ? `${month} ${day}` : `${month} ${day}, ${year}`
}

function sourceStatusBadge(state: LaneState): { label: string; tone: BadgeTone } {
  switch (state) {
    case 'fresh':
      return { label: 'Fresh', tone: 'success' }
    case 'stale':
      return { label: 'Stale', tone: 'warning' }
    case 'superseded':
      return { label: 'Superseded', tone: 'neutral' }
    case 'idle':
      return { label: 'Idle', tone: 'neutral' }
  }
}

function sourceDetailLine(source: BrainHealthSource, state: LaneState): string {
  const itemText = `${source.count.toLocaleString()} ${source.count === 1 ? 'item' : 'items'}`
  if (state === 'superseded' && source.supersededBy) {
    return `${itemText} · Replaced by ${source.supersededBy}`
  }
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

  const coveragePct = health ? Math.max(0, Math.min(100, health.embeddings.coveragePct)) : 0
  const embeddingsLow =
    health !== undefined &&
    health.embeddings.totalChunks > 0 &&
    coveragePct < EMBEDDING_COVERAGE_ATTENTION_THRESHOLD

  const sortedSources = health ? sortSourceLanes(health.sources) : []

  return (
    <SettingsSection id="sync">
      <div className="px-4 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-sm font-medium text-foreground">Local agent OS status</div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Readiness of your local CLI, MCP server, and semantic index powering automated syncs.
            </p>
          </div>
          {health ? (
            <Badge tone={health.staleSourceCount > 0 ? 'warning' : 'success'}>
              {health.staleSourceCount > 0
                ? `${health.staleSourceCount} stale ${health.staleSourceCount === 1 ? 'lane' : 'lanes'}`
                : formatSyncFreshness(health)}
            </Badge>
          ) : null}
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
            <p className="mt-1.5 truncate font-mono text-[11px] lb-tabular text-muted-foreground">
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
                <Badge tone={embeddingsLow ? 'warning' : 'success'}>
                  {formatIndexCoverage(health)}
                </Badge>
              ) : null}
            </div>
            {health ? (
              <div className="mt-1.5 flex flex-col gap-1.5">
                <p className="font-mono text-[11px] lb-tabular text-muted-foreground">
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
              <span className="inline-flex items-center gap-1.5 font-mono text-[11px] lb-tabular">
                <CheckCircle2 aria-hidden className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                Daily brief: {formatLastSync(health.latestBriefAt)}
              </span>
            ) : null}
            {health.staleOpenTasks > 0 ? (
              <span className="inline-flex items-center gap-1.5 font-mono text-[11px] lb-tabular text-amber-700 dark:text-amber-400">
                <AlertTriangle aria-hidden className="size-3.5" />
                {health.staleOpenTasks} stale open{' '}
                {health.staleOpenTasks === 1 ? 'task' : 'tasks'} (&gt;30d)
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="px-4 py-3.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <RefreshCw aria-hidden className="size-3.5 text-muted-foreground" />
            <span className="text-sm font-medium text-foreground">Synced source lanes</span>
          </div>
          {health ? (
            <span className="font-mono text-[11px] lb-tabular text-muted-foreground">
              {sortedSources.length} {sortedSources.length === 1 ? 'source' : 'sources'}
            </span>
          ) : null}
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
        ) : sortedSources.length === 0 ? (
          <p className="mt-2 text-xs text-muted-foreground">
            No synced source lanes yet. Run an import through your agent or the{' '}
            <code className="lb-inline-code">brain</code> CLI to populate source freshness.
          </p>
        ) : (
          <ul
            aria-label="Synced source lanes"
            className="mt-3 divide-y divide-border/70 rounded-lg border border-border bg-background/50"
          >
            {sortedSources.map((source) => {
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
                      <span className="truncate text-sm font-medium text-foreground">
                        {source.name}
                      </span>
                      <Badge tone={pill.tone}>{pill.label}</Badge>
                    </div>
                    <p
                      className={cn(
                        'mt-0.5 pl-4 text-xs',
                        state === 'stale'
                          ? 'text-amber-700 dark:text-amber-300'
                          : 'text-muted-foreground',
                      )}
                    >
                      {detail}
                    </p>
                  </div>
                  <div className="shrink-0 text-right">
                    <span
                      title={source.latestAt ?? 'Never synced'}
                      className="font-mono text-[11px] lb-tabular text-muted-foreground"
                    >
                      {formatLastSync(source.latestAt)}
                    </span>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </SettingsSection>
  )
}
