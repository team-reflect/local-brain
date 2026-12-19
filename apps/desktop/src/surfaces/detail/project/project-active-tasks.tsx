import type { ReactNode } from 'react'
import { CircleAlert, Clock3 } from 'lucide-react'
import { isOpenTaskStatus, type LinkedRecord, type LinkedTask } from '@local-brain/core'
import { Alert } from '../../../components/alert'
import { InitialsAvatar } from '../../../components/detail-fields'
import { TaskRowActions } from '../../../components/tasks/task-row-actions'
import { TaskCompletionControl } from '../../../components/task-completion-control'
import { formatShortCalendarDate } from '../../../lib/date-format'
import {
  useArchiveTask,
  useAssigneesByTask,
  useSetTaskStatus,
  useSnoozeTask,
} from '../../../lib/queries'
import { computeSnoozeDate } from '../../../lib/task-utils'
import { cn, errorMessage } from '../../../lib/utils'
import { ProjectTaskDate } from '../../projects/project-task-date'

const WAITING_STATUSES = new Set(['waiting', 'blocked'])

function isWaitingStatus(status: string): boolean {
  return WAITING_STATUSES.has(status.toLowerCase())
}

/** Sort project tasks: overdue first, then due soonest, then open, then waiting, with session-completed last. */
export function sortActiveProjectTasks(
  tasks: readonly LinkedTask[],
  today: string,
  completing?: ReadonlySet<string> | ReadonlyMap<string, string>,
): LinkedTask[] {
  // Preserve pre-completion status (open/waiting/blocked) throughout the 460ms burst so rows stay in place.
  const effectiveStatus = (task: LinkedTask): string => {
    if (!completing?.has(task.id)) return task.status
    if (completing instanceof Map) {
      return completing.get(task.id) ?? 'open'
    }
    return 'open'
  }
  const rank = (task: LinkedTask): number => {
    const due = task.dueAt?.slice(0, 10) ?? null
    if (due !== null && due < today) return 0
    if (due !== null) return 1
    return isWaitingStatus(effectiveStatus(task)) ? 3 : 2
  }
  const isEffectivelyDone = (task: LinkedTask): boolean => !isOpenTaskStatus(effectiveStatus(task))
  return [...tasks].sort((a, b) => {
    const doneDiff = Number(isEffectivelyDone(a)) - Number(isEffectivelyDone(b))
    if (doneDiff !== 0) return doneDiff
    const rankDiff = rank(a) - rank(b)
    if (rankDiff !== 0) return rankDiff
    const aDue = a.dueAt?.slice(0, 10) ?? null
    const bDue = b.dueAt?.slice(0, 10) ?? null
    if (aDue && bDue && aDue !== bDue) return aDue.localeCompare(bDue)
    const waitDiff =
      Number(isWaitingStatus(effectiveStatus(a))) - Number(isWaitingStatus(effectiveStatus(b)))
    if (waitDiff !== 0) return waitDiff
    const aSched = a.scheduledFor?.slice(0, 10) ?? null
    const bSched = b.scheduledFor?.slice(0, 10) ?? null
    if (aSched !== bSched) return aSched ? (bSched ? aSched.localeCompare(bSched) : -1) : 1
    const prioDiff = (b.priority ?? -1) - (a.priority ?? -1)
    if (prioDiff !== 0) return prioDiff
    const titleDiff = a.title.localeCompare(b.title)
    return titleDiff !== 0 ? titleDiff : a.id.localeCompare(b.id)
  })
}

