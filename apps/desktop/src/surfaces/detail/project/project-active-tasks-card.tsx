import type { ReactNode } from 'react'
import { Calendar, Plus } from 'lucide-react'
import { isOpenTaskStatus, type LinkedRecord, type LinkedTask } from '@local-brain/core'
import { StatusBadge } from '../../../components/badge'
import { TaskCompletionControl } from '../../../components/task-completion-control'
import { formatShortDate } from '../../../lib/date-format'
import { cn } from '../../../lib/utils'
import { ProjectSectionCard, ProjectUnlinkButton } from './project-section-card'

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

/** Active & waiting tasks card for Project Detail. */
export function ProjectActiveTasksCard({
  tasks,
  today,
  referenceYear,
  completingIds,
  onAddTask,
  onOpenTask,
  onUnlink,
}: {
  tasks: readonly LinkedTask[]
  today: string
  referenceYear: number
  completingIds?: ReadonlySet<string> | undefined
  onAddTask: () => void
  onOpenTask: (id: string) => void
  onUnlink: (record: LinkedRecord) => void
}): ReactNode {
  const openCount = tasks.filter((task) => isOpenTaskStatus(task.status)).length
  return (
    <ProjectSectionCard
      ariaLabel="Active tasks"
      title="Active & waiting tasks"
      count={openCount}
      action={
        <button
          type="button"
          onClick={onAddTask}
          className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
        >
          <Plus aria-hidden className="size-3.5" />
          New task
        </button>
      }
    >
      {tasks.length === 0 ? (
        <div className="px-4 py-6 text-center text-xs text-muted-foreground">
          No open or waiting tasks for this project.
        </div>
      ) : (
        <ul className="divide-y divide-border/60 p-1.5">
          {tasks.map((task) => {
            const isCompleting = Boolean(completingIds?.has(task.id))
            const completed = !isOpenTaskStatus(task.status) || isCompleting
            const dueDate = task.dueAt?.slice(0, 10) ?? null
            const scheduledDate = task.scheduledFor?.slice(0, 10) ?? null
            const overdue = dueDate !== null && dueDate < today && !completed
            return (
              <li
                key={task.id}
                data-completing={isCompleting ? 'true' : undefined}
                className={cn(
                  'group flex min-h-9 items-center gap-2 rounded-lg px-2.5 py-1 transition-colors hover:bg-secondary/60',
                  isCompleting && 'lb-row-completing-wash',
                )}
              >
                <TaskCompletionControl id={task.id} title={task.title} status={task.status} />
                <button
                  type="button"
                  onClick={() => onOpenTask(task.id)}
                  className="flex min-w-0 flex-1 items-center justify-between gap-3 py-1 text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  <span
                    data-completed={completed ? 'true' : 'false'}
                    className={cn(
                      'lb-task-title-strike inline-block max-w-full truncate align-bottom text-foreground',
                      completed && 'text-muted-foreground',
                    )}
                  >
                    {task.title}
                  </span>
                  <span
                    className={cn(
                      'flex shrink-0 items-center gap-2 transition-opacity duration-200',
                      isCompleting && 'opacity-60',
                    )}
                  >
                    {dueDate ? (
                      <span
                        className={cn(
                          'inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[11px] tabular-nums',
                          overdue
                            ? 'bg-destructive/12 font-medium text-destructive'
                            : 'bg-secondary/80 text-muted-foreground',
                        )}
                      >
                        <Calendar aria-hidden className="size-3" />
                        {overdue ? 'Overdue ' : ''}
                        {formatShortDate(dueDate, referenceYear)}
                      </span>
                    ) : scheduledDate ? (
                      <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                        {formatShortDate(scheduledDate, referenceYear)}
                      </span>
                    ) : null}
                    {task.status.toLowerCase() !== 'open' && !completed ? (
                      <StatusBadge status={task.status} />
                    ) : null}
                  </span>
                </button>
                <ProjectUnlinkButton record={task} onUnlink={onUnlink} />
              </li>
            )
          })}
        </ul>
      )}
    </ProjectSectionCard>
  )
}
