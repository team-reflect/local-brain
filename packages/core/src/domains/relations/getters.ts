import { sql } from 'kysely'
import { db } from '../../db/client'
import { julianDaySql } from '../../db/julian-day'
import type { LinkedRecord, LinkedTask, RecordKind } from './types'

/**
 * Read-only "neighborhood" queries: for a given record, the records linked to it
 * through the typed join tables, returned as {@link LinkedRecord}s grouped by
 * target type. Detail pages call one `get<Entity>Links` per page; each runs its
 * group queries in parallel. Every base table here has `archived_at`, so
 * archived neighbors are hidden.
 */

interface RawRow {
  id: string
  title: string | null
  subtitle: string | null
  interactionKind?: string
  affiliationId?: string
}

interface RawTaskRow {
  id: string
  title: string
  status: string
  projectName?: string | null
  dueAt: string | null
  scheduledFor: string | null
  priority: number | null
  description?: string | null
}

function asLinks(kind: RecordKind, rows: readonly RawRow[]): LinkedRecord[] {
  return rows.map((row) => ({
    kind,
    id: row.id,
    title: row.title ?? '(untitled)',
    subtitle: row.subtitle,
    ...(row.interactionKind ? { interactionKind: row.interactionKind } : {}),
    ...(row.affiliationId ? { affiliationId: row.affiliationId } : {}),
  }))
}

function asTaskLinks(rows: readonly RawTaskRow[]): LinkedTask[] {
  return rows.map((row) => ({
    kind: 'task',
    id: row.id,
    title: row.title,
    subtitle: row.status,
    status: row.status,
    ...(row.projectName ? { projectName: row.projectName } : {}),
    dueAt: row.dueAt,
    scheduledFor: row.scheduledFor,
    priority: row.priority,
    ...(row.description ? { description: row.description } : {}),
  }))
}

async function linkedPeople(
  joinTable: string,
  filterColumn: string,
  subtitleExpr: string,
  recordId: string,
): Promise<LinkedRecord[]> {
  const rows = await sql<RawRow>`
    select "people"."id" as "id", "people"."full_name" as "title", ${sql.raw(subtitleExpr)} as "subtitle"
    from "people"
    inner join ${sql.id(joinTable)} on ${sql.id(joinTable, 'person_id')} = "people"."id"
    where ${sql.id(joinTable, filterColumn)} = ${recordId}
      and "people"."archived_at" is null
    order by "people"."full_name" asc
  `.execute(db)
  return asLinks('person', rows.rows)
}

async function linkedOrganizations(
  joinTable: string,
  filterColumn: string,
  subtitleExpr: string,
  recordId: string,
): Promise<LinkedRecord[]> {
  const rows = await sql<RawRow>`
    select "organizations"."id" as "id", "organizations"."name" as "title", ${sql.raw(subtitleExpr)} as "subtitle"
    from "organizations"
    inner join ${sql.id(joinTable)} on ${sql.id(joinTable, 'organization_id')} = "organizations"."id"
    where ${sql.id(joinTable, filterColumn)} = ${recordId}
      and "organizations"."archived_at" is null
    order by "organizations"."name" asc
  `.execute(db)
  return asLinks('organization', rows.rows)
}

/** One row per role, so each can be corrected on its own. */
async function personAffiliationLinks(personId: string): Promise<LinkedRecord[]> {
  const rows = await db
    .selectFrom('affiliations')
    .innerJoin('organizations', 'organizations.id', 'affiliations.organizationId')
    .where('affiliations.personId', '=', personId)
    .where('organizations.archivedAt', 'is', null)
    .orderBy('organizations.name', 'asc')
    .orderBy('affiliations.isCurrent', 'desc')
    .orderBy('affiliations.id', 'asc')
    .select([
      'organizations.id as id',
      'organizations.name as title',
      'affiliations.title as subtitle',
      'affiliations.id as affiliationId',
    ])
    .execute()
  return asLinks('organization', rows)
}

async function linkedProjects(
  joinTable: string,
  filterColumn: string,
  recordId: string,
): Promise<LinkedRecord[]> {
  const rows = await sql<RawRow>`
    select "projects"."id" as "id", "projects"."name" as "title", "projects"."status" as "subtitle"
    from "projects"
    inner join ${sql.id(joinTable)} on ${sql.id(joinTable, 'project_id')} = "projects"."id"
    where ${sql.id(joinTable, filterColumn)} = ${recordId}
      and "projects"."archived_at" is null
    order by "projects"."name" asc
  `.execute(db)
  return asLinks('project', rows.rows)
}

