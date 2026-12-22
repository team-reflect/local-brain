import { db } from '../db/client'
import { localDateString } from '../db/time'
import type { Task } from '../domains/tasks/getters'
import { OPEN_TASK_STATUSES, TERMINAL_TASK_STATUSES } from '../domains/tasks/lifecycle'

// Keep the pre-canonical US spelling terminal while existing local databases are corrected.
export const TERMINAL_REPORT_TASK_STATUSES: ReadonlySet<string> = new Set<string>([
  ...TERMINAL_TASK_STATUSES,
  'canceled',
])

export type TaskBucket = 'overdue' | 'today' | 'soon' | 'scheduled' | 'open'

export interface BriefTask {
  id: string
  title: string
  status: string
  dueAt: string | null
  scheduledFor: string | null
  priority: number | null
  projectId: string | null
  /** `overdue` | `today` | `soon` | `scheduled` | `open` */
  bucket: TaskBucket
  /** People responsible for doing the task (role='assignee'). */
  assignees: { id: string; name: string }[]
}

export interface BucketedBriefTasks {
  sourceTasks: Task[]
  overdue: BriefTask[]
  today: BriefTask[]
  soon: BriefTask[]
  open: BriefTask[]
  waitingItems: BriefTask[]
}

export interface PlanDayOptions {
  now?: Date
  limit?: number
}

export function dayKey(date: Date): string {
  return localDateString(date)
}

function bucketFor(
  task: { dueAt: string | null; scheduledFor: string | null },
  now: Date,
  soonDays: number,
): TaskBucket {
  const today = dayKey(now)
  if (task.dueAt) {
    const due = task.dueAt.slice(0, 10)
    if (due < today) return 'overdue'
    if (due === today) return 'today'
  }
  // Work planned for today belongs in Today however far off its deadline is.
  // Rust twin: `today.rs` in apps/cli.
  const scheduled = task.scheduledFor?.slice(0, 10)
  if (scheduled && scheduled <= today) return 'today'
  if (task.dueAt) {
    const due = task.dueAt.slice(0, 10)
    const soonCutoff = dayKey(new Date(now.getTime() + soonDays * 86_400_000))
    if (due <= soonCutoff) return 'soon'
  }
  return scheduled ? 'scheduled' : 'open'
}

function toBriefTask(
  task: Task,
  bucket: TaskBucket,
  assignees: { id: string; name: string }[],
): BriefTask {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    dueAt: task.dueAt,
    scheduledFor: task.scheduledFor,
    priority: task.priority,
    projectId: task.projectId,
    bucket,
    assignees,
  }
}

export async function bucketedBriefTasks(
  now: Date,
  soonDays: number,
): Promise<BucketedBriefTasks> {
  const openTasks = await db
    .selectFrom('tasks')
    .selectAll()
    .where('archivedAt', 'is', null)
    .where('status', 'in', [...OPEN_TASK_STATUSES])
    .orderBy('dueAt', 'asc')
    .execute()

  const taskIds = openTasks.map((task) => task.id)
  const assigneeRows =
    taskIds.length === 0
      ? []
      : await db
          .selectFrom('taskPeople')
          .innerJoin('people', 'people.id', 'taskPeople.personId')
          .where('taskPeople.taskId', 'in', taskIds)
          .where('taskPeople.role', '=', 'assignee')
          .where('people.archivedAt', 'is', null)
          .select(['taskPeople.taskId', 'taskPeople.personId as id', 'people.fullName as name'])
          .execute()

  const assigneeMap = new Map<string, { id: string; name: string }[]>()
  for (const row of assigneeRows) {
    const list = assigneeMap.get(row.taskId) ?? []
    list.push({ id: row.id, name: row.name })
    assigneeMap.set(row.taskId, list)
  }

  const overdue: BriefTask[] = []
  const today: BriefTask[] = []
  const soon: BriefTask[] = []
  const open: BriefTask[] = []
  const waitingItems: BriefTask[] = []
  for (const task of openTasks) {
    if (TERMINAL_REPORT_TASK_STATUSES.has(task.status)) continue
    const bucket = bucketFor(task, now, soonDays)
    const assignees = assigneeMap.get(task.id) ?? []
    const brief = toBriefTask(task, bucket, assignees)
    if (task.status === 'waiting' || task.status === 'blocked') waitingItems.push(brief)
    if (bucket === 'overdue') overdue.push(brief)
    else if (bucket === 'today') today.push(brief)
    else if (bucket === 'soon') soon.push(brief)
    else open.push(brief)
  }

  return { sourceTasks: openTasks, overdue, today, soon, open, waitingItems }
}

/**
 * A prioritized todo list for "plan my day": overdue first, then due today, then
 * scheduled/soon, then the rest — each group ordered by priority then due date.
 */
export async function planDay(options: PlanDayOptions = {}): Promise<BriefTask[]> {
  const now = options.now ?? new Date()
  const limit = options.limit ?? 25
  const tasks = await bucketedBriefTasks(now, 7)
  const ordered = [...tasks.overdue, ...tasks.today, ...tasks.soon, ...tasks.open]
  const byPriority = (a: BriefTask, b: BriefTask): number => {
    const pa = a.priority ?? 99
    const pb = b.priority ?? 99
    if (pa !== pb) return pa - pb
    return (a.dueAt ?? '~').localeCompare(b.dueAt ?? '~')
  }
  const buckets: BriefTask[][] = [[], [], [], []]
  const bucketIndex: Record<TaskBucket, number> = {
    overdue: 0,
    today: 1,
    soon: 2,
    scheduled: 2,
    open: 3,
  }
  for (const task of ordered) {
    const group = buckets[bucketIndex[task.bucket]]
    if (group) group.push(task)
  }
  return buckets.flatMap((group) => group.sort(byPriority)).slice(0, limit)
}

/** Tasks blocked on someone/something else. */
export function getWaitingItems(): Promise<Task[]> {
  return db
    .selectFrom('tasks')
    .selectAll()
    .where('archivedAt', 'is', null)
    .where('status', 'in', ['waiting', 'blocked'])
    .orderBy('updatedAt', 'desc')
    .execute()
}
