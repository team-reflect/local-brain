import { sql, type Selectable } from 'kysely'
import type { Projects } from '@local-brain/db'
import { db } from '../../db/client'
import { julianDaySql } from '../../db/julian-day'
import { nowIso } from '../../db/time'
import { isOpenTaskStatus } from '../tasks/lifecycle'

export type Project = Selectable<Projects>

export interface ListProjectsOptions {
  status?: string
  includeArchived?: boolean
  /** Exclude projects with a non-null completedOn date (default false). */
  activeOnly?: boolean
  limit?: number
}

export interface ProjectSummaryNextTask {
  id: string
  title: string
  dueAt: string | null
  status: string
}

export interface ProjectSummaryPerson {
  id: string
  name: string
}

export interface ProjectSummary extends Project {
  /** Count of non-archived tasks with `status IN ('open', 'in_progress')`. */
  openTaskCount: number
  /** Count of non-archived tasks with `status IN ('waiting', 'blocked')`. */
  waitingTaskCount: number
  /** Count of non-archived tasks with `status = 'done'`. */
  doneTaskCount: number
  /** Count of linked past interactions (`occurred_at <= asOf`) within the recent window (default 14 days). */
  recentInteractionCount: number
  /** Most recent linked past interaction `occurred_at <= asOf`, or `project.updatedAt` when none. */
  lastActivityAt: string
  /** Earliest active task with a `dueAt`, or newest active task when undated, else `null`. */
  nextDueTask: ProjectSummaryNextTask | null
  /** Up to 4 linked non-archived people ordered by relationship strength then name. */
  topPeople: ProjectSummaryPerson[]
}

export interface ListProjectSummariesOptions extends ListProjectsOptions {
  /** Reference ISO 8601 timestamp for `recentInteractionCount` and `lastActivityAt` (defaults to {@link nowIso}). */
  asOf?: string
  /** Rolling window in days for `recentInteractionCount` (default `14`). */
  recentDays?: number
}

const DAY_MS = 86_400_000
const DEFAULT_RECENT_DAYS = 14
const MAX_TOP_PEOPLE = 4

const occurredDay = julianDaySql(sql.ref('interactions.occurred_at'))

/** Projects, newest first, optionally filtered by status. */
export function listProjects(options: ListProjectsOptions = {}): Promise<Project[]> {
  let query = db.selectFrom('projects').selectAll()
  if (!options.includeArchived) {
    query = query.where('archivedAt', 'is', null)
  }
  if (options.activeOnly) {
    query = query.where('completedOn', 'is', null)
  }
  if (options.status !== undefined) {
    query = query.where('status', '=', options.status)
  }
  query = query.orderBy('createdAt', 'desc')
  if (options.limit !== undefined) {
    query = query.limit(options.limit)
  }
  return query.execute()
}

export function getProject(id: string): Promise<Project | undefined> {
  return db.selectFrom('projects').selectAll().where('id', '=', id).executeTakeFirst()
}

interface ProjectTaskCandidate {
  id: string
  title: string
  status: string
  dueAt: string | null
  createdAt: string
  updatedAt: string
}

function pickNextDueTask(tasks: readonly ProjectTaskCandidate[]): ProjectSummaryNextTask | null {
  const active = tasks.filter((task) => isOpenTaskStatus(task.status))
  if (active.length === 0) return null

  const dated = active.filter((task): task is ProjectTaskCandidate & { dueAt: string } => task.dueAt !== null)
  if (dated.length > 0) {
    dated.sort(
      (a, b) =>
        a.dueAt.localeCompare(b.dueAt) ||
        b.updatedAt.localeCompare(a.updatedAt) ||
        a.title.localeCompare(b.title),
    )
    const first = dated[0]!
    return { id: first.id, title: first.title, dueAt: first.dueAt, status: first.status }
  }

  const undated = [...active].sort(
    (a, b) =>
      b.createdAt.localeCompare(a.createdAt) ||
      b.updatedAt.localeCompare(a.updatedAt) ||
      a.title.localeCompare(b.title),
  )
  const newest = undated[0]!
  return { id: newest.id, title: newest.title, dueAt: newest.dueAt, status: newest.status }
}

/**
 * Enriched project summaries with batched task counts, recent past-interaction
 * momentum, next due task, and top linked people (no N+1 queries).
 */
