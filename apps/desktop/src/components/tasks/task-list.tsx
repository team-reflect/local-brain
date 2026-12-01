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
  dueAt?: string | null
  scheduledFor?: string | null
  projectName?: string | null
}

interface TaskListProps<T extends TaskListItem> {
  tasks: readonly T[]
  onOpen?: (task: T) => void
  onUnlink?: (task: T) => void
}

function TaskMetadata({ task, today }: { task: TaskListItem; today: string }): ReactNode {
  const completed = isTerminalTaskStatus(task.status)
  const due = formatRelativeDueDate(task.dueAt, today, completed)
  const scheduledDate = task.scheduledFor?.slice(0, 10) ?? null

  return (
    <span className="flex shrink-0 items-center gap-2">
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
      {task.status !== 'open' ? <StatusBadge status={task.status} /> : null}
    </span>
  )
}

/** Compact actionable task rows shared by Today and linked-record sections. */
export function TaskList<T extends TaskListItem>({
  tasks,
  onOpen,
  onUnlink,
}: TaskListProps<T>): ReactNode {
  const { navigate } = useRouter()
  const today = localDateString()

  return (
    <ul className="flex flex-col gap-0.5">
      {tasks.map((task) => {
        const completed = isTerminalTaskStatus(task.status)
        const projectColor = task.projectName ? getProjectColor(task.projectName) : null

        return (
          <li
            key={task.id}
            className="group flex min-h-8 items-center gap-2 rounded-md px-2.5 transition-colors hover:bg-secondary/60"
          >
            <TaskCompletionControl id={task.id} title={task.title} status={task.status} />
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
              <span className="flex min-w-0 items-center gap-2">
                {projectColor && task.projectName ? (
                  <span
                    aria-hidden
                    title={task.projectName}
                    className={cn('size-1.5 shrink-0 rounded-full', projectColor.dot)}
                  />
                ) : null}
                <span
                  className={cn(
                    'truncate text-foreground',
                    completed && 'text-muted-foreground line-through',
                  )}
                >
                  {task.title}
                </span>
              </span>
              <TaskMetadata task={task} today={today} />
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
