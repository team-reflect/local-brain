import { sql, type Selectable } from 'kysely'
import type { Tasks } from '@local-brain/db'
import { db } from '../../db/client'

export type Task = Selectable<Tasks> & {
  /** Joined non-archived project name when fetched via {@link listTasks}. */
  projectName?: string | null
}

/** Task row returned by {@link listTasks}, always enriched with `projectName`. */
export type TaskListItem = Selectable<Tasks> & {
  projectName: string | null
}

/** The `task_people.role` value that marks a person as the task's assignee. */
export const TASK_PERSON_ROLE_ASSIGNEE = 'assignee'

export interface TaskAssignee {
  taskId: string
  personId: string
  personName: string
}

export interface ListTasksOptions {
  status?: string
  projectId?: string
  includeArchived?: boolean
  limit?: number
}

/** Tasks ordered by due date (nulls last), joined with non-archived project name. */
export async function listTasks(options: ListTasksOptions = {}): Promise<TaskListItem[]> {
  let query = db
    .selectFrom('tasks')
    .leftJoin('projects', (join) =>
      join.onRef('projects.id', '=', 'tasks.projectId').on('projects.archivedAt', 'is', null),
    )
    .selectAll('tasks')
    .select('projects.name as projectName')

  if (!options.includeArchived) {
    query = query.where('tasks.archivedAt', 'is', null)
  }
  if (options.status !== undefined) {
    query = query.where('tasks.status', '=', options.status)
  }
  if (options.projectId !== undefined) {
    query = query.where('tasks.projectId', '=', options.projectId)
  }
  query = query
    .orderBy(sql<boolean>`"tasks"."due_at" IS NULL`, 'asc')
    .orderBy('tasks.dueAt', 'asc')
    .orderBy('tasks.id', 'asc')
  if (options.limit !== undefined) {
    query = query.limit(options.limit)
  }

  const rows = await query.execute()
  return rows.map((row) => ({
    ...row,
    projectName: row.projectName ?? null,
  }))
}

export function getTask(id: string): Promise<Task | undefined> {
  return db.selectFrom('tasks').selectAll().where('id', '=', id).executeTakeFirst()
}

/** Assignees for a task or a batch of visible tasks, ordered by name. */
export async function listTaskAssignees(taskId: string | readonly string[]): Promise<TaskAssignee[]> {
  const ids = typeof taskId === 'string' ? [taskId] : taskId
  if (!ids.length) return []
  return db
    .selectFrom('taskPeople')
    .innerJoin('people', 'people.id', 'taskPeople.personId')
    .where('taskPeople.taskId', 'in', ids)
    .where('taskPeople.role', '=', TASK_PERSON_ROLE_ASSIGNEE)
    .where('people.archivedAt', 'is', null)
    .orderBy('people.fullName', 'asc')
    .select(['taskPeople.taskId', 'taskPeople.personId', 'people.fullName as personName'])
    .execute()
}

/** All task assignees across every task (role='assignee'), for bulk UI rendering. */
export function listAllTaskAssignees(): Promise<TaskAssignee[]> {
  return db
    .selectFrom('taskPeople')
    .innerJoin('people', 'people.id', 'taskPeople.personId')
    .where('taskPeople.role', '=', TASK_PERSON_ROLE_ASSIGNEE)
    .where('people.archivedAt', 'is', null)
    .orderBy('people.fullName', 'asc')
    .select(['taskPeople.taskId', 'taskPeople.personId', 'people.fullName as personName'])
    .execute()
}