async function linkedTasks(
  joinTable: string,
  filterColumn: string,
  recordId: string,
): Promise<LinkedTask[]> {
  const rows = await sql<RawTaskRow>`
    select
      "tasks"."id" as "id",
      "tasks"."title" as "title",
      "tasks"."status" as "status",
      "tasks"."due_at" as "dueAt",
      "tasks"."scheduled_for" as "scheduledFor",
      "tasks"."priority" as "priority",
      "projects"."name" as "projectName"
    from "tasks"
    left join "projects" on "projects"."id" = "tasks"."project_id" and "projects"."archived_at" is null
    inner join ${sql.id(joinTable)} on ${sql.id(joinTable, 'task_id')} = "tasks"."id"
    where ${sql.id(joinTable, filterColumn)} = ${recordId}
      and "tasks"."archived_at" is null
    order by "tasks"."title" asc, "tasks"."id" asc
  `.execute(db)
  return asTaskLinks(rows.rows)
}

async function linkedDocuments(
  joinTable: string,
  filterColumn: string,
  recordId: string,
): Promise<LinkedRecord[]> {
  const rows = await sql<RawRow>`
    select "documents"."id" as "id", "documents"."title" as "title", "documents"."kind" as "subtitle"
    from "documents"
    inner join ${sql.id(joinTable)} on ${sql.id(joinTable, 'document_id')} = "documents"."id"
    where ${sql.id(joinTable, filterColumn)} = ${recordId}
      and "documents"."archived_at" is null
    order by "documents"."title" asc
  `.execute(db)
  return asLinks('document', rows.rows)
}

async function linkedInteractions(
  joinTable: string,
  filterColumn: string,
  recordId: string,
): Promise<LinkedRecord[]> {
  const rows = await sql<RawRow>`
    select "interactions"."id" as "id", "interactions"."title" as "title",
           "interactions"."occurred_at" as "subtitle", "interactions"."kind" as "interactionKind"
    from "interactions"
    inner join ${sql.id(joinTable)} on ${sql.id(joinTable, 'interaction_id')} = "interactions"."id"
    where ${sql.id(joinTable, filterColumn)} = ${recordId}
      and "interactions"."archived_at" is null
    order by ${julianDaySql(sql.ref('interactions.occurred_at'))} desc
  `.execute(db)
  return asLinks('interaction', rows.rows)
}

async function getAssetLinks(recordType: string, recordId: string): Promise<LinkedRecord[]> {
  const rows = await sql<RawRow>`
    SELECT a.id AS "id",
           COALESCE(NULLIF(trim(a.original_filename), ''), a.storage_path) AS "title",
           COALESCE(NULLIF(trim(a.mime_type), ''), NULLIF(trim(a.kind), '')) AS "subtitle"
    FROM assets a
    JOIN asset_links al ON al.asset_id = a.id
    WHERE al.record_type = ${recordType}
      AND al.record_id = ${recordId}
      AND a.archived_at IS NULL
    ORDER BY COALESCE(NULLIF(trim(a.original_filename), ''), a.storage_path) ASC
  `.execute(db)
  return asLinks('asset', rows.rows)
}

export interface PersonLinks {
  organizations: LinkedRecord[]
  projects: LinkedRecord[]
  tasks: LinkedTask[]
  interactions: LinkedRecord[]
  documents: LinkedRecord[]
}

export async function getPersonLinks(personId: string): Promise<PersonLinks> {
  const [organizations, projects, tasks, interactions, documents] = await Promise.all([
    personAffiliationLinks(personId),
    linkedProjects('project_people', 'person_id', personId),
    linkedTasks('task_people', 'person_id', personId),
    linkedInteractions('interaction_participants', 'person_id', personId),
    linkedDocuments('document_people', 'person_id', personId),
  ])
  return { organizations, projects, tasks, interactions, documents }
}

export interface OrganizationLinks {
  people: LinkedRecord[]
  projects: LinkedRecord[]
  documents: LinkedRecord[]
  interactions: LinkedRecord[]
  tasks: LinkedTask[]
}

