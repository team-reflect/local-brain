import { localDateString } from '../../db/time'

/** Every supported durable task lifecycle status, in user-facing progression order. */
export const TASK_STATUSES = [
  'open',
  'in_progress',
  'waiting',
  'blocked',
  'done',
  'cancelled',
] as const

/** A canonical durable task lifecycle status. */
export type TaskStatus = (typeof TASK_STATUSES)[number]

/** Task statuses that still represent actionable work. */
export const OPEN_TASK_STATUSES = ['open', 'in_progress', 'waiting', 'blocked'] as const satisfies readonly TaskStatus[]

/** Task statuses that no longer represent actionable work. */
export const TERMINAL_TASK_STATUSES = ['done', 'cancelled'] as const satisfies readonly TaskStatus[]

/** Undated open tasks not updated within this window are flagged as stale. */
export const STALE_TASK_DAYS = 30

const MS_PER_DAY = 86_400_000
const TASK_STATUS_SET: ReadonlySet<string> = new Set(TASK_STATUSES)
const OPEN_TASK_STATUS_SET: ReadonlySet<string> = new Set(OPEN_TASK_STATUSES)

/** Return whether an external string is a canonical task lifecycle status. */
export function isTaskStatus(value: string): value is TaskStatus {
  return TASK_STATUS_SET.has(value)
}

/** Return whether a task status represents open/actionable work. */
export function isOpenTaskStatus(value: string): boolean {
  return OPEN_TASK_STATUS_SET.has(value)
}

/** Instant and local day a task must predate to be stale. */
export function staleTaskCutoff(now: Date = new Date()): { updatedBefore: string; scheduledBefore: string } {
  const cutoff = new Date(now.getTime() - STALE_TASK_DAYS * MS_PER_DAY)
  return { updatedBefore: cutoff.toISOString(), scheduledBefore: localDateString(cutoff) }
}

/**
 * Return whether a task is stale: active (open/in_progress/waiting/blocked),
 * unarchived, undated (`dueAt === null`), not scheduled for later than the
 * cutoff, and not updated for more than {@link STALE_TASK_DAYS} days. Mirrors
 * `brain maintenance stale-tasks`.
 */
export function isTaskStale(
  task: {
    status: string
    dueAt: string | null
    scheduledFor?: string | null
    updatedAt: string
    archivedAt?: string | null
  },
  now: Date = new Date(),
): boolean {
  if (task.archivedAt) return false
  if (!isOpenTaskStatus(task.status)) return false
  if (task.dueAt !== null) return false
  const { updatedBefore, scheduledBefore } = staleTaskCutoff(now)
  if (task.scheduledFor && task.scheduledFor.slice(0, 10) >= scheduledBefore) return false
  const updatedMs = Date.parse(task.updatedAt)
  if (Number.isNaN(updatedMs)) return false
  return updatedMs < Date.parse(updatedBefore)
}
