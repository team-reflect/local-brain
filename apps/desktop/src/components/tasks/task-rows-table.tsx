import type { ReactNode } from 'react'
import {
  Archive,
  CalendarPlus,
  CircleAlert,
  CircleCheck,
  Clock,
  MoreHorizontal,
  XCircle,
} from 'lucide-react'
import type { Task, TaskAssignee, TaskStatus } from '@local-brain/core'
import { activateRowFromKeyboard } from '../../lib/keyboard-row'
import { formatShortDate } from '../../lib/date-format'
import { getProjectColor } from '../../lib/project-colors'
import { formatRelativeDueDate, isTerminalTaskStatus } from '../../lib/task-utils'
import { InitialsAvatar } from '../detail-fields'
import { cn } from '../../lib/utils'
import { StatusBadge } from '../badge'
import { Button } from '../button'
import { TaskCompletionControl } from '../task-completion-control'
import type { CompletingTaskSnapshot } from '../task-completion-feedback'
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
  assigneesByTask: ReadonlyMap<string, readonly TaskAssignee[]>
  onOpenPerson: (id: string) => void
  completingIds?: ReadonlySet<string> | undefined
  completingSnapshots?: ReadonlyMap<string, CompletingTaskSnapshot> | undefined
  exitOnComplete?: boolean | undefined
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

