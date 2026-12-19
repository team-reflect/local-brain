import type { ReactNode } from 'react'
import { X } from 'lucide-react'
import { localDateString } from '@local-brain/core'
import { getProjectColor } from '../../lib/project-colors'
import { formatRelativeDueDate, isTerminalTaskStatus } from '../../lib/task-utils'
import { cn } from '../../lib/utils'
import { useRouter } from '../../routing/router'
import { StatusBadge } from '../badge'
import { TaskCompletionControl } from '../task-completion-control'

export interface TaskListItem {
  id: string
  title: string
  status: string
  updatedAt?: string | null
  dueAt?: string | null
  scheduledFor?: string | null
  projectName?: string | null
}

interface TaskListProps<T extends TaskListItem> {
  showProjectLabel?: boolean
  tasks: readonly T[]
  completingIds?: ReadonlySet<string> | undefined
  completingStatuses?: ReadonlyMap<string, string> | undefined
  exitOnComplete?: boolean | undefined
  onOpen?: (task: T) => void
  onUnlink?: (task: T) => void
}

function TaskMetadata({
  task,
  today,
  dimmed = false,
  preserveActive = false,
  preCompletionStatus,
}: {
  task: TaskListItem
  today: string
  dimmed?: boolean
  preserveActive?: boolean
  preCompletionStatus?: string | undefined
}): ReactNode {
  const completed = isTerminalTaskStatus(task.status) && !preserveActive
  const due = formatRelativeDueDate(task.dueAt, today, completed)
  const scheduledDate = task.scheduledFor?.slice(0, 10) ?? null
  const displayedStatus = preserveActive && preCompletionStatus ? preCompletionStatus : task.status
  const showStatusBadge =
    displayedStatus !== 'open' && !(preserveActive && isTerminalTaskStatus(displayedStatus))

  return (
    <span
      className={cn(
        'flex shrink-0 items-center gap-2 transition-opacity duration-200',
        dimmed && 'opacity-60',
      )}
    >
      {due ? (
        <span
          className={cn(
            'tabular-nums font-mono text-[11px]',
            due.tone === 'danger'
              ? 'font-medium text-destructive'
              : due.tone === 'warning'
                ? 'font-medium text-amber-700 dark:text-amber-300'
                : 'text-muted-foreground',
          )}
        >
          {due.label}
        </span>
      ) : scheduledDate ? (
        <span className="tabular-nums font-mono text-[11px] text-muted-foreground">
          Scheduled {scheduledDate}
        </span>
      ) : null}
      {showStatusBadge ? <StatusBadge status={displayedStatus} /> : null}
    </span>
  )
}

/** Fixed-width project dot slot that keeps task titles aligned across mixed lists. */
export function ProjectDotSlot({
  projectName,
  reserveSlot,
  className,
}: {
  projectName: string | null | undefined
  reserveSlot: boolean
  className?: string
}): ReactNode {
  if (!reserveSlot) return null
  if (!projectName) {
    return (
      <span
        aria-hidden
        data-project-dot-spacer=""
        className={cn('size-1.5 shrink-0', className)}
      />
    )
  }
  const color = getProjectColor(projectName)
  return (
    <span
      aria-hidden
      title={projectName}
      className={cn('size-1.5 shrink-0 rounded-full', color.dot, className)}
    />
  )
}

/** Compact actionable task rows shared by Today and linked-record sections. */
export function TaskList<T extends TaskListItem>({
  tasks,
  showProjectLabel = false,
  completingIds,
  completingStatuses,
  exitOnComplete = false,
  onOpen,
  onUnlink,
}: TaskListProps<T>): ReactNode {
  const { navigate } = useRouter()
  const today = localDateString()
  const hasAnyProject = tasks.some((task) => Boolean(task.projectName))

  return (
    <ul className="flex flex-col gap-0.5">
      {tasks.map((task) => {
        const isCompleting = Boolean(completingIds?.has(task.id))
        const completed = isTerminalTaskStatus(task.status) || isCompleting

        return (
          <li
            key={task.id}
            data-completing={isCompleting ? 'true' : undefined}
            className={cn(
              'group flex min-h-8 items-center gap-2 rounded-md px-2.5 transition-colors hover:bg-secondary/60',
              showProjectLabel && 'min-h-12 px-0',
              isCompleting && (exitOnComplete ? 'lb-row-completing-exit' : 'lb-row-completing-wash'),
            )}
          >
            <TaskCompletionControl
              id={task.id}
              title={task.title}
              status={task.status}
              updatedAt={task.updatedAt ?? undefined}
            />
            <button
              type="button"
              onClick={() => {
                if (onOpen) {
                  onOpen(task)
                  return
                }
                navigate({ kind: 'task', id: task.id })
              }}
              className="flex min-w-0 flex-1 items-center justify-between gap-3 py-1.5 text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <span className={cn('flex min-w-0', showProjectLabel ? 'flex-col gap-0.5' : 'items-center gap-2')}>
                {!showProjectLabel ? <ProjectDotSlot projectName={task.projectName} reserveSlot={hasAnyProject} /> : null}
                <span
                  data-completed={completed ? 'true' : 'false'}
                  className={cn(
                    'lb-task-title-strike inline-block max-w-full truncate align-bottom text-foreground',
                    completed && 'text-muted-foreground',
                  )}
                >
                  {task.title}
                </span>
                {showProjectLabel && task.projectName ? (
                  <span className="flex min-w-0 items-center gap-1.5 text-[13px] text-muted-foreground">
                    <ProjectDotSlot projectName={task.projectName} reserveSlot />
                    <span className="truncate">{task.projectName}</span>
                  </span>
                ) : null}
              </span>
              <TaskMetadata
                task={task}
                today={today}
                dimmed={isCompleting}
                preserveActive={isCompleting && exitOnComplete}
                preCompletionStatus={completingStatuses?.get(task.id)}
              />
            </button>
            {onUnlink ? (
              <button
                type="button"
                onClick={() => onUnlink(task)}
                aria-label={`Unlink ${task.title}`}
                title="Unlink"
                className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-colors hover:text-destructive focus:opacity-100 group-hover:opacity-100"
              >
                <X aria-hidden className="size-3.5" />
              </button>
            ) : null}
          </li>
        )
      })}
    </ul>
  )
}
