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
  activeSection: string
  route: Route
  /** Map of project id to open-task count, rendered as a quiet right-aligned pill. */
  openTaskCounts?: ReadonlyMap<string, number>
  /** Optional controlled expansion state (preserved when the parent hides the sidebar). */
  open?: boolean
  /** Called when the user toggles the projects disclosure in controlled mode. */
  onOpenChange?: (open: boolean) => void
}

export function SidebarProjects({
  activeSection,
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
  const active = activeSection === 'projects'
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
    <section aria-label="Projects" className="flex flex-col gap-1">
      <div className="flex items-center px-1.5 text-muted-foreground">
        <button
          type="button"
          onClick={() => navigate({ kind: 'projects' })}
          aria-current={route.kind === 'projects' ? 'page' : active ? 'location' : undefined}
          className={cn(
            'h-7 rounded-lg pl-1.5 text-[13px] font-semibold hover:text-foreground',
            route.kind === 'projects' && 'text-primary',
          )}
        >
          Projects
        </button>
        <button
          type="button"
          aria-label={open ? 'Collapse projects' : 'Expand projects'}
          aria-expanded={open}
          onClick={toggleOpen}
          className="inline-flex size-6 shrink-0 cursor-default select-none items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground"
        >
          <ExpandIcon className="size-3.5" />
        </button>
        <button
          type="button"
          onClick={() => setCreateOpen(true)}
          aria-label="Create project"
          title="Create project"
          className="ml-auto inline-flex size-7 shrink-0 cursor-default select-none items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.08] hover:text-foreground"
        >
          <Plus className="size-4" />
        </button>
      </div>

      {open ? (
        <div className="flex flex-col gap-0.5">
          {projects.isLoading ? (
            <div className="px-2 py-1.5 text-xs text-muted-foreground">Loading projects</div>
          ) : null}
          {projects.data?.map((project) => {
            const projectActive = route.kind === 'project' && route.id === project.id
            const color = getProjectColor(project.name)
            const openCount = openTaskCounts?.get(project.id) ?? 0
            return (
              <button
                key={project.id}
                type="button"
                onClick={() => openProject(project)}
                aria-current={projectActive ? 'page' : undefined}
                className={cn(
                  'lb-nav-row lb-project-row',
                  projectActive && 'lb-nav-active',
                )}
              >
                <span
                  aria-hidden
                  className={cn('mx-1.5 size-2 shrink-0 rounded-full', color.dot)}
                />
                <span className="min-w-0 flex-1 truncate">{project.name}</span>
                {openCount > 0 ? (
                  <span
                    aria-label={`${openCount} open ${openCount === 1 ? 'task' : 'tasks'}`}
                    className="text-[13px] font-normal text-muted-foreground tabular-nums"
                  >
                    {openCount}
                  </span>
                ) : null}
              </button>
            )
          })}
          {!projects.isLoading && projects.data?.length === 0 ? (
            <div className="px-2 py-1.5 text-xs text-muted-foreground">No projects yet</div>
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
