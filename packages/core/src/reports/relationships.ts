import { sql } from 'kysely'
import { db } from '../db/client'
import {
  addDays,
  daysBetween,
  relationshipStrength,
  STRENGTH_WINDOW_DAYS,
  type RelationshipSignals,
} from '../domains/relationships/strength'
import { TERMINAL_REPORT_TASK_STATUSES } from './tasks'

export interface BriefRelationshipContext {
  personId: string
  name: string
  headline: string | null
  lastInteractionAt: string | null
  relationshipStrength: number | null
  recentInteractions: number
  openTasks: number
}

interface InteractionAggregateRow {
  personId: string
  recentInteractions: number
  lastAt: string | null
}

interface OpenTaskAggregateRow {
  personId: string
  openTasks: number
}

export async function relationshipContext(
  now: Date,
  limit: number,
): Promise<BriefRelationshipContext[]> {
  const asOfIso = now.toISOString()
  const windowStartIso = addDays(asOfIso, -STRENGTH_WINDOW_DAYS)
  const terminalStatuses = [...TERMINAL_REPORT_TASK_STATUSES]

  const [people, interactionAgg, taskAgg] = await Promise.all([
    db
      .selectFrom('people')
      .select(['id', 'fullName', 'headline'])
      .where('archivedAt', 'is', null)
      .where('isSelf', '=', 0)
      .execute(),
    sql<InteractionAggregateRow>`
      SELECT
        ip.person_id AS "personId",
        COUNT(DISTINCT CASE WHEN i.occurred_at >= ${windowStartIso} THEN i.id END) AS "recentInteractions",
        MAX(i.occurred_at) AS "lastAt"
      FROM interaction_participants ip
      INNER JOIN interactions i ON i.id = ip.interaction_id
      WHERE ip.person_id IS NOT NULL
        AND i.archived_at IS NULL
        AND i.occurred_at IS NOT NULL
        AND i.occurred_at <= ${asOfIso}
      GROUP BY ip.person_id
    `.execute(db),
    sql<OpenTaskAggregateRow>`
      SELECT
        tp.person_id AS "personId",
        COUNT(DISTINCT tp.task_id) AS "openTasks"
      FROM task_people tp
      INNER JOIN tasks t ON t.id = tp.task_id
      WHERE t.archived_at IS NULL
        AND t.status NOT IN (${sql.join(terminalStatuses.map((status) => sql`${status}`))})
      GROUP BY tp.person_id
    `.execute(db),
  ])

  const interactionsByPerson = new Map<string, { recentInteractions: number; lastAt: string | null }>()
  for (const row of interactionAgg.rows) {
    interactionsByPerson.set(row.personId, {
      recentInteractions: Number(row.recentInteractions),
      lastAt: row.lastAt,
    })
  }

  const openTasksByPerson = new Map<string, number>()
  for (const row of taskAgg.rows) {
    openTasksByPerson.set(row.personId, Number(row.openTasks))
  }

  return people
    .map((person): BriefRelationshipContext | null => {
      const interactionSignals = interactionsByPerson.get(person.id)
      const lastInteractionAt = interactionSignals?.lastAt ?? null
      const signals: RelationshipSignals = {
        recentInteractions: interactionSignals?.recentInteractions ?? 0,
        daysSinceLast: lastInteractionAt ? daysBetween(lastInteractionAt, asOfIso) : null,
        openTasks: openTasksByPerson.get(person.id) ?? 0,
      }
      const strength = relationshipStrength(signals)
      if (strength === null) return null
      return {
        personId: person.id,
        name: person.fullName,
        headline: person.headline,
        lastInteractionAt,
        relationshipStrength: strength,
        recentInteractions: signals.recentInteractions,
        openTasks: signals.openTasks,
      }
    })
    .filter((context): context is BriefRelationshipContext => context !== null)
    .sort((a, b) => {
      const strength = (b.relationshipStrength ?? 0) - (a.relationshipStrength ?? 0)
      if (strength !== 0) return strength
      return (b.lastInteractionAt ?? '').localeCompare(a.lastInteractionAt ?? '')
    })
    .slice(0, limit)
}
