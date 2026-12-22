import { useMemo, useState, type ReactNode } from 'react'
import { Plus } from 'lucide-react'
import { localDateString, type ProjectSummary } from '@local-brain/core'
import { Button } from '../../components/button'
import { EmptyState } from '../../components/empty-state'
import { useInspector } from '../../components/inspector-sheet'
import { Loading } from '../../components/loading'
import { WorkspaceToolbar } from '../../components/workspace-toolbar'
import { ProjectCreateDialog } from '../../components/project-create-dialog'
import { QueryError } from '../../components/query-error'
import { useProjectSummaries } from '../../lib/queries'
import { SegmentedTrack } from '../../components/segmented-track'
import { isArchivedProject } from '../../lib/project-status'
import { cn } from '../../lib/utils'
import { useRouter } from '../../routing/router'
import { groupProjectsByActivity } from './project-groups'
import { ProjectRow } from './project-row'

type ProjectFilter = 'active' | 'all' | 'archived'

const FILTER_OPTIONS: ReadonlyArray<{ id: ProjectFilter; label: string }> = [
  { id: 'active', label: 'Active' },
  { id: 'all', label: 'All' },
  { id: 'archived', label: 'Archived' },
]

function isActiveProject(project: ProjectSummary): boolean {
  return !isArchivedProject(project) && project.status.toLowerCase() !== 'paused'
}

/** Browse recent projects while keeping task and person inspectors in reach. */
export function ProjectsSurface(): ReactNode {
  const { navigate } = useRouter()
  const { openInspector } = useInspector()
  const summaries = useProjectSummaries({ includeArchived: true })
  const [filter, setFilter] = useState<ProjectFilter>('active')
  const [createOpen, setCreateOpen] = useState(false)

  const { visibleProjects, counts } = useMemo(() => {
    const all = summaries.data ?? []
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

  return (
    <div className="@container mx-auto flex max-w-5xl flex-col gap-section">
      <WorkspaceToolbar
        title="Projects"
        onAdd={() => setCreateOpen(true)}
        addLabel="New project"
        controls={
          <SegmentedTrack label="Filter projects by status">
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
                    'lb-segmented-item inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium',
                    selected
                      ? 'lb-segmented-item-active'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  <span>{option.label}</span>
                  {hasAnyProjects ? (
                    <span className="text-[11px] tabular-nums text-muted-foreground">{count}</span>
                  ) : null}
                </button>
              )
            })}
          </SegmentedTrack>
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
        <div className="flex flex-col gap-section pb-section">
          {Array.from(groupProjectsByActivity(visibleProjects, now), ([label, projects]) => (
            <section key={label} aria-label={label}>
              <h2 className="flex min-h-8 items-center gap-2 text-lg font-semibold tracking-tight">
                {label}
                <span className="text-xs font-normal text-muted-foreground tabular-nums">{projects.length}</span>
              </h2>
              {projects.map((project) => (
                <ProjectRow
                  key={project.id}
                  project={project}
                  nowMs={nowMs}
                  today={today}
                  onOpenProject={() => navigate({ kind: 'project', id: project.id })}
                  onOpenTask={(taskId) => openInspector({ kind: 'task', id: taskId })}
                  onOpenPerson={(personId) => openInspector({ kind: 'person', id: personId })}
                />
              ))}
            </section>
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
