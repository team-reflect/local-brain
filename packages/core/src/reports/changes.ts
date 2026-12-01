import { db } from '../db/client'
import { nowIso } from '../db/time'

export interface ChangedRecord {
  kind: 'person' | 'organization' | 'project' | 'task' | 'document' | 'interaction'
  id: string
  title: string
  updatedAt: string
}

interface RawChangedRow {
  id: string
  title: string | null
  updatedAt: string
}

function tagChanges(kind: ChangedRecord['kind'], rows: readonly RawChangedRow[]): ChangedRecord[] {
  return rows.map((row) => ({
    kind,
    id: row.id,
    title: row.title ?? '(untitled)',
    updatedAt: row.updatedAt,
  }))
}

/** Records created or updated since an ISO timestamp, newest first. */
export async function getChangesSince(
  sinceIso: string,
  limit = 50,
  untilIso?: string,
): Promise<ChangedRecord[]> {
  if (limit <= 0) return []
  const since = sinceIso || nowIso()
  const until = untilIso || null

  const applyWindow = <
    T extends {
      where: (col: 'updatedAt', op: '<=', val: string) => T
      orderBy: (col: 'updatedAt', dir: 'desc') => T
      limit: (n: number) => T
    },
  >(
    query: T,
  ): T => {
    const bounded = until !== null ? query.where('updatedAt', '<=', until) : query
    return bounded.orderBy('updatedAt', 'desc').limit(limit)
  }

  const [people, organizations, projects, tasks, documents, interactions] = await Promise.all([
    applyWindow(
      db
        .selectFrom('people')
        .select(['id', 'fullName as title', 'updatedAt'])
        .where('updatedAt', '>=', since)
        .where('archivedAt', 'is', null),
    ).execute(),
    applyWindow(
      db
        .selectFrom('organizations')
        .select(['id', 'name as title', 'updatedAt'])
        .where('updatedAt', '>=', since)
        .where('archivedAt', 'is', null),
    ).execute(),
    applyWindow(
      db
        .selectFrom('projects')
        .select(['id', 'name as title', 'updatedAt'])
        .where('updatedAt', '>=', since)
        .where('archivedAt', 'is', null),
    ).execute(),
    applyWindow(
      db
        .selectFrom('tasks')
        .select(['id', 'title', 'updatedAt'])
        .where('updatedAt', '>=', since)
        .where('archivedAt', 'is', null),
    ).execute(),
    applyWindow(
      db
        .selectFrom('documents')
        .select(['id', 'title', 'updatedAt'])
        .where('updatedAt', '>=', since)
        .where('archivedAt', 'is', null),
    ).execute(),
    applyWindow(
      db
        .selectFrom('interactions')
        .select(['id', 'title', 'updatedAt'])
        .where('updatedAt', '>=', since)
        .where('archivedAt', 'is', null),
    ).execute(),
  ])

  return [
    ...tagChanges('person', people),
    ...tagChanges('organization', organizations),
    ...tagChanges('project', projects),
    ...tagChanges('task', tasks),
    ...tagChanges('document', documents),
    ...tagChanges('interaction', interactions),
  ]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, limit)
}
