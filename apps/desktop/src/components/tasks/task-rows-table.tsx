import type { ReactNode } from 'react'
import {
  Archive,
  CalendarPlus,
  CircleCheck,
  Clock,
  MoreHorizontal,
  XCircle,
} from 'lucide-react'
import type { Task, TaskStatus } from '@local-brain/core'
import { activateRowFromKeyboard } from '../../lib/keyboard-row'
import { getProjectColor } from '../../lib/project-colors'
import { formatRelativeDueDate, isTerminalTaskStatus } from '../../lib/task-utils'
import { sectionLabel } from '../../lib/ui'
import { cn } from '../../lib/utils'
import { StatusBadge } from '../badge'
import { Button } from '../button'
import { TaskCompletionControl } from '../task-completion-control'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu'

const INLINE_STATUS_ACTIONS: ReadonlyArray<{ status: TaskStatus; label: string }> = [
  { status: 'open', label: 'Mark open' },
  { status: 'in_progress', label: 'Mark in progress' },
  { status: 'waiting', label: 'Mark waiting' },
  { status: 'blocked', label: 'Mark blocked' },
  { status: 'cancelled', label: 'Cancel task' },
]

/** Props for the structured Tasks table used across Active buckets and flat views. */
export interface TaskRowsTableProps {
  tasks: readonly Task[]
  today: string
  projectNamesById: ReadonlyMap<string, string>
  showStatusColumn: boolean
  dateColumnMode: 'due' | 'updated'
  actionPending: boolean
  onOpenTask: (task: Task) => void
  onSnooze: (task: Task) => void
  onSetStatus: (id: string, status: TaskStatus) => void
  onArchive: (id: string) => void
}

function firstLinePreview(description: string | null | undefined): string | null {
  if (!description) return null
  const firstLine = description.trim().split(/\r?\n/)[0]?.trim() ?? ''
  return firstLine.length > 0 ? firstLine : null
}

