import { useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, Plus } from 'lucide-react'
import type { Project } from '@local-brain/core'
import { getProjectColor } from '../lib/project-colors'
import { useProjects } from '../lib/queries'
import { cn } from '../lib/utils'
import type { Route } from '../routing/route'
import { useRouter } from '../routing/router'
import { ProjectCreateDialog } from './project-create-dialog'

export interface SidebarProjectsProps {
  route: Route
  /** Open task counts aligned with the Tasks row above. */
  openTaskCounts?: ReadonlyMap<string, number>
  /** Optional controlled expansion state (preserved when the parent hides the sidebar). */
  open?: boolean
  /** Called when the user toggles the projects disclosure in controlled mode. */
  onOpenChange?: (open: boolean) => void
}

export function SidebarProjects({
  route,
  openTaskCounts,
  open: controlledOpen,
  onOpenChange,
}: SidebarProjectsProps): ReactNode {
  const { navigate } = useRouter()
  const projects = useProjects()
  const [uncontrolledOpen, setUncontrolledOpen] = useState(true)
  const [createOpen, setCreateOpen] = useState(false)
  const open = controlledOpen ?? uncontrolledOpen
  const projectId = route.kind === 'project' ? route.id : undefined
  const hiddenProject = route.kind === 'project' &&
    (!open || !projects.data?.some((project) => project.id === projectId))
  const ExpandIcon = open ? ChevronDown : ChevronRight

  function toggleOpen(): void {
    const next = !open
    if (controlledOpen === undefined) {
      setUncontrolledOpen(next)
    }
    onOpenChange?.(next)
  }

  function openProject(project: Project): void {
    navigate({ kind: 'project', id: project.id })
  }

  return (
    <section aria-label="Projects" className="mt-4 flex flex-col gap-0.5">
      <div className="lb-projects-heading">
        <button
          type="button"
          onClick={() => navigate({ kind: 'projects' })}
          aria-current={route.kind === 'projects' ? 'page' : hiddenProject ? 'location' : undefined}
          className="px-2.5 text-xs font-semibold"
        >
          Projects
        </button>
        <button
          type="button"
          aria-label={open ? 'Collapse projects' : 'Expand projects'}
          aria-expanded={open}
          onClick={toggleOpen}
          className="size-7"
        >
          <ExpandIcon className="size-3.5" />
        </button>
        <button
          type="button"
          onClick={() => setCreateOpen(true)}
          aria-label="Create project"
          title="Create project"
          className="ml-auto size-7"
        >
          <Plus className="size-4" />
        </button>
      </div>

      {open ? (
        <div className="flex flex-col gap-0.5">
          {projects.isLoading ? (
            <div className="px-2.5 py-1.5 text-xs text-muted-foreground">Loading projects</div>
          ) : null}
          {projects.data?.map((project) => {
            const color = getProjectColor(project.name)
            const openCount = openTaskCounts?.get(project.id) ?? 0
            return (
              <button
                key={project.id}
                type="button"
                onClick={() => openProject(project)}
                aria-current={projectId === project.id ? 'page' : undefined}
                className="lb-sidebar-row lb-project-row"
              >
                <span
                  aria-hidden
                  className={cn('size-2 justify-self-center rounded-full', color.dot)}
                />
                <span className="truncate">{project.name}</span>
                {openCount > 0 ? (
                  <span
                    aria-label={`${openCount} open ${openCount === 1 ? 'task' : 'tasks'}`}
                    className="lb-sidebar-count"
                  >
                    {openCount}
                  </span>
                ) : null}
              </button>
            )
          })}
          {!projects.isLoading && projects.data?.length === 0 ? (
            <div className="px-2.5 py-1.5 text-xs text-muted-foreground">No projects yet</div>
          ) : null}
        </div>
      ) : null}

      <ProjectCreateDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={(id) => navigate({ kind: 'project', id })}
      />
    </section>
  )
}