/** Open work, including tasks completed during this visit so they can still be reopened. */
export function ProjectActiveTasks({
  tasks,
  today,
  completingIds,
  onOpenTask,
  onOpenPerson,
  onUnlink,
}: {
  tasks: readonly LinkedTask[]
  today: string
  completingIds?: ReadonlySet<string> | undefined
  onOpenTask: (id: string) => void
  onOpenPerson: (id: string) => void
  onUnlink: (record: LinkedRecord) => void
}): ReactNode {
  const openCount = tasks.filter((task) => isOpenTaskStatus(task.status)).length
  const byTask = useAssigneesByTask(tasks.map((task) => task.id))
  const snooze = useSnoozeTask()
  const setStatus = useSetTaskStatus()
  const archive = useArchiveTask()
  const pending = snooze.isPending || setStatus.isPending || archive.isPending
  const error = snooze.error ?? setStatus.error ?? archive.error
  return (
    <section aria-label="Active tasks" className="@container">
      <h2 className="mb-1 flex items-baseline gap-2 text-[19px] leading-[30px] font-semibold tracking-tight">
        Open tasks <span className="text-[17px] font-normal text-muted-foreground">{openCount}</span>
      </h2>
      {error ? <Alert variant="error">Could not update task. {errorMessage(error)}</Alert> : null}
      {tasks.length === 0 ? (
        <p className="py-2 text-sm text-muted-foreground">No open tasks</p>
      ) : (
        <ul>
          {tasks.map((task) => {
            const isCompleting = Boolean(completingIds?.has(task.id))
            const completed = !isOpenTaskStatus(task.status) || isCompleting
            const people = byTask.get(task.id) ?? []
            const note = task.description?.trim().split(/\r?\n/, 1)[0]
            const showStatus = task.status !== 'open' && !completed
            return (
              <li
                key={task.id}
                data-completing={isCompleting ? 'true' : undefined}
                className={cn(
                  'group relative flex min-h-[54px] items-center gap-[11px] before:absolute before:inset-x-0 before:top-0 before:left-[31px] before:h-[var(--hairline)] before:bg-border/75 first:before:hidden',
                  isCompleting && 'lb-row-completing-wash',
                )}
              >
                <TaskCompletionControl
                  id={task.id}
                  title={task.title}
                  status={task.status}
                  className="size-5"
                />
                <button
                  type="button"
                  onClick={() => onOpenTask(task.id)}
                  title={task.title}
                  className="min-w-0 flex-1 rounded py-2.5 text-left hover:text-primary"
                >
                  <span
                    data-completed={completed ? 'true' : 'false'}
                    className={cn(
                      'lb-task-title-strike inline-block max-w-full truncate align-bottom text-[15.5px] leading-[21px] font-medium tracking-[-.015em]',
                      completed && 'text-muted-foreground',
                    )}
                  >
                    {task.title}
                  </span>
                  {note ? (
                    <span className="mt-0.5 block truncate text-[13px] leading-[18px] text-muted-foreground">
                      {note}
                    </span>
                  ) : null}
                  {showStatus ? (
                    <span className="block text-xs text-muted-foreground capitalize @[440px]:hidden">
                      {task.status.replace('_', ' ')}
                    </span>
                  ) : null}
                </button>
                <div
                  className={cn(
                    'pointer-events-none -ml-[11px] flex w-0 shrink-0 justify-end opacity-0',
                    'group-hover:pointer-events-auto group-hover:ml-0 group-hover:w-16 group-hover:opacity-100',
                    'group-focus-within:pointer-events-auto group-focus-within:ml-0 group-focus-within:w-16 group-focus-within:opacity-100',
                  )}
                >
                  <TaskRowActions
                    task={task}
                    terminal={completed}
                    disabled={isCompleting || pending}
                    onSnooze={() =>
                      snooze.mutate({ id: task.id, dueAt: computeSnoozeDate(task.dueAt, today) })
                    }
                    onSetStatus={(status) => setStatus.mutate({ id: task.id, status })}
                    onArchive={() => archive.mutate(task.id)}
                    onUnlink={() => onUnlink(task)}
                  />
                </div>
                {showStatus ? (
                  <span className="hidden shrink-0 items-center gap-1 text-[12.5px] text-muted-foreground capitalize @[440px]:inline-flex">
                    {task.status === 'blocked' ? (
                      <CircleAlert aria-hidden size={14} />
                    ) : (
                      <Clock3 aria-hidden size={14} />
                    )}
                    {task.status.replace('_', ' ')}
                  </span>
                ) : null}
                {people.length ? (
                  <div className="flex shrink-0 -space-x-1">
                    {people.slice(0, 2).map((person) => (
                      <button
                        key={person.personId}
                        type="button"
                        title={person.personName}
                        aria-label={`Inspect assignee ${person.personName}`}
                        onClick={() => onOpenPerson(person.personId)}
                        className="relative flex rounded-full ring-2 ring-background hover:z-10 focus-visible:z-10"
                      >
                        <InitialsAvatar name={person.personName} filled className="size-7 text-[11px]" />
                      </button>
                    ))}
                    {people.length > 2 ? (
                      <span
                        title={people
                          .slice(2)
                          .map((p) => p.personName)
                          .join(', ')}
                        className="relative grid size-7 place-items-center rounded-full bg-secondary text-xs"
                      >
                        +{people.length - 2}
                      </span>
                    ) : null}
                  </div>
                ) : null}
                <div className="flex min-w-[68px] shrink-0 items-center justify-end">
                  {task.dueAt ? (
                    <ProjectTaskDate dueAt={task.dueAt} today={today} completed={completed} />
                  ) : task.scheduledFor ? (
                    <time
                      dateTime={task.scheduledFor}
                      className="text-[13px] text-muted-foreground"
                      title="Scheduled"
                    >
                      {formatShortCalendarDate(task.scheduledFor, today)}
                    </time>
                  ) : null}
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
