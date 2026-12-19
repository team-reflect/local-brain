import type { ReactNode } from 'react'
import { ChevronRight, Circle } from 'lucide-react'
import type { ProjectSummary } from '@local-brain/core'
import { StatusBadge } from '../../components/badge'
import { InitialsAvatar } from '../../components/detail-fields'
import { formatRelativeTimestamp } from '../../lib/date-format'
import { cn } from '../../lib/utils'
import { ProjectFolder } from './project-folder'
import { isArchivedProject, projectStatus } from './project-status'
import { ProjectTaskDate } from './project-task-date'

/** A project opens as a page. The next task and contacts have independent inspector targets. */
export function ProjectRow({
  project,
  nowMs,
  today,
  onOpenProject,
  onOpenTask,
  onOpenPerson,
}: {
  project: ProjectSummary
  nowMs: number
  today: string
  onOpenProject: () => void
  onOpenTask: (taskId: string) => void
  onOpenPerson: (personId: string) => void
}): ReactNode {
  const task = project.nextDueTask
  const status = projectStatus(project)
  const closed = isArchivedProject(project)
  const open = project.openTaskCount + project.waitingTaskCount
  const updated = formatRelativeTimestamp(project.lastActivityAt, nowMs)
  const recent = `${project.recentInteractionCount} recent interaction${project.recentInteractionCount === 1 ? '' : 's'}`
  const activity = `Updated ${updated} · ${recent} in the last 14 days`

  return (
    <article
      className={cn(
        'relative isolate grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 py-4',
        'before:absolute before:inset-x-0 before:top-0 before:left-[61px] before:h-[var(--hairline)] before:bg-border/75 first-of-type:before:hidden',
        'after:absolute after:-inset-x-3 after:inset-y-0 after:-z-10 after:rounded-2xl hover:after:bg-secondary/50',
        '@[560px]:grid-cols-[auto_minmax(0,1fr)_auto_auto] @[560px]:gap-x-[17px] @[560px]:before:left-[66px]',
      )}
    >
      <div className="self-start">
        <ProjectFolder name={project.name} />
      </div>
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <h3 className="min-w-0 text-[17px] leading-6 font-semibold tracking-tight">
            <button
              type="button"
              title={`${project.name} · ${activity}`}
              onClick={onOpenProject}
              className="block max-w-full text-left [overflow-wrap:anywhere] after:absolute after:inset-0 after:rounded-xl hover:text-primary focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-ring"
            >
              {project.name}
            </button>
          </h3>
          {status !== 'Active' && (!closed || open > 0) ? <StatusBadge status={status} /> : null}
        </div>
        {project.summary ? (
          <p className="mt-1 line-clamp-2 text-[14.5px] leading-5 break-words text-muted-foreground">
            {project.summary}
          </p>
        ) : null}
        {task ? (
          <button
            type="button"
            onClick={() => onOpenTask(task.id)}
            aria-label={`Inspect next task: ${task.title}`}
            title={task.title}
            className="relative mt-2.5 flex max-w-full items-center gap-2 rounded text-left text-sm font-medium tracking-[-.01em] hover:text-primary"
          >
            <Circle aria-hidden size={15} className="shrink-0 text-muted-foreground/75" />
            <span className="truncate">{task.title}</span>
            {task.dueAt ? <ProjectTaskDate dueAt={task.dueAt} today={today} /> : null}
          </button>
        ) : null}
        <span className="sr-only">{activity}</span>
      </div>
      <div className="col-start-2 row-start-2 flex flex-wrap items-center gap-2.5 text-[13px] tabular-nums text-muted-foreground @[560px]:col-start-3 @[560px]:row-start-1 @[560px]:flex-col @[560px]:items-end @[560px]:px-2">
        {project.topPeople.length > 0 ? (
          <div className="flex -space-x-[5px]">
            {project.topPeople.map((person) => (
              <button
                type="button"
                key={person.id}
                title={person.name}
                aria-label={`Inspect ${person.name}`}
                onClick={() => onOpenPerson(person.id)}
                className="relative flex rounded-full ring-2 ring-background hover:z-10 focus-visible:z-10"
              >
                <InitialsAvatar filled name={person.name} className="size-7 text-[10px]" />
              </button>
            ))}
          </div>
        ) : null}
        <span>
          {closed && open === 0 ? status : <span>{open} open</span>}
          {project.waitingTaskCount > 0 ? (
            <>
              {' '}
              · <span>{project.waitingTaskCount} waiting</span>
            </>
          ) : null}
        </span>
      </div>
      <ChevronRight
        aria-hidden
        size={18}
        className="col-start-3 row-start-1 text-muted-foreground @[560px]:col-start-4"
      />
    </article>
  )
}
