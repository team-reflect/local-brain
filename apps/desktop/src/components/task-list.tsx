import type { KeyboardEvent, ReactNode } from 'react'
import {
  Archive,
  CalendarPlus,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  Clock,
  MoreHorizontal,
  X,
  XCircle,
} from 'lucide-react'
import { localDateString, type Task, type TaskStatus } from '@local-brain/core'
import { getProjectColor } from '../lib/project-colors'
import { sectionLabel } from '../lib/ui'
import { cn } from '../lib/utils'
import { useRouter } from '../routing/router'
import { formatRelativeDueDate, isTerminalTaskStatus } from '../surfaces/today-task-groups'
import { StatusBadge } from './badge'
import { Button } from './button'
import { TaskCompletionControl } from './task-completion-control'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './ui/dropdown-menu'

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

const INLINE_STATUS_ACTIONS: ReadonlyArray<{ status: TaskStatus; label: string }> = [
  { status: 'open', label: 'Mark open' },
  { status: 'in_progress', label: 'Mark in progress' },
  { status: 'waiting', label: 'Mark waiting' },
  { status: 'blocked', label: 'Mark blocked' },
  { status: 'cancelled', label: 'Cancel task' },
]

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
  onOpen,
  onUnlink,
}: TaskListProps<T>): ReactNode {
  const { navigate } = useRouter()
  const today = localDateString()
  const hasAnyProject = tasks.some((task) => Boolean(task.projectName))

  return (
    <ul className="flex flex-col gap-0.5">
      {tasks.map((task) => {
        const completed = isTerminalTaskStatus(task.status)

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
                <ProjectDotSlot projectName={task.projectName} reserveSlot={hasAnyProject} />
                <span className={cn('truncate text-foreground', completed && 'text-muted-foreground line-through')}>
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

function TaskMetadata({ task, today }: { task: TaskListItem; today: string }): ReactNode {
  const completed = isTerminalTaskStatus(task.status)
  const due = formatRelativeDueDate(task.dueAt, today, completed)
  const scheduledDate = task.scheduledFor?.slice(0, 10) ?? null

  return (
    <span className="flex shrink-0 items-center gap-2">
      {due ? (
        <span
          className={cn(
            'lb-tabular font-mono text-[11px]',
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
        <span className="lb-tabular font-mono text-[11px] text-muted-foreground">
          Scheduled {scheduledDate}
        </span>
      ) : null}
      {task.status !== 'open' ? <StatusBadge status={task.status} /> : null}
    </span>
  )
}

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

/** Collapsible or static grouped card wrapping a {@link TaskRowsTable}. */
export function TaskBucketSection({
  title,
  tone = 'default',
  collapsible = false,
  expanded = true,
  onToggleExpanded,
  headerAction,
  ...tableProps
}: TaskRowsTableProps & {
  title: string
  tone?: 'default' | 'danger'
  collapsible?: boolean
  expanded?: boolean
  onToggleExpanded?: () => void
  headerAction?: ReactNode
}): ReactNode {
  return (
    <section
      aria-label={title}
      className={cn(
        'shrink-0 overflow-hidden rounded-xl border bg-card',
        tone === 'danger' ? 'border-destructive/25' : 'border-border',
      )}
    >
      <div
        className={cn(
          'flex items-center justify-between gap-2 border-b px-3.5 py-2',
          tone === 'danger' ? 'border-destructive/20 bg-destructive/5' : 'border-border/80 bg-secondary/35',
          !expanded && 'border-b-0',
        )}
      >
        {collapsible && onToggleExpanded ? (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={onToggleExpanded}
            className="flex items-center gap-1.5 text-left"
          >
            {expanded ? (
              <ChevronDown aria-hidden className="size-3.5 text-muted-foreground" />
            ) : (
              <ChevronRight aria-hidden className="size-3.5 text-muted-foreground" />
            )}
            <h2 className={cn('text-xs font-semibold tracking-tight', tone === 'danger' ? 'text-destructive' : 'text-foreground')}>
              {title}
            </h2>
          </button>
        ) : (
          <div className="flex items-center gap-2">
            <h2 className="text-xs font-semibold tracking-tight text-foreground">{title}</h2>
            <span className="lb-tabular rounded-full bg-secondary px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground">
              {tableProps.tasks.length}
            </span>
          </div>
        )}
        {headerAction}
      </div>
      {expanded ? <TaskRowsTable {...tableProps} /> : null}
    </section>
  )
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
          <th className={cn('w-32 px-3 py-2', sectionLabel)}>Project</th>
          {showStatusColumn ? <th className={cn('w-24 px-3 py-2', sectionLabel)}>Status</th> : null}
          <th className={cn('w-28 px-3 py-2', sectionLabel)}>
            {dateColumnMode === 'updated' ? 'Updated' : 'Due'}
          </th>
          <th className="w-28 px-3 py-2 text-right" aria-label="Actions" />
        </tr>
      </thead>
      <tbody>
        {tasks.map((task) => {
          const isTerminal = isTerminalTaskStatus(task.status)
          const projectName = task.projectName ?? (task.projectId ? projectNamesById.get(task.projectId) ?? null : null)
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
              <td className="w-9 py-2.5 pr-0 pl-3 align-middle">
                <TaskCompletionControl id={task.id} title={task.title} status={task.status} />
              </td>

              <td className="min-w-0 px-3 py-2.5 align-middle">
                <div className="flex min-w-0 flex-col">
                  <span className={cn('truncate font-medium text-foreground', isTerminal && 'font-normal text-muted-foreground line-through')}>
                    {task.title}
                  </span>
                  {notePreview ? <span className="mt-0.5 truncate text-xs text-muted-foreground">{notePreview}</span> : null}
                </div>
              </td>

              <td className="w-36 px-3 py-2.5 align-middle">
                {projectName && projectColor ? (
                  <span className={cn('inline-flex max-w-32 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium leading-tight', projectColor.badge)}>
                    <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full', projectColor.dot)} />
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
                  <span className="lb-tabular font-mono text-[11px] text-muted-foreground">{task.updatedAt.slice(0, 10)}</span>
                ) : due ? (
                  <span
                    className={cn(
                      'lb-tabular font-mono text-[11px] whitespace-nowrap',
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

              <td className="w-28 px-3 py-2.5 text-right align-middle" onClick={(event) => event.stopPropagation()}>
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
                      {INLINE_STATUS_ACTIONS.filter((action) => action.status !== task.status).map((action) => (
                        <DropdownMenuItem key={action.status} onSelect={() => onSetStatus(task.id, action.status)}>
                          {action.status === 'cancelled' ? (
                            <XCircle aria-hidden />
                          ) : action.status === 'waiting' || action.status === 'blocked' ? (
                            <Clock aria-hidden />
                          ) : (
                            <CircleCheck aria-hidden />
                          )}
                          {action.label}
                        </DropdownMenuItem>
                      ))}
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

function firstLinePreview(description: string | null | undefined): string | null {
  if (!description) return null
  const firstLine = description.trim().split(/\r?\n/)[0]?.trim() ?? ''
  return firstLine.length > 0 ? firstLine : null
}

function activateRowFromKeyboard(event: KeyboardEvent<HTMLTableRowElement>, activate: () => void): void {
  if (event.target !== event.currentTarget) return
  if (event.key !== 'Enter' && event.key !== ' ') return
  event.preventDefault()
  activate()
}
