import type { ReactNode } from 'react'
import { CircleAlert, Clock } from 'lucide-react'
import type { Task, TaskAssignee, TaskStatus } from '@local-brain/core'
import { activateRowFromKeyboard } from '../../lib/keyboard-row'
import { formatShortDate, localCalendarDay } from '../../lib/date-format'
import { isTerminalTaskStatus } from '../../lib/task-utils'
import { InitialsAvatar } from '../detail-fields'
import { cn } from '../../lib/utils'
import { StatusBadge } from '../badge'
import { TaskCompletionControl } from '../task-completion-control'
import type { CompletingTaskSnapshot } from '../task-completion-feedback'
import { TaskDate } from './task-date'
import { TaskProjectLabel } from './task-project-label'
import { TaskRowActions } from './task-row-actions'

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
          <th className="w-8">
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
          <th className="w-24">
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
          const assignees = assigneesByTask.get(task.id) ?? []
          const first = assignees[0]
          const notePreview = firstLinePreview(task.description)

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
                className="py-1.5 align-middle leading-none"
                onClick={(event) => event.stopPropagation()}
              >
                <TaskCompletionControl
                  id={task.id}
                  title={task.title}
                  status={task.status}
                  updatedAt={task.updatedAt}
                />
              </td>

              <td className="min-w-0 py-1.5 pr-3 align-middle">
                <div className="flex min-w-0 flex-col">
                  <span
                    data-completed={isTerminal ? 'true' : 'false'}
                    className={cn(
                      'lb-task-title-strike max-w-full self-start text-base leading-snug font-medium text-foreground [overflow-wrap:anywhere]',
                      isTerminal && 'font-normal text-muted-foreground',
                    )}
                  >
                    {task.title}
                  </span>
                  {projectName || notePreview ? (
                    <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                      {projectName ? <TaskProjectLabel name={projectName} hasNote={!!notePreview} /> : null}
                      {notePreview ? (
                        <span className="truncate" title={notePreview}>
                          {projectName ? '· ' : ''}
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
                    'py-1.5 pr-1 align-middle transition-opacity duration-200',
                    isCompleting && 'opacity-60',
                  )}
                >
                  <StatusBadge status={task.status} />
                </td>
              ) : null}

              <td className="relative align-middle" onClick={(event) => event.stopPropagation()}>
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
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
                      <InitialsAvatar name={first.personName} filled className="size-[26px] text-[11px]" />
                      <span className="truncate">
                        {first.personName}
                        {assignees.length > 1 ? ` +${assignees.length - 1}` : ''}
                      </span>
                    </button>
                  ) : null}
                </div>
                <div className="lb-task-actions pointer-events-none absolute inset-y-0 right-0 flex items-center justify-end opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100">
                  <TaskRowActions
                    task={task}
                    terminal={isTerminal && !isExiting}
                    disabled={actionPending || isExiting}
                    onSnooze={() => onSnooze(task)}
                    onSetStatus={(status) => onSetStatus(task.id, status)}
                    onArchive={() => onArchive(task.id)}
                  />
                </div>
              </td>
              <td
                className={cn(
                  'py-1.5 text-right align-middle transition-opacity duration-200',
                  isCompleting && 'opacity-60',
                )}
              >
                {dateColumnMode === 'updated' ? (
                  <span
                    className="lb-tabular text-xs text-muted-foreground"
                    title={localCalendarDay(displayedUpdatedAt) ?? undefined}
                  >
                    {formatShortDate(displayedUpdatedAt)}
                  </span>
                ) : (
                  <TaskDate
                    dueAt={task.dueAt}
                    today={today}
                    completed={isTerminal && !isExiting}
                    showIcon
                    fallback={<span className="sr-only">No due date</span>}
                  />
                )}
              </td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}
