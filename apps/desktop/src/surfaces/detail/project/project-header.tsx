import type { ReactNode } from 'react'
import { CalendarDays } from 'lucide-react'
import type { Project } from '@local-brain/core'
import { ProjectFolder } from '../../../components/project-folder'
import { WorkspaceToolbar } from '../../../components/workspace-toolbar'
import { formatShortDate, isoDatePrefix } from '../../../lib/date-format'
import { useRouter } from '../../../routing/router'
import { isArchivedProject, projectStatus } from '../../projects/project-status'

/** Keep project identity and task creation in the toolbar, with the brief in the workspace. */
export function ProjectHeader({
  project,
  inInspector,
  onAddTask,
}: {
  project: Project
  inInspector: boolean
  onAddTask: () => void
}): ReactNode {
  const { navigate } = useRouter()
  const status = projectStatus(project)
  const dates = [
    { label: 'Target', date: project.targetDate },
    { label: 'Started', date: project.startedOn },
    { label: 'Completed', date: project.completedOn },
  ].filter((item): item is { label: string; date: string } => Boolean(item.date))
  return (
    <>
      <WorkspaceToolbar
        leading={<ProjectFolder name={project.name} className="size-7" />}
        title={project.name}
        subtitle={
          inInspector ? null : (
            <button
              type="button"
              className="pointer-events-auto hover:text-primary"
              onClick={() => navigate({ kind: 'projects' })}
            >
              Projects
            </button>
          )
        }
        {...(isArchivedProject(project) ? {} : { onAdd: onAddTask, addLabel: 'Add task' })}
      />
      <header className="border-b border-border/60 pb-4">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-2">
            <span
              aria-hidden
              className={
                status === 'Active'
                  ? 'size-2 rounded-full bg-emerald-600 dark:bg-emerald-400'
                  : 'size-2 rounded-full bg-muted-foreground'
              }
            />
            {status}
          </span>
          {dates.map(({ label, date }, index) => (
            <span className="inline-flex items-center gap-2" key={label}>
              <span aria-hidden>·</span>
              {index === 0 ? <CalendarDays aria-hidden size={14} /> : null}
              <span>
                {label}{' '}
                <time title={date} dateTime={date}>
                  {formatShortDate(isoDatePrefix(date) ?? date)}
                </time>
              </span>
            </span>
          ))}
          {project.kind ? (
            <span>
              <span aria-hidden>·</span> {project.kind}
            </span>
          ) : null}
        </div>
        {project.summary ? (
          <p className="mt-2 text-base leading-normal tracking-[-.016em] [overflow-wrap:anywhere]">
            {project.summary}
          </p>
        ) : null}
      </header>
    </>
  )
}