export async function listProjectSummaries(
  options: ListProjectSummariesOptions = {},
): Promise<ProjectSummary[]> {
  const projects = await listProjects(options)
  if (projects.length === 0) return []

  const projectIds = projects.map((project) => project.id)
  const asOfIso = options.asOf ?? nowIso()
  const asOfMs = Date.parse(asOfIso)
  const recentDays = Math.max(1, Math.floor(options.recentDays ?? DEFAULT_RECENT_DAYS))
  const recentCutoffIso = new Date(
    (Number.isNaN(asOfMs) ? Date.now() : asOfMs) - recentDays * DAY_MS,
  ).toISOString()

  const [taskRows, interactionRows, peopleRows] = await Promise.all([
    db
      .selectFrom('tasks')
      .select(['id', 'projectId', 'title', 'status', 'dueAt', 'createdAt', 'updatedAt'])
      .where('archivedAt', 'is', null)
      .where('projectId', 'in', projectIds)
      .execute(),
    db
      .selectFrom('projectInteractions')
      .innerJoin('interactions', 'interactions.id', 'projectInteractions.interactionId')
      .select([
        'projectInteractions.projectId as projectId',
        'interactions.id as interactionId',
        'interactions.occurredAt as occurredAt',
        // Stored timestamps may carry offsets, so compare instants, not text.
        occurredDay.as('occurredDay'),
        sql<number>`${occurredDay} >= julianday(${recentCutoffIso})`.as(
          'isRecent',
        ),
      ])
      .where('projectInteractions.projectId', 'in', projectIds)
      .where('interactions.archivedAt', 'is', null)
      .where(sql<boolean>`${occurredDay} <= julianday(${asOfIso})`)
      .execute(),
    db
      .selectFrom('projectPeople')
      .innerJoin('people', 'people.id', 'projectPeople.personId')
      .leftJoin('relationshipStrengths', 'relationshipStrengths.personId', 'people.id')
      .select([
        'projectPeople.projectId as projectId',
        'people.id as personId',
        'people.fullName as fullName',
        'relationshipStrengths.relationshipStrength as relationshipStrength',
      ])
      .where('projectPeople.projectId', 'in', projectIds)
      .where('people.archivedAt', 'is', null)
      .orderBy(sql<number>`"relationship_strengths"."relationship_strength" IS NULL`, 'asc')
      .orderBy('relationshipStrengths.relationshipStrength', 'desc')
      .orderBy('people.fullName', 'asc')
      .execute(),
  ])

  const tasksByProject = new Map<string, ProjectTaskCandidate[]>()
  for (const row of taskRows) {
    if (!row.projectId) continue
    const list = tasksByProject.get(row.projectId) ?? []
    list.push({
      id: row.id,
      title: row.title,
      status: row.status,
      dueAt: row.dueAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    })
    tasksByProject.set(row.projectId, list)
  }

  const interactionsByProject = new Map<
    string,
    { recentIds: Set<string>; latest: { occurredAt: string; day: number } | null }
  >()
  for (const row of interactionRows) {
    if (!row.occurredAt) continue
    const entry = interactionsByProject.get(row.projectId) ?? {
      recentIds: new Set<string>(),
      latest: null,
    }
    if (row.isRecent) {
      entry.recentIds.add(row.interactionId)
    }
    if (entry.latest === null || row.occurredDay > entry.latest.day) {
      entry.latest = { occurredAt: row.occurredAt, day: row.occurredDay }
    }
    interactionsByProject.set(row.projectId, entry)
  }

  const peopleByProject = new Map<string, ProjectSummaryPerson[]>()
  for (const row of peopleRows) {
    const list = peopleByProject.get(row.projectId) ?? []
    if (list.length >= MAX_TOP_PEOPLE) continue
    if (!list.some((person) => person.id === row.personId)) {
      list.push({ id: row.personId, name: row.fullName })
      peopleByProject.set(row.projectId, list)
    }
  }

  return projects.map((project): ProjectSummary => {
    const projectTasks = tasksByProject.get(project.id) ?? []
    let openTaskCount = 0
    let waitingTaskCount = 0
    let doneTaskCount = 0
    for (const task of projectTasks) {
      if (task.status === 'open' || task.status === 'in_progress') {
        openTaskCount += 1
      } else if (task.status === 'waiting' || task.status === 'blocked') {
        waitingTaskCount += 1
      } else if (task.status === 'done') {
        doneTaskCount += 1
      }
    }

    const activity = interactionsByProject.get(project.id)
    return {
      ...project,
      openTaskCount,
      waitingTaskCount,
      doneTaskCount,
      recentInteractionCount: activity?.recentIds.size ?? 0,
      lastActivityAt: activity?.latest?.occurredAt ?? project.updatedAt,
      nextDueTask: pickNextDueTask(projectTasks),
      topPeople: peopleByProject.get(project.id) ?? [],
    }
  })
}
