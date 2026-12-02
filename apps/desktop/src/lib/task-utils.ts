import type { Task } from '@local-brain/core'
import {
  addDaysToIsoDate,
  formatRelativeTimestamp,
  formatShortCalendarDate,
  isoDatePrefix,
  MS_PER_DAY,
  parseIsoDateUtc,
  timeOfDayGreeting,
} from './date-format'

export {
  addDaysToIsoDate,
  formatRelativeTimestamp,
  formatShortCalendarDate,
  isoDatePrefix,
  parseIsoDateUtc,
  timeOfDayGreeting,
}

export interface TodayTaskGroups {
  due: Task[]
  scheduled: Task[]
  waiting: Task[]
  open: Task[]
}

/** Smart buckets for the Tasks Active view so overdue backlog never buries imminent deadlines. */
export interface ActiveTaskBuckets {
  dueSoon: Task[]
  upcoming: Task[]
  noDueDate: Task[]
  overdue: Task[]
}

/** Semantic urgency tone for rendering task due dates. */
export type DueDateTone = 'danger' | 'warning' | 'soon' | 'muted'

/** Formatted relative due-date badge payload. */
export interface FormattedDueDate {
  label: string
  tone: DueDateTone
  isOverdue: boolean
}

/** Pre-completion sort hint so lingering rows keep their exact list order while animating out. */
export interface TaskCompletionSortHint {
  updatedAt?: string | undefined
}

type CompletingTaskRetain = ReadonlySet<string> | ReadonlyMap<string, TaskCompletionSortHint>

/** Return true when a task is completed or cancelled. */
export function isTerminalTaskStatus(status: string): boolean {
  return status === 'done' || status === 'cancelled' || status === 'canceled'
}

/** Group each actionable task once for the structured Today agenda. */
export function groupTodayTasks(tasks: readonly Task[], today: string): TodayTaskGroups {
  const groups: TodayTaskGroups = { due: [], scheduled: [], waiting: [], open: [] }

  for (const task of tasks) {
    if (isTerminalTaskStatus(task.status)) continue
    if (task.status === 'waiting' || task.status === 'blocked') {
      groups.waiting.push(task)
      continue
    }
    if (task.dueAt && task.dueAt.slice(0, 10) <= today) {
      groups.due.push(task)
      continue
    }
    if (task.scheduledFor) {
      groups.scheduled.push(task)
      continue
    }
    groups.open.push(task)
  }

  groups.due.sort((a, b) => compareNullableDatesThenId(a.dueAt, b.dueAt, a.id, b.id))
  groups.scheduled.sort((a, b) =>
    compareNullableDatesThenId(a.scheduledFor, b.scheduledFor, a.id, b.id),
  )
  groups.waiting.sort((a, b) => compareNullableDatesThenId(a.dueAt, b.dueAt, a.id, b.id))
  return groups
}

/**
 * Select high-signal active (non-waiting) tasks for Today's "Needs Attention" rail:
 * due today/soon (within 7 days) and overdue tasks first, then scheduled and open tasks.
 * Optionally retains freshly completing tasks in `items` at their pre-completion sort
 * position while keeping `totalCount` equal to the true open task count.
 */
export function selectNeedsAttentionTasks(
  tasks: readonly Task[],
  today: string,
  limit = 8,
  retaining?: CompletingTaskRetain,
): { items: Task[]; totalCount: number } {
  const soonCutoff = addDaysToIsoDate(today, 7)
  const dueSoon: Task[] = []
  const overdue: Task[] = []
  const scheduled: Task[] = []
  const other: Task[] = []
  let openCount = 0

  for (const task of tasks) {
    const isTerminal = isTerminalTaskStatus(task.status)
    const isRetained = isTerminal && Boolean(retaining?.has(task.id))
    if (isTerminal && !isRetained) continue
    if (task.status === 'waiting' || task.status === 'blocked') continue
    if (!isTerminal) openCount += 1

    const dueDate = isoDatePrefix(task.dueAt)
    if (dueDate !== null) {
      if (dueDate < today) {
        overdue.push(task)
      } else if (dueDate <= soonCutoff) {
        dueSoon.push(task)
      } else {
        other.push(task)
      }
      continue
    }

    const scheduledDate = isoDatePrefix(task.scheduledFor)
    if (scheduledDate !== null) {
      scheduled.push(task)
      continue
    }

    other.push(task)
  }

  dueSoon.sort((a, b) => compareNullableDatesThenId(a.dueAt, b.dueAt, a.id, b.id))
  // Most recent overdue first so yesterday's slip surfaces above ancient backlog.
  overdue.sort((a, b) => compareNullableDatesThenId(b.dueAt, a.dueAt, a.id, b.id))
  scheduled.sort((a, b) => compareNullableDatesThenId(a.scheduledFor, b.scheduledFor, a.id, b.id))
  other.sort((a, b) => comparePriorityThenUpdated(a, b, retaining))

  const ordered = [...dueSoon, ...overdue, ...scheduled, ...other]
  return {
    items: ordered.slice(0, limit),
    totalCount: openCount,
  }
}

/**
 * Bucket active tasks into Due Soon & This Week, Upcoming, No Due Date, and
 * a separate Overdue Backlog so imminent deadlines stay at the top.
 * Optionally preserves pre-completion `updatedAt` timestamps for lingering tasks
 * so checked-off rows stay in place while fading out.
 */
