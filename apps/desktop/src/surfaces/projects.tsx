import { useMemo, useState, type ReactNode } from 'react'
import { ArrowRight, Plus } from 'lucide-react'
import { localDateString, type ProjectSummary } from '@local-brain/core'
import { StatusBadge } from '../components/badge'
import { Button } from '../components/button'
import { InitialsAvatar } from '../components/detail-fields'
import { EmptyState } from '../components/empty-state'
import { useInspector } from '../components/inspector-sheet'
import { Loading } from '../components/loading'
import { PageHead } from '../components/page-head'
import { ProjectCreateDialog } from '../components/project-create-dialog'
import { QueryError } from '../components/query-error'
import { getProjectColor } from '../lib/project-colors'
import { useProjectSummaries } from '../lib/queries'
import { cn } from '../lib/utils'
import { useRouter } from '../routing/router'

type ProjectFilter = 'active' | 'all' | 'archived'

const FILTER_OPTIONS: ReadonlyArray<{ id: ProjectFilter; label: string }> = [
  { id: 'active', label: 'Active' },
  { id: 'all', label: 'All' },
  { id: 'archived', label: 'Archived' },
]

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

const CLOSED_STATUSES = new Set(['archived', 'completed', 'cancelled'])

function isArchivedProject(project: ProjectSummary): boolean {
  return project.archivedAt !== null || CLOSED_STATUSES.has(project.status.toLowerCase())
}

function isActiveProject(project: ProjectSummary): boolean {
  return !isArchivedProject(project) && project.status.toLowerCase() !== 'paused'
}

function formatShortDate(value: string, now: Date): string {
  const dateOnly = value.slice(0, 10)
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateOnly)
  if (!match) return dateOnly
  const year = Number(match[1])
  const monthIndex = Number(match[2]) - 1
  const day = Number(match[3])
  const month = MONTH_NAMES[monthIndex]
  if (!month || Number.isNaN(day)) return dateOnly
  return year === now.getFullYear() ? `${month} ${day}` : `${month} ${day}, ${year}`
}

