import type { ReactNode } from 'react'
import { ArrowRight, Clock } from 'lucide-react'
import type { Task, TaskAssignee } from '@local-brain/core'
import { TaskDate, TaskProjectLabel } from '../../components/tasks'
import { formatRelativeTimestamp } from '../../lib/date-format'
import { TaskAssigneeAvatar } from './task-assignee-avatar'

export interface WaitingOnCardProps {
  tasks: readonly Task[]
  assigneesByTask: ReadonlyMap<string, readonly TaskAssignee[]>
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
      className="flex flex-col gap-2"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <h2>Waiting on</h2>
          {props.totalCount > 0 ? (
            <span className="lb-tabular select-none rounded-full border border-amber-500/30 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] leading-none text-amber-700 dark:border-amber-400/25 dark:text-amber-300">
              {props.totalCount}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          onClick={props.onViewAll}
          className="inline-flex cursor-default select-none items-center gap-1 text-xs font-medium text-primary transition-colors hover:text-foreground"
        >
          <span>View all</span>
          <ArrowRight aria-hidden className="size-3" />
        </button>
      </div>

      {props.tasks.length === 0 ? (
        <p className="text-xs text-muted-foreground">Nothing waiting right now.</p>
      ) : (
        <ul className="flex flex-col divide-y divide-border/75">
          {props.tasks.map((task) => {
            const projectName = resolveProjectName(task, props.projectNames)
            const people = props.assigneesByTask.get(task.id)
            return (
              <li key={task.id}>
                <button
                  type="button"
                  onClick={() => props.onOpenTask(task.id)}
                  className="flex w-full cursor-default select-none items-center justify-between gap-2 rounded-lg py-2 text-left transition-colors hover:bg-foreground/[0.045]"
                >
                  {!people?.length ? (
                    <span className="grid size-7 shrink-0 place-items-center rounded-full bg-secondary">
                      <Clock aria-hidden className="size-4 text-muted-foreground" />
                    </span>
                  ) : null}
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="text-sm font-medium leading-snug text-balance [overflow-wrap:anywhere]">{task.title}</span>
                    {projectName ? <TaskProjectLabel name={projectName} /> : null}
                  </span>
                  {people ? <TaskAssigneeAvatar people={people} /> : null}
                  <TaskDate
                    dueAt={task.dueAt}
                    today={props.today}
                    fallback={
                      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                        {formatRelativeTimestamp(task.updatedAt)}
                      </span>
                    }
                  />
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
