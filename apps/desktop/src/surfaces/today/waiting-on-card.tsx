import type { ReactNode } from 'react'
import { ArrowRight, Clock } from 'lucide-react'
import type { Task } from '@local-brain/core'
import { getProjectColor } from '../../lib/project-colors'
import { formatRelativeDueDate, formatRelativeTimestamp } from '../../lib/task-utils'
import { sectionLabel } from '../../lib/ui'
import { cn } from '../../lib/utils'
import { DueDatePill } from './due-date-pill'

export interface WaitingOnCardProps {
  tasks: readonly Task[]
  totalCount: number
  today: string
  projectNames: ReadonlyMap<string, string>
  onOpenTask: (id: string) => void
  onViewAll: () => void
}

function resolveProjectName(task: Task, projectNames: ReadonlyMap<string, string>): string | null {
  return task.projectName ?? (task.projectId ? (projectNames.get(task.projectId) ?? null) : null)
}

/** Waiting/blocked tasks card on the Today right-hand action rail. */
export function WaitingOnCard(props: WaitingOnCardProps): ReactNode {
  return (
    <section
      aria-label="Waiting on"
      className="lb-card-elevated flex flex-col gap-2 rounded-xl p-4"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Clock aria-hidden className="size-3.5 text-amber-600 dark:text-amber-400" />
          <h2 className={sectionLabel}>Waiting on</h2>
          {props.totalCount > 0 ? (
            <span className="tabular-nums rounded-full bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] leading-none text-amber-700 dark:text-amber-300">
              {props.totalCount}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          onClick={props.onViewAll}
          className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          <span>View all</span>
          <ArrowRight aria-hidden className="size-3" />
        </button>
      </div>

      {props.tasks.length === 0 ? (
        <p className="text-xs text-muted-foreground">Nothing waiting right now.</p>
      ) : (
        <ul className="flex flex-col gap-0.5">
          {props.tasks.map((task) => {
            const projectName = resolveProjectName(task, props.projectNames)
            const projectColor = projectName ? getProjectColor(projectName) : null
            const due = formatRelativeDueDate(task.dueAt, props.today)
            return (
              <li key={task.id}>
                <button
                  type="button"
                  onClick={() => props.onOpenTask(task.id)}
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-1.5 py-1.5 text-left transition-colors hover:bg-secondary/60"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Clock aria-hidden className="size-3 shrink-0 text-muted-foreground/80" />
                    {projectColor && projectName ? (
                      <span
                        aria-hidden
                        title={projectName}
                        className={cn('size-1.5 shrink-0 rounded-full', projectColor.dot)}
                      />
                    ) : null}
                    <span className="truncate text-[13px] text-foreground">{task.title}</span>
                  </span>
                  {due ? (
                    <DueDatePill label={due.label} tone={due.tone} />
                  ) : (
                    <span className="tabular-nums shrink-0 font-mono text-[10.5px] text-muted-foreground">
                      {formatRelativeTimestamp(task.updatedAt)}
                    </span>
                  )}
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
