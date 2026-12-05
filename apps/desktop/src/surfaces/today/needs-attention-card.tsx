import type { ReactNode } from 'react'
import { ArrowRight } from 'lucide-react'
import type { Task } from '@local-brain/core'
import { EmptyState } from '../../components/empty-state'
import { Loading } from '../../components/loading'
import { QueryError } from '../../components/query-error'
import { TaskCompletionControl } from '../../components/task-completion-control'
import { ProjectDotSlot } from '../../components/tasks'
import { formatRelativeDueDate, isTerminalTaskStatus } from '../../lib/task-utils'
import { sectionLabel } from '../../lib/ui'
import { cn } from '../../lib/utils'
import { DueDatePill } from './due-date-pill'

export interface NeedsAttentionCardProps {
  tasks: readonly Task[]
  totalCount: number
  hasAnyActiveTasks: boolean
  today: string
  projectNames: ReadonlyMap<string, string>
  completingIds?: ReadonlySet<string> | undefined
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
  const displayedActiveCount = props.tasks.filter((task) => !isTerminalTaskStatus(task.status)).length
  const hiddenActiveCount = props.totalCount - displayedActiveCount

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
                const isCompleting = Boolean(props.completingIds?.has(task.id))
                const isCompleted = task.status === 'done' || isCompleting
                const projectName = resolveProjectName(task, props.projectNames)
                const due = formatRelativeDueDate(task.dueAt, props.today, isCompleted && !isCompleting)
                return (
                  <li
                    key={task.id}
                    data-completing={isCompleting ? 'true' : undefined}
                    className={cn(
                      'group flex min-h-8 items-start gap-2 rounded-lg px-1.5 py-1 transition-colors hover:bg-foreground/[0.045]',
                      isCompleting && 'lb-row-completing-exit',
                    )}
                  >
                    <span className="pt-0.5">
                      <TaskCompletionControl
                        id={task.id}
                        title={task.title}
                        status={task.status}
                        updatedAt={task.updatedAt}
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
                        <span
                          className={cn(
                            'line-clamp-2 text-[13px] leading-snug line-through transition-[color,text-decoration-color,opacity] duration-[220ms] ease-[cubic-bezier(0.23,1,0.32,1)]',
                            isCompleted
                              ? 'text-muted-foreground decoration-current/70'
                              : 'text-foreground decoration-transparent',
                          )}
                        >
                          {task.title}
                        </span>
                      </span>
                      {due ? (
                        <span
                          className={cn(
                            'shrink-0 transition-opacity duration-200',
                            isCompleting && 'opacity-60',
                          )}
                        >
                          <DueDatePill label={due.label} tone={due.tone} />
                        </span>
                      ) : null}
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
          {hiddenActiveCount > 0 ? (
            <button
              type="button"
              onClick={props.onViewAll}
              className="mt-0.5 cursor-default select-none self-start px-1.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              +{hiddenActiveCount} more active {hiddenActiveCount === 1 ? 'task' : 'tasks'}
            </button>
          ) : null}
        </>
      )}
    </section>
  )
}