/** Tasks table with project subtitles, relative due dates, and hover triage actions. */
export function TaskRowsTable({
  tasks,
  today,
  projectNamesById,
  assigneesByTask,
  onOpenPerson,
  completingIds,
  completingSnapshots,
  exitOnComplete = false,
  showStatusColumn,
  dateColumnMode,
  actionPending,
  onOpenTask,
  onSnooze,
  onSetStatus,
  onArchive,
}: TaskRowsTableProps): ReactNode {
  return (
    <table className="lb-task-rows w-full table-fixed border-separate border-spacing-0 text-sm">
      <thead>
        <tr>
          <th className="w-[35px]">
            <span className="sr-only">Complete</span>
          </th>
          <th>
            <span className="sr-only">Task</span>
          </th>
          {showStatusColumn ? (
            <th className="w-24">
              <span className="sr-only">Status</span>
            </th>
          ) : null}
          <th className="lb-task-people">
            <span className="sr-only">People and actions</span>
          </th>
          <th className="w-[86px]">
            <span className="sr-only">{dateColumnMode === 'updated' ? 'Updated' : 'Due'}</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {tasks.map((task) => {
          const isCompleting = Boolean(completingIds?.has(task.id))
          const isTerminal = isTerminalTaskStatus(task.status) || isCompleting
          const isExiting = isCompleting && exitOnComplete
          const displayedUpdatedAt = completingSnapshots?.get(task.id)?.updatedAt ?? task.updatedAt
          const projectName =
            task.projectName ?? (task.projectId ? (projectNamesById.get(task.projectId) ?? null) : null)
          const projectColor = projectName ? getProjectColor(projectName) : null
          const assignees = assigneesByTask.get(task.id) ?? []
          const first = assignees[0]
          const notePreview = firstLinePreview(task.description)
          const due = formatRelativeDueDate(task.dueAt, today, isTerminal && !isExiting)

          return (
            <tr
              key={task.id}
              data-completing={isCompleting ? 'true' : undefined}
              tabIndex={0}
              onClick={() => onOpenTask(task)}
              onKeyDown={(event) => activateRowFromKeyboard(event, () => onOpenTask(task))}
              className={cn(
                'group cursor-default outline-offset-[-2px] transition-colors hover:bg-foreground/[.035] focus-visible:bg-secondary/60 focus-visible:outline-2 focus-visible:outline-ring',
                isCompleting && (exitOnComplete ? 'lb-row-completing-exit' : 'lb-row-completing-wash'),
              )}
            >
              <td
                className="py-2.5 align-middle leading-none"
                onClick={(event) => event.stopPropagation()}
              >
                <TaskCompletionControl
                  className="size-5"
                  id={task.id}
                  title={task.title}
                  status={task.status}
                  updatedAt={task.updatedAt}
                />
              </td>

              <td className="min-w-0 py-2.5 pr-3 align-middle">
                <div className="flex min-w-0 flex-col">
                  <span
                    data-completed={isTerminal ? 'true' : 'false'}
                    className={cn(
                      'lb-task-title-strike max-w-full self-start text-[15.5px] leading-[1.32] font-[525] text-foreground [overflow-wrap:anywhere]',
                      isTerminal && 'font-normal text-muted-foreground',
                    )}
                  >
                    {task.title}
                  </span>
                  {projectColor || notePreview ? (
                    <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[13px] leading-[18px] text-muted-foreground">
                      {projectColor ? (
                        <>
                          <span
                            aria-hidden
                            className={cn('size-[7px] shrink-0 rounded-full', projectColor.dot)}
                          />
                          <span className="max-w-[50%] shrink-0 truncate">{projectName}</span>
                        </>
                      ) : null}
                      {notePreview ? (
                        <span className="truncate">
                          {projectColor ? '· ' : ''}
                          {notePreview}
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </td>

              {showStatusColumn ? (
                <td
                  className={cn(
                    'py-2.5 pr-1 align-middle transition-opacity duration-200',
                    isCompleting && 'opacity-60',
                  )}
                >
                  <StatusBadge status={task.status} />
                </td>
              ) : null}

              <td className="relative align-middle" onClick={(event) => event.stopPropagation()}>
                <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
                  {!showStatusColumn &&
                  !isTerminal &&
                  (task.status === 'waiting' ||
                    task.status === 'blocked' ||
                    task.status === 'in_progress') ? (
                    <span className="lb-row-status inline-flex shrink-0 items-center gap-1">
                      {task.status === 'blocked' ? (
                        <CircleAlert aria-hidden size={14} />
                      ) : (
                        <Clock aria-hidden size={14} />
                      )}
                      {task.status === 'in_progress'
                        ? 'In progress'
                        : task.status === 'waiting'
                          ? 'Waiting'
                          : 'Blocked'}
                    </span>
                  ) : null}
                  {first ? (
                    <button
                      type="button"
                      onClick={() => onOpenPerson(first.personId)}
                      title={assignees.map((person) => person.personName).join(', ')}
                      aria-label={`Open ${first.personName}`}
                      className="lb-task-person ml-auto inline-flex min-w-0 items-center gap-2 rounded-full text-left hover:text-primary focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <InitialsAvatar name={first.personName} filled className="size-7 text-[11px]" />
                      <span className="truncate">
                        {first.personName}
                        {assignees.length > 1 ? ` +${assignees.length - 1}` : ''}
                      </span>
                    </button>
                  ) : null}
                </div>
                <div className="lb-task-actions pointer-events-none absolute inset-y-0 right-0 flex items-center justify-end opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100">
                  {!isTerminal || isExiting ? (
                    <>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="size-8 rounded-full px-0 text-muted-foreground hover:text-foreground"
                        aria-label={`Snooze ${task.title} +7d`}
                        title="Snooze +7d"
                        disabled={actionPending || isExiting}
                        onClick={() => onSnooze(task)}
                      >
                        <CalendarPlus aria-hidden className="size-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="size-8 rounded-full px-0 text-muted-foreground hover:text-destructive"
                        aria-label={`Cancel ${task.title}`}
                        title="Cancel task"
                        disabled={actionPending || isExiting}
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
                        className="size-8 rounded-full px-0 text-muted-foreground hover:text-foreground"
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
              <td
                className={cn(
                  'py-2.5 text-right align-middle transition-opacity duration-200',
                  isCompleting && 'opacity-60',
                )}
              >
                {dateColumnMode === 'updated' ? (
                  <span
                    className="lb-tabular text-[13px] text-muted-foreground"
                    title={displayedUpdatedAt.slice(0, 10)}
                  >
                    {formatShortDate(displayedUpdatedAt)}
                  </span>
                ) : due ? (
                  <span
                    className={cn(
                      'lb-tabular text-[13.5px]',
                      due.tone === 'danger'
                        ? 'font-medium text-destructive'
                        : due.label === 'Today'
                          ? 'font-medium text-primary'
                          : 'text-muted-foreground',
                    )}
                  >
                    {due.isOverdue ? (
                      <>
                        <span className="sr-only">Overdue </span>
                        {formatShortDate(task.dueAt)}
                      </>
                    ) : (
                      due.label
                    )}
                  </span>
                ) : (
                  <span className="sr-only">No due date</span>
                )}
              </td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}