/** High-signal Tasks table with Project color pills, relative due dates, and hover triage actions. */
export function TaskRowsTable({
  tasks,
  today,
  projectNamesById,
  showStatusColumn,
  dateColumnMode,
  actionPending,
  onOpenTask,
  onSnooze,
  onSetStatus,
  onArchive,
}: TaskRowsTableProps): ReactNode {
  return (
    <table className="w-full table-fixed border-collapse text-sm">
      <thead>
        <tr className="border-b border-border/80 bg-secondary/25 text-left">
          <th className="w-10 py-2 pr-0 pl-3" aria-label="Complete" />
          <th className={cn('px-3 py-2', sectionLabel)}>Task</th>
          <th className={cn('w-36 px-3 py-2', sectionLabel)}>Project</th>
          {showStatusColumn ? (
            <th className={cn('w-28 px-3 py-2', sectionLabel)}>Status</th>
          ) : null}
          <th className={cn('w-32 px-3 py-2', sectionLabel)}>
            {dateColumnMode === 'updated' ? 'Updated' : 'Due'}
          </th>
          <th className="w-28 px-3 py-2 text-right" aria-label="Actions" />
        </tr>
      </thead>
      <tbody>
        {tasks.map((task) => {
          const isTerminal = isTerminalTaskStatus(task.status)
          const projectName =
            task.projectName ??
            (task.projectId ? (projectNamesById.get(task.projectId) ?? null) : null)
          const projectColor = projectName ? getProjectColor(projectName) : null
          const notePreview = firstLinePreview(task.description)
          const due = formatRelativeDueDate(task.dueAt, today, isTerminal)

          return (
            <tr
              key={task.id}
              tabIndex={0}
              onClick={() => onOpenTask(task)}
              onKeyDown={(event) => activateRowFromKeyboard(event, () => onOpenTask(task))}
              className="group cursor-pointer border-b border-border/60 transition-colors last:border-b-0 hover:bg-secondary/45 focus-visible:bg-secondary/45"
            >
              <td
                className="w-10 py-2.5 pr-0 pl-3 align-middle"
                onClick={(event) => event.stopPropagation()}
              >
                <TaskCompletionControl id={task.id} title={task.title} status={task.status} />
              </td>

              <td className="min-w-0 px-3 py-2.5 align-middle">
                <div className="flex min-w-0 flex-col">
                  <span
                    className={cn(
                      'truncate font-medium text-foreground',
                      isTerminal && 'font-normal text-muted-foreground line-through',
                    )}
                  >
                    {task.title}
                  </span>
                  {notePreview ? (
                    <span className="mt-0.5 truncate text-xs text-muted-foreground">
                      {notePreview}
                    </span>
                  ) : null}
                </div>
              </td>

              <td className="w-36 px-3 py-2.5 align-middle">
                {projectName && projectColor ? (
                  <span
                    className={cn(
                      'inline-flex max-w-32 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium leading-tight',
                      projectColor.badge,
                    )}
                  >
                    <span
                      aria-hidden
                      className={cn('size-1.5 shrink-0 rounded-full', projectColor.dot)}
                    />
                    <span className="truncate">{projectName}</span>
                  </span>
                ) : (
                  <span className="text-xs text-muted-foreground/40">—</span>
                )}
              </td>

              {showStatusColumn ? (
                <td className="w-28 px-3 py-2.5 align-middle">
                  <StatusBadge status={task.status} />
                </td>
              ) : null}

              <td className="w-32 px-3 py-2.5 align-middle">
                {dateColumnMode === 'updated' ? (
                  <span className="tabular-nums font-mono text-[11px] text-muted-foreground">
                    {task.updatedAt.slice(0, 10)}
                  </span>
                ) : due ? (
                  <span
                    className={cn(
                      'tabular-nums font-mono text-[11px] whitespace-nowrap',
                      due.tone === 'danger'
                        ? 'font-medium text-destructive'
                        : due.tone === 'warning'
                          ? 'font-medium text-amber-700 dark:text-amber-300'
                          : due.tone === 'soon'
                            ? 'text-foreground'
                            : 'text-muted-foreground',
                    )}
                  >
                    {due.label}
                  </span>
                ) : (
                  <span className="text-xs text-muted-foreground/40">—</span>
                )}
              </td>

              <td
                className="w-28 px-3 py-2.5 text-right align-middle"
                onClick={(event) => event.stopPropagation()}
              >
                <div className="flex items-center justify-end gap-0.5 opacity-60 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                  {!isTerminal ? (
                    <>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 gap-1 px-1.5 font-mono text-[11px] text-muted-foreground hover:text-foreground"
                        aria-label={`Snooze ${task.title} +7d`}
                        title="Snooze +7d"
                        disabled={actionPending}
                        onClick={() => onSnooze(task)}
                      >
                        <CalendarPlus aria-hidden className="size-3.5" />
                        <span className="hidden sm:inline">+7d</span>
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="size-7 px-0 text-muted-foreground hover:text-destructive"
                        aria-label={`Cancel ${task.title}`}
                        title="Cancel task"
                        disabled={actionPending}
                        onClick={() => onSetStatus(task.id, 'cancelled')}
                      >
                        <XCircle aria-hidden className="size-3.5" />
                      </Button>
                    </>
                  ) : null}

                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="size-7 px-0 text-muted-foreground hover:text-foreground"
                        aria-label={`Actions for ${task.title}`}
                      >
                        <MoreHorizontal aria-hidden className="size-4" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-44">
                      {!isTerminal ? (
                        <DropdownMenuItem onSelect={() => onSnooze(task)}>
                          <CalendarPlus aria-hidden />
                          Snooze +7d
                        </DropdownMenuItem>
                      ) : null}
                      {INLINE_STATUS_ACTIONS.filter((action) => action.status !== task.status).map(
                        (action) => (
                          <DropdownMenuItem
                            key={action.status}
                            onSelect={() => onSetStatus(task.id, action.status)}
                          >
                            {action.status === 'cancelled' ? (
                              <XCircle aria-hidden />
                            ) : action.status === 'waiting' || action.status === 'blocked' ? (
                              <Clock aria-hidden />
                            ) : (
                              <CircleCheck aria-hidden />
                            )}
                            {action.label}
                          </DropdownMenuItem>
                        ),
                      )}
                      <DropdownMenuSeparator />
                      <DropdownMenuItem variant="destructive" onSelect={() => onArchive(task.id)}>
                        <Archive aria-hidden />
                        Archive task
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}
