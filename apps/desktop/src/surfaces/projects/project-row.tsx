import type { ReactNode } from 'react'
import { ChevronRight, Circle } from 'lucide-react'
import type { ProjectSummary } from '@local-brain/core'
import { StatusBadge } from '../../components/badge'
import { InitialsAvatar } from '../../components/detail-fields'
import { ProjectFolder } from '../../components/project-folder'
import { TaskDate } from '../../components/tasks/task-date'
import { formatRelativeTimestamp } from '../../lib/date-format'
import { isArchivedProject, projectStatus } from '../../lib/project-status'
import { cn } from '../../lib/utils'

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
        'relative isolate grid grid-cols-[auto_minmax(0,1fr)_auto] min-h-[60px] items-center gap-x-3 gap-y-1.5 py-2.5',
        'before:absolute before:inset-x-0 before:top-0 before:left-9 before:h-[var(--hairline)] before:bg-border/75 first-of-type:before:hidden',
        'after:absolute after:-inset-x-3 after:inset-y-0 after:-z-10 after:rounded-2xl hover:after:bg-secondary/50',
        '@[560px]:grid-cols-[auto_minmax(0,1fr)_auto_auto]',
      )}
    >
      <ProjectFolder name={project.name} />
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <h3 className="min-w-0 text-base leading-5 font-semibold tracking-tight">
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
          <p className="mt-0.5 line-clamp-2 text-xs leading-4 break-words text-muted-foreground">
            {project.summary}
          </p>
        ) : null}
        {task ? (
          <button
            type="button"
            onClick={() => onOpenTask(task.id)}
            aria-label={`Inspect next task: ${task.title}`}
            title={task.title}
            className="relative mt-0.5 flex max-w-full items-center gap-1.5 rounded text-left text-xs leading-4.5 text-muted-foreground hover:text-primary"
          >
            <Circle aria-hidden size={13} className="shrink-0 text-muted-foreground/75" />
            <span className="truncate">{task.title}</span>
            {task.dueAt ? <TaskDate dueAt={task.dueAt} today={today} /> : null}
          </button>
        ) : null}
        <span className="sr-only">{activity}</span>
      </div>
      <div className="col-start-2 row-start-2 flex flex-wrap items-center gap-2 text-xs tabular-nums text-muted-foreground @[560px]:col-start-3 @[560px]:row-start-1 @[560px]:justify-end @[560px]:gap-4">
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
                <InitialsAvatar filled name={person.name} className="size-[26px] text-[11px]" />
              </button>
            ))}
          </div>
        ) : null}
        <span className="min-w-28 text-right">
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