export async function getOrganizationLinks(organizationId: string): Promise<OrganizationLinks> {
  const [people, projects, documents, interactions, tasks] = await Promise.all([
    linkedPeople('affiliations', 'organization_id', '"affiliations"."title"', organizationId),
    linkedProjects('project_organizations', 'organization_id', organizationId),
    linkedDocuments('document_organizations', 'organization_id', organizationId),
    linkedInteractions('interaction_organizations', 'organization_id', organizationId),
    linkedTasks('task_organizations', 'organization_id', organizationId),
  ])
  return { people, projects, documents, interactions, tasks }
}

export interface ProjectLinks {
  people: LinkedRecord[]
  tasks: LinkedTask[]
  documents: LinkedRecord[]
  interactions: LinkedRecord[]
  organizations: LinkedRecord[]
}

export async function getProjectLinks(projectId: string): Promise<ProjectLinks> {
  const [people, tasks, documents, interactions, organizations] = await Promise.all([
    linkedPeople('project_people', 'project_id', '"project_people"."role"', projectId),
    db
      .selectFrom('tasks')
      .where('tasks.projectId', '=', projectId)
      .where('tasks.archivedAt', 'is', null)
      .orderBy(sql`tasks.due_at IS NULL`)
      .orderBy('tasks.dueAt', 'asc')
      .orderBy('tasks.id', 'asc')
      .select([
        'tasks.id',
        'tasks.title',
        'tasks.status',
        'tasks.dueAt',
        'tasks.scheduledFor',
        'tasks.priority',
        'tasks.description',
      ])
      .execute()
      .then(asTaskLinks),
    linkedDocuments('project_documents', 'project_id', projectId),
    linkedInteractions('project_interactions', 'project_id', projectId),
    linkedOrganizations('project_organizations', 'project_id', '"organizations"."kind"', projectId),
  ])
  return { people, tasks, documents, interactions, organizations }
}

export interface TaskLinks {
  projects: LinkedRecord[]
  /** All task-person links (any role). Includes assignees for backward compat. */
  people: LinkedRecord[]
  /** People with role='assignee' only. */
  assignees: LinkedRecord[]
  documents: LinkedRecord[]
  interactions: LinkedRecord[]
}

export async function getTaskLinks(taskId: string): Promise<TaskLinks> {
  const [projects, people, documents, interactions] = await Promise.all([
    db
      .selectFrom('projects')
      .innerJoin('tasks', 'tasks.projectId', 'projects.id')
      .where('tasks.id', '=', taskId)
      .where('projects.archivedAt', 'is', null)
      .orderBy('projects.name', 'asc')
      .select(['projects.id as id', 'projects.name as title', 'projects.status as subtitle'])
      .execute()
      .then((rows) => asLinks('project', rows)),
    linkedPeople('task_people', 'task_id', '"task_people"."role"', taskId),
    linkedDocuments('task_documents', 'task_id', taskId),
    linkedInteractions('task_interactions', 'task_id', taskId),
  ])
  const assignees = people.filter((person) => person.subtitle === 'assignee')
  return { projects, people, assignees, documents, interactions }
}

export interface DocumentLinks {
  people: LinkedRecord[]
  projects: LinkedRecord[]
  interactions: LinkedRecord[]
  tasks: LinkedTask[]
  assets: LinkedRecord[]
}

export async function getDocumentLinks(documentId: string): Promise<DocumentLinks> {
  const [people, projects, interactions, tasks, assets] = await Promise.all([
    linkedPeople('document_people', 'document_id', '"document_people"."role"', documentId),
    linkedProjects('project_documents', 'document_id', documentId),
    linkedInteractions('document_interactions', 'document_id', documentId),
    linkedTasks('task_documents', 'document_id', documentId),
    getAssetLinks('document', documentId),
  ])
  return { people, projects, interactions, tasks, assets }
}

export interface InteractionLinks {
  projects: LinkedRecord[]
  organizations: LinkedRecord[]
  documents: LinkedRecord[]
  tasks: LinkedTask[]
  assets: LinkedRecord[]
}

export async function getInteractionLinks(interactionId: string): Promise<InteractionLinks> {
  const [projects, organizations, documents, tasks, assets] = await Promise.all([
    linkedProjects('project_interactions', 'interaction_id', interactionId),
    linkedOrganizations(
      'interaction_organizations',
      'interaction_id',
      '"organizations"."kind"',
      interactionId,
    ),
    linkedDocuments('document_interactions', 'interaction_id', interactionId),
    linkedTasks('task_interactions', 'interaction_id', interactionId),
    getAssetLinks('interaction', interactionId),
  ])
  return { projects, organizations, documents, tasks, assets }
}