export function groupActiveTasks(
  tasks: readonly Task[],
  today: string,
  retaining?: CompletingTaskRetain,
): ActiveTaskBuckets {
  const soonCutoff = addDaysToIsoDate(today, 7)
  const buckets: ActiveTaskBuckets = {
    dueSoon: [],
    upcoming: [],
    noDueDate: [],
    overdue: [],
  }

  for (const task of tasks) {
    const dueDate = isoDatePrefix(task.dueAt)
    if (dueDate !== null) {
      if (dueDate < today) {
        buckets.overdue.push(task)
      } else if (dueDate <= soonCutoff) {
        buckets.dueSoon.push(task)
      } else {
        buckets.upcoming.push(task)
      }
      continue
    }

    const scheduledDate = isoDatePrefix(task.scheduledFor)
    if (scheduledDate !== null) {
      if (scheduledDate <= soonCutoff) {
        buckets.dueSoon.push(task)
      } else {
        buckets.upcoming.push(task)
      }
      continue
    }

    buckets.noDueDate.push(task)
  }

  buckets.dueSoon.sort((a, b) =>
    compareNullableDatesThenId(
      isoDatePrefix(a.dueAt) ?? isoDatePrefix(a.scheduledFor),
      isoDatePrefix(b.dueAt) ?? isoDatePrefix(b.scheduledFor),
      a.id,
      b.id,
    ),
  )
  buckets.upcoming.sort((a, b) =>
    compareNullableDatesThenId(
      isoDatePrefix(a.dueAt) ?? isoDatePrefix(a.scheduledFor),
      isoDatePrefix(b.dueAt) ?? isoDatePrefix(b.scheduledFor),
      a.id,
      b.id,
    ),
  )
  buckets.noDueDate.sort((a, b) => comparePriorityThenUpdated(a, b, retaining))
  // Most recently overdue first so fresh misses are easiest to spot and snooze.
  buckets.overdue.sort((a, b) => compareNullableDatesThenId(b.dueAt, a.dueAt, a.id, b.id))

  return buckets
}

/** Compute a snoozed due date (+7d from existing future due date, or +7d from today). */
export function computeSnoozeDate(
  currentDueAt: string | null | undefined,
  today: string,
  days = 7,
): string {
  const duePrefix = isoDatePrefix(currentDueAt)
  const base = duePrefix && duePrefix > today ? duePrefix : today
  return addDaysToIsoDate(base, days)
}

/** Format a task due date with semantic tone (`Overdue · Aug 25`, `Today`, `Tomorrow`, `Dec 15`). */
export function formatRelativeDueDate(
  dueAt: string | null | undefined,
  today: string,
  isCompleted = false,
): FormattedDueDate | null {
  const prefix = isoDatePrefix(dueAt)
  if (!prefix) return null
  const dueMs = parseIsoDateUtc(prefix)
  const todayMs = parseIsoDateUtc(today)
  if (dueMs === null || todayMs === null) {
    return { label: prefix, tone: 'muted', isOverdue: false }
  }

  const diffDays = Math.round((dueMs - todayMs) / MS_PER_DAY)
  const shortDate = formatShortCalendarDate(prefix, today)

  if (isCompleted) {
    return { label: shortDate, tone: 'muted', isOverdue: false }
  }
  if (diffDays < 0) {
    return { label: `Overdue · ${shortDate}`, tone: 'danger', isOverdue: true }
  }
  if (diffDays === 0) {
    return { label: 'Today', tone: 'warning', isOverdue: false }
  }
  if (diffDays === 1) {
    return { label: 'Tomorrow', tone: 'warning', isOverdue: false }
  }
  if (diffDays <= 7) {
    return { label: shortDate, tone: 'soon', isOverdue: false }
  }
  return { label: shortDate, tone: 'muted', isOverdue: false }
}

/** Extract the user's first name (never full legal name) for Today's greeting. */
export function extractFirstName(
  preferredName?: string | null,
  fullName?: string | null,
): string {
  const raw = preferredName?.trim() || fullName?.trim() || ''
  if (!raw) return 'there'
  return raw.split(/\s+/)[0] ?? 'there'
}

function compareNullableDates(a: string | null, b: string | null): number {
  if (a === b) return 0
  if (a === null) return 1
  if (b === null) return -1
  return a.localeCompare(b)
}

function compareNullableDatesThenId(
  a: string | null,
  b: string | null,
  aId: string,
  bId: string,
): number {
  const diff = compareNullableDates(a, b)
  return diff !== 0 ? diff : aId.localeCompare(bId)
}

function effectiveUpdatedAt(task: Task, retaining?: CompletingTaskRetain): string {
  if (retaining instanceof Map) {
    return retaining.get(task.id)?.updatedAt ?? task.updatedAt
  }
  return task.updatedAt
}

function comparePriorityThenUpdated(
  a: Task,
  b: Task,
  retaining?: CompletingTaskRetain,
): number {
  const prioA = a.priority ?? Number.MAX_SAFE_INTEGER
  const prioB = b.priority ?? Number.MAX_SAFE_INTEGER
  if (prioA !== prioB) return prioA - prioB
  const updatedDiff = effectiveUpdatedAt(b, retaining).localeCompare(
    effectiveUpdatedAt(a, retaining),
  )
  return updatedDiff !== 0 ? updatedDiff : a.id.localeCompare(b.id)
}
