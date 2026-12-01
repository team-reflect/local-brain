import type { ReactNode } from 'react'
import { ArrowRight } from 'lucide-react'
import type { Task } from '@local-brain/core'
import { EmptyState } from '../../components/empty-state'
import { Loading } from '../../components/loading'
import { QueryError } from '../../components/query-error'
import { TaskCompletionControl } from '../../components/task-completion-control'
import { ProjectDotSlot } from '../../components/tasks'
import { formatRelativeDueDate } from '../../lib/task-utils'
import { sectionLabel } from '../../lib/ui'
import { DueDatePill } from './due-date-pill'

export interface NeedsAttentionCardProps {
  tasks: readonly Task[]
  totalCount: number
  hasAnyActiveTasks: boolean
  today: string
  projectNames: ReadonlyMap<string, string>
  isPending: boolean
  isError: boolean
  hasData: boolean
  error: unknown
  onRetry: () => void
  onOpenTask: (id: string) => void
  onViewAll: () => void
}

function resolveProjectName(task: Task, projectNames: ReadonlyMap<string, string>): string | null {
  return task.projectName ?? (task.projectId ? (projectNames.get(task.projectId) ?? null) : null)
}

/** High-signal active tasks card on the Today right-hand action rail. */
export function NeedsAttentionCard(props: NeedsAttentionCardProps): ReactNode {
  const hasAnyProject = props.tasks.some(
    (task) => resolveProjectName(task, props.projectNames) !== null,
  )

  return (
    <section
      aria-label="Needs attention"
      className="lb-card-elevated flex flex-col gap-2.5 rounded-xl p-4"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className={sectionLabel}>Needs attention</h2>
          {props.totalCount > 0 ? (
            <span className="lb-tabular select-none rounded-full border border-border/75 bg-secondary/75 px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground">
              {props.totalCount}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          onClick={props.onViewAll}
          className="inline-flex cursor-default select-none items-center gap-1 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          <span>View all</span>
          <ArrowRight aria-hidden className="size-3" />
        </button>
      </div>

      {props.isError && !props.hasData ? (
        <QueryError title="Could not load tasks" error={props.error} onRetry={props.onRetry} />
      ) : props.isPending ? (
        <Loading />
      ) : (
        <>
          {props.isError ? (
            <QueryError
              title="Could not refresh tasks"
              error={props.error}
              onRetry={props.onRetry}
            />
          ) : null}
          {props.tasks.length > 0 ? (
            <ul className="flex flex-col gap-0.5">
              {props.tasks.map((task) => {
                const projectName = resolveProjectName(task, props.projectNames)
                const due = formatRelativeDueDate(task.dueAt, props.today, task.status === 'done')
                return (
                  <li
                    key={task.id}
                    className="group flex min-h-8 items-start gap-2 rounded-lg px-1.5 py-1 transition-colors hover:bg-foreground/[0.045]"
                  >
                    <span className="pt-0.5">
                      <TaskCompletionControl
                        id={task.id}
                        title={task.title}
                        status={task.status}
                      />
                    </span>
                    <button
                      type="button"
                      onClick={() => props.onOpenTask(task.id)}
                      className="flex min-w-0 flex-1 cursor-default select-none items-start justify-between gap-2 text-left focus-visible:outline-none"
                    >
                      <span className="flex min-w-0 items-start gap-1.5">
                        <ProjectDotSlot
                          projectName={projectName}
                          reserveSlot={hasAnyProject}
                          className="mt-[6px]"
                        />
                        <span className="line-clamp-2 text-[13px] leading-snug text-foreground">
                          {task.title}
                        </span>
                      </span>
                      {due ? <DueDatePill label={due.label} tone={due.tone} /> : null}
                    </button>
                  </li>
                )
              })}
            </ul>
          ) : !props.hasAnyActiveTasks ? (
            <EmptyState title="No active tasks" hint="Enjoy the calm." />
          ) : (
            <p className="px-1 py-1 text-xs text-muted-foreground">
              All clear — remaining tasks are in Waiting.
            </p>
          )}
          {props.totalCount > props.tasks.length ? (
            <button
              type="button"
              onClick={props.onViewAll}
              className="mt-0.5 cursor-default select-none self-start px-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              +{props.totalCount - props.tasks.length} more active{' '}
              {props.totalCount - props.tasks.length === 1 ? 'task' : 'tasks'}
            </button>
          ) : null}
        </>
      )}
    </section>
  )
}