function formatRelativeActivity(iso: string, now = new Date()): string {
  const ts = Date.parse(iso)
  if (Number.isNaN(ts)) return iso.slice(0, 10)
  const diffMs = now.getTime() - ts
  if (diffMs < 0) return formatShortDate(iso, now)
  const minutes = Math.floor(diffMs / 60_000)
  if (minutes < 1) return 'Just now'
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days}d ago`
  return formatShortDate(iso, now)
}

function sortProjectsForGrid(projects: readonly ProjectSummary[]): ProjectSummary[] {
  return [...projects].sort((a, b) => {
    const aArchived = isArchivedProject(a) ? 1 : 0
    const bArchived = isArchivedProject(b) ? 1 : 0
    if (aArchived !== bArchived) return aArchived - bArchived
    const activityDiff = b.lastActivityAt.localeCompare(a.lastActivityAt)
    if (activityDiff !== 0) return activityDiff
    return a.name.localeCompare(b.name)
  })
}

/** Projects Overview surface rendered as a responsive bento grid of life-area command cards. */
export function ProjectsSurface(): ReactNode {
  const { navigate } = useRouter()
  const { openInspector } = useInspector()
  const summaries = useProjectSummaries({ includeArchived: true })
  const [filter, setFilter] = useState<ProjectFilter>('active')
  const [createOpen, setCreateOpen] = useState(false)

  const { visibleProjects, counts } = useMemo(() => {
    const all = sortProjectsForGrid(summaries.data ?? [])
    const active = all.filter(isActiveProject)
    const archived = all.filter(isArchivedProject)
    const filtered =
      filter === 'active' ? active : filter === 'archived' ? archived : all
    return {
      visibleProjects: filtered,
      counts: {
        active: active.length,
        all: all.length,
        archived: archived.length,
      },
    }
  }, [filter, summaries.data])

  const hasAnyProjects = (summaries.data?.length ?? 0) > 0

  return (
    <div className="mx-auto flex h-full min-h-0 max-w-5xl flex-col gap-5">
      <PageHead
        eyebrow="Workspace"
        title="Projects"
        actions={(
          <div className="flex flex-wrap items-center gap-2">
            <div
              role="group"
              aria-label="Filter projects by status"
              className="inline-flex items-center rounded-lg border border-border bg-secondary/50 p-0.5"
            >
              {FILTER_OPTIONS.map((option) => {
                const selected = filter === option.id
                const count = counts[option.id]
                return (
                  <button
                    key={option.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setFilter(option.id)}
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                      selected
                        ? 'bg-card text-foreground shadow-xs'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    <span>{option.label}</span>
                    {hasAnyProjects ? (
                      <span className="font-mono text-[10px] lb-tabular text-muted-foreground">
                        {count}
                      </span>
                    ) : null}
                  </button>
                )
              })}
            </div>
            <Button variant="primary" onClick={() => setCreateOpen(true)}>
              <Plus aria-hidden className="size-3.5" />
              New project
            </Button>
          </div>
        )}
      />

      {summaries.isLoading && summaries.data === undefined ? (
        <Loading />
      ) : summaries.isError && summaries.data === undefined ? (
        <QueryError
          title="Could not load projects"
          error={summaries.error}
          onRetry={() => void summaries.refetch()}
        />
      ) : visibleProjects.length === 0 ? (
        hasAnyProjects ? (
          <EmptyState
            title={filter === 'archived' ? 'No archived projects' : 'No active projects'}
            hint={
              filter === 'archived'
                ? 'Completed and archived projects will appear here.'
                : 'Switch to All to see paused or archived projects, or start a new one.'
            }
            action={(
              <Button size="sm" variant="outline" onClick={() => setFilter('all')}>
                Show all projects
              </Button>
            )}
          />
        ) : (
          <EmptyState
            title="No projects yet"
            hint="Create a project to group related work, people, and context."
            action={(
              <Button size="sm" variant="primary" onClick={() => setCreateOpen(true)}>
                <Plus aria-hidden className="size-3.5" />
                New project
              </Button>
            )}
          />
        )
      ) : (
        <div
          aria-label="Projects grid"
          className="grid grid-cols-1 gap-4 pb-6 md:grid-cols-2 xl:grid-cols-3"
        >
          {visibleProjects.map((project) => (
            <ProjectCommandCard
              key={project.id}
              project={project}
              onOpenProject={() => navigate({ kind: 'project', id: project.id })}
              onOpenTask={(taskId) => openInspector({ kind: 'task', id: taskId })}
              onOpenPerson={(personId) => openInspector({ kind: 'person', id: personId })}
            />
          ))}
        </div>
      )}

      <ProjectCreateDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={(id) => navigate({ kind: 'project', id })}
      />
    </div>
  )
}

interface ProjectCommandCardProps {
  project: ProjectSummary
  onOpenProject: () => void
  onOpenTask: (taskId: string) => void
  onOpenPerson: (personId: string) => void
}

function ProjectCommandCard({
  project,
  onOpenProject,
  onOpenTask,
  onOpenPerson,
}: ProjectCommandCardProps): ReactNode {
  const color = getProjectColor(project.name)
  const now = new Date()
  const today = localDateString(now)
  const archived = project.archivedAt !== null
  const badgeStatus =
    archived && project.status.toLowerCase() === 'active'
      ? 'archived'
      : project.status.toLowerCase() !== 'active'
        ? project.status
        : null

  const nextTask = project.nextDueTask
  const nextDueDate = nextTask?.dueAt?.slice(0, 10) ?? null
  const nextDueOverdue = nextDueDate !== null && nextDueDate < today
  const nextDueLabel = nextTask?.dueAt ? formatShortDate(nextTask.dueAt, now) : null

  return (
    <article
      className={cn(
        'lb-card-elevated group relative flex min-w-0 flex-col overflow-hidden rounded-xl transition-all duration-150',
        'hover:-translate-y-0.5 hover:border-foreground/20 hover:shadow-md',
        archived && 'opacity-80',
      )}
    >
      <div
        aria-hidden
        className="h-[3px] w-full shrink-0 opacity-85 transition-opacity group-hover:opacity-100"
        style={{ backgroundColor: color.hex }}
      />

      <div className="flex flex-1 flex-col gap-3 p-4">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span aria-hidden className={cn('size-2.5 shrink-0 rounded-full', color.dot)} />
            <h2 className="min-w-0 truncate text-[15px] font-semibold tracking-tight text-foreground">
              <button
                type="button"
                onClick={onOpenProject}
                className="max-w-full truncate text-left focus:outline-none after:absolute after:inset-0 after:content-['']"
              >
                {project.name}
              </button>
            </h2>
          </div>
          {badgeStatus ? <StatusBadge status={badgeStatus} /> : null}
        </div>

        {project.summary ? (
          <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
            {project.summary}
          </p>
        ) : null}

        <div
          aria-label="Project pulse metrics"
          className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] lb-tabular text-muted-foreground"
        >
          <span className={cn(project.openTaskCount > 0 && 'font-medium text-foreground')}>
            {project.openTaskCount} active
          </span>
          <span aria-hidden className="text-border">
            ·
          </span>
          <span
            className={cn(
              project.waitingTaskCount > 0 && 'font-medium text-amber-700 dark:text-amber-400',
            )}
          >
            {project.waitingTaskCount} waiting
          </span>
          <span aria-hidden className="text-border">
            ·
          </span>
          <span title="Linked interactions in the last 14 days">
            {project.recentInteractionCount} recent
          </span>
        </div>

        {nextTask ? (
          <button
            type="button"
            onClick={() => onOpenTask(nextTask.id)}
            aria-label={`Inspect next task: ${nextTask.title}`}
            className="relative z-10 flex w-full items-center gap-1.5 rounded-lg border border-border/75 bg-secondary/45 px-2.5 py-1.5 text-left text-xs transition-colors hover:border-border hover:bg-secondary"
          >
            <span className="shrink-0 font-medium text-muted-foreground">Next:</span>
            <span className="min-w-0 flex-1 truncate text-foreground">{nextTask.title}</span>
            {nextDueLabel ? (
              <span
                className={cn(
                  'shrink-0 font-mono text-[11px] lb-tabular',
                  nextDueOverdue ? 'font-medium text-destructive' : 'text-muted-foreground',
                )}
              >
                · {nextDueLabel}
              </span>
            ) : null}
            <ArrowRight aria-hidden className="size-3 shrink-0 text-muted-foreground/70" />
          </button>
        ) : null}

        <div className="mt-auto flex items-center justify-between gap-2 border-t border-border/60 pt-2.5">
          {project.topPeople.length > 0 ? (
            <div className="relative z-10 flex items-center -space-x-1.5" aria-label="Key people">
              {project.topPeople.slice(0, 4).map((person) => (
                <button
                  key={person.id}
                  type="button"
                  title={person.name}
                  aria-label={`Inspect ${person.name}`}
                  onClick={() => onOpenPerson(person.id)}
                  className="rounded-full ring-2 ring-card transition-transform hover:z-20 hover:scale-105 focus-visible:z-20"
                >
                  <InitialsAvatar name={person.name} size="sm" />
                </button>
              ))}
            </div>
          ) : (
            <span className="text-[11px] text-muted-foreground/70">No people linked</span>
          )}
          <span
            title={`Last activity ${project.lastActivityAt.slice(0, 10)}`}
            className="shrink-0 font-mono text-[11px] lb-tabular text-muted-foreground"
          >
            {formatRelativeActivity(project.lastActivityAt, now)}
          </span>
        </div>
      </div>
    </article>
  )
}
