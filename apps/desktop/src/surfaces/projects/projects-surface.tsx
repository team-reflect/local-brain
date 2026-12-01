import { useMemo, useState, type ReactNode } from 'react'
import { Plus } from 'lucide-react'
import { localDateString, type ProjectSummary } from '@local-brain/core'
import { Button } from '../../components/button'
import { EmptyState } from '../../components/empty-state'
import { useInspector } from '../../components/inspector-sheet'
import { Loading } from '../../components/loading'
import { PageHead } from '../../components/page-head'
import { ProjectCreateDialog } from '../../components/project-create-dialog'
import { QueryError } from '../../components/query-error'
import { useProjectSummaries } from '../../lib/queries'
import { cn } from '../../lib/utils'
import { useRouter } from '../../routing/router'
import { ProjectCommandCard } from './project-command-card'

type ProjectFilter = 'active' | 'all' | 'archived'

const FILTER_OPTIONS: ReadonlyArray<{ id: ProjectFilter; label: string }> = [
  { id: 'active', label: 'Active' },
  { id: 'all', label: 'All' },
  { id: 'archived', label: 'Archived' },
]

const CLOSED_STATUSES = new Set(['archived', 'completed', 'cancelled'])

function isArchivedProject(project: ProjectSummary): boolean {
  return project.archivedAt !== null || CLOSED_STATUSES.has(project.status.toLowerCase())
}

function isActiveProject(project: ProjectSummary): boolean {
  return !isArchivedProject(project) && project.status.toLowerCase() !== 'paused'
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
    const filtered = filter === 'active' ? active : filter === 'archived' ? archived : all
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
  const now = new Date()
  const nowMs = now.getTime()
  const today = localDateString(now)
  const referenceYear = now.getFullYear()

  return (
    <div className="mx-auto flex h-full min-h-0 max-w-5xl flex-col gap-5">
      <PageHead
        eyebrow="Workspace"
        title="Projects"
        actions={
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
                      <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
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
        }
      />

      {summaries.isError && summaries.data !== undefined ? (
        <QueryError
          title="Could not refresh projects"
          error={summaries.error}
          onRetry={() => void summaries.refetch()}
        />
      ) : null}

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
            action={
              <Button size="sm" variant="outline" onClick={() => setFilter('all')}>
                Show all projects
              </Button>
            }
          />
        ) : (
          <EmptyState
            title="No projects yet"
            hint="Create a project to group related work, people, and context."
            action={
              <Button size="sm" variant="primary" onClick={() => setCreateOpen(true)}>
                <Plus aria-hidden className="size-3.5" />
                New project
              </Button>
            }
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
              nowMs={nowMs}
              today={today}
              referenceYear={referenceYear}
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
