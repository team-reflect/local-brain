import { sql } from 'kysely'
import { z } from 'zod'
import { dbForDatabase } from '../db/client'
import { activeDatabaseIdentity, assertActiveDatabaseIdentity } from '../db/identity'
import { call } from '../ipc/invoke'
import type { OnboardingSourceId } from './sync-prompt'

const environmentSchema = z.object({
  home: z.string().nullable(),
  antigravityInstalled: z.boolean(),
})

/** Local setup hints only. Installation does not imply authentication. */
export function setupEnvironment(): Promise<z.infer<typeof environmentSchema>> {
  return call('setup_environment', {}, environmentSchema)
}

const reportSchema = z.object({
  version: z.literal(1),
  brainRoot: z.string(),
  finishedAt: z.iso.datetime({ offset: true }),
  nextRunAt: z.iso.datetime({ offset: true }).nullable(),
  status: z.enum(['complete', 'partial', 'failed']),
  taskAudit: z.boolean(),
  briefReadBack: z.boolean(),
  sources: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(100),
        status: z.enum(['ok', 'blocked', 'partial', 'failed']),
        detail: z.string().max(240),
      }),
    )
    .min(1)
    .max(100),
})

/** An external agent's status report, independent of stored record counts. */
export type SyncRunReport = z.infer<typeof reportSchema>

/** Check the folder and dates before displaying an optional agent report. */
export async function syncRunReport(rootPath: string): Promise<SyncRunReport | null> {
  const identity = await activeDatabaseIdentity()
  const raw = await call('sync_run_report', { rootPath }, z.string().nullable())
  await assertActiveDatabaseIdentity(identity)
  if (raw === null) return null
  const report = reportSchema.parse(JSON.parse(raw))
  if (
    report.brainRoot !== rootPath ||
    (report.nextRunAt && Date.parse(report.nextRunAt) <= Date.parse(report.finishedAt))
  ) {
    throw new Error('Check the brain folder and times in the sync report.')
  }
  return report
}

/** Only classify a missing report when an agent previously supplied a next run time. */
export function syncRunState(
  report: SyncRunReport,
  now: number,
): 'overdue' | SyncRunReport['status'] {
  if (report.nextRunAt && now > Date.parse(report.nextRunAt) + 60 * 60_000) return 'overdue'
  if (report.status === 'failed') return 'failed'
  if (!report.taskAudit || !report.briefReadBack || report.sources.some((s) => s.status !== 'ok'))
    return 'partial'
  return report.status
}

const slugs: Record<OnboardingSourceId, RegExp> = {
  gmail: /^gmail(?:[_-]|$)/,
  granola: /^granola(?:[_-]|$)/,
  reflect: /^reflect(?:[_-]|$)/,
  messages: /^(?:messages|whatsapp|imessage|apple_messages)(?:[_-]|$)/,
  files: /^(?:file|files|local_files)$/,
}

/** Records first seen since the handoff, with one navigable example per source. */
export interface ImportProgress {
  source: OnboardingSourceId
  count: number
  example: { kind: 'interaction' | 'document'; id: string } | null
}

/** Read new parent records only from the database associated with the requested brain. */
export async function importProgress(
  expectedDatabasePath: string,
  selected: readonly OnboardingSourceId[],
  since: string,
  folder: string | null,
): Promise<ImportProgress[]> {
  const identity = await activeDatabaseIdentity()
  if (identity.databasePath !== expectedDatabasePath) {
    throw new Error('The active brain changed before the import check started.')
  }
  const db = dbForDatabase(identity)
  const sources = await db.selectFrom('sources').select(['id', 'slug']).execute()
  const result: ImportProgress[] = []
  for (const source of selected) {
    const ids = sources
      .filter(({ slug }) => slugs[source].test(slug.toLowerCase()))
      .map((s) => s.id)
    const item: ImportProgress = { source, count: 0, example: null }
    result.push(item)
    if (!ids.length || (source === 'files' && !folder)) continue
    const base = db
      .selectFrom('externalIdentities as ei')
      .where('ei.sourceId', 'in', ids)
      .where(sql<boolean>`julianday(ei.created_at) >= julianday(${since})`)
    const prefix = folder?.replace(/\/+$/, '') + '/'
    const counts = [
      ...(source === 'files'
        ? []
        : [
            await base
              .innerJoin('interactions as i', 'i.id', 'ei.entityId')
              .where('ei.entityType', '=', 'interaction')
              .where('i.archivedAt', 'is', null)
              .select([
                sql<'interaction'>`'interaction'`.as('kind'),
                sql<number>`count(distinct i.id)`.as('n'),
                sql<string | null>`max(i.id)`.as('id'),
              ])
              .executeTakeFirst(),
          ]),
      await base
        .innerJoin('documents as d', 'd.id', 'ei.entityId')
        .where('ei.entityType', '=', 'document')
        .where('d.archivedAt', 'is', null)
        .$if(source === 'files', (q) =>
          q.where(sql<boolean>`instr(d.original_path, ${prefix}) = 1`),
        )
        .select([
          sql<'document'>`'document'`.as('kind'),
          sql<number>`count(distinct d.id)`.as('n'),
          sql<string | null>`max(d.id)`.as('id'),
        ])
        .executeTakeFirst(),
    ]
    for (const row of counts) {
      if (row?.id) {
        item.count += Number(row.n)
        item.example ??= { kind: row.kind, id: row.id }
      }
    }
  }
  await assertActiveDatabaseIdentity(identity)
  return result
}
