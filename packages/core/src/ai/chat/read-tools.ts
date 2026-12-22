import { tool } from 'ai'
import { z } from 'zod'
import {
  assertActiveDatabaseIdentity,
  type DatabaseIdentity,
} from '../../db/identity'
import { addLocalDays } from '../../domains/calendar/date-range'
import { listProjects } from '../../domains/projects/getters'
import {
  searchRecordCandidates,
  type RecordCandidateSearchOptions,
} from '../../retrieval/record-candidates'
import type { RelatedRecordRef } from '../../retrieval/related-records'
import { RETRIEVABLE_SOURCE_KINDS } from '../../retrieval/types'
import { trimToNull } from '../../text/normalize'
import { ValidationError } from '../../validation'
import { createChatReadBudget, type ChatRecordDetailBudget } from './read-budget'
import {
  DEFAULT_CHAT_CALENDAR_LIMIT,
  MAX_CHAT_CALENDAR_LIMIT,
  readChatCalendarEvents,
} from './calendar-reader'
import { createFindIntroPathsTool } from './intro-tool'
import {
  DEFAULT_RECORD_DETAIL_CHARS,
  DEFAULT_RECORD_DETAIL_TOTAL_CHARS,
  MAX_RECORD_DETAIL_CHARS,
  MAX_RECORD_DETAIL_TOTAL_CHARS,
  getChatRecords,
  type ChatRecordRequest,
} from './record-details'
import { listChatTasks } from './task-browser'

const DEFAULT_SEARCH_LIMIT = 12
const MAX_SEARCH_LIMIT = 16
const MAX_GET_RECORDS = 10
const MAX_RECORD_CHUNK_IDS = 5
const DEFAULT_PROJECTS_LIMIT = 30
const DEFAULT_TASKS_LIMIT = 30

const recordTypeEnum = z.enum(RETRIEVABLE_SOURCE_KINDS)
const optionalString = z.string().optional()
const relatedRecordTypeEnum = z.enum([
  'person',
  'organization',
  'project',
  'task',
  'document',
  'interaction',
])
const relatedRecordSchema = z.object({
  recordType: relatedRecordTypeEnum,
  recordId: z.string().min(1),
})
const recordLookupSchema = z.object({
  recordType: recordTypeEnum,
  recordId: z.string().min(1),
  chunkIds: z.array(z.string().min(1)).max(MAX_RECORD_CHUNK_IDS).optional(),
})

const recordFilterFields = {
  recordTypes: z.array(recordTypeEnum).optional().describe('Optional record types to search or browse.'),
  kinds: z
    .array(z.string())
    .max(12)
    .optional()
    .describe('Optional interaction kinds from the brain overview, such as email, meeting, or call.'),
  after: optionalString.describe(
    'Only records on/after this YYYY-MM-DD local date or ISO 8601 timestamp with offset.',
  ),
  before: optionalString.describe(
    'Only records on/before this YYYY-MM-DD local date (whole day) or ISO 8601 timestamp with offset.',
  ),
  relatedTo: z
    .array(relatedRecordSchema)
    .max(5)
    .optional()
    .describe(
      'Restrict to records related to these exact Local Brain ids. Resolve ids with search_records first. Multiple refs are intersected.',
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_SEARCH_LIMIT)
    .optional()
    .describe(`Max results to return (default ${DEFAULT_SEARCH_LIMIT})`),
}

type RecordFilterInput = z.infer<z.ZodObject<typeof recordFilterFields>>

function nonBlank(value: string | undefined): string | undefined {
  return trimToNull(value) ?? undefined
}

async function guardedRead<T>(
  identity: DatabaseIdentity | undefined,
  read: () => Promise<T>,
): Promise<T> {
  if (identity) await assertActiveDatabaseIdentity(identity)
  const result = await read()
  if (identity) await assertActiveDatabaseIdentity(identity)
  return result
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/

/** The local midnight starting a `YYYY-MM-DD` day, or null for any other input. */
function localDayStart(value: string | undefined): Date | null {
  const match = value === undefined ? null : DATE_ONLY.exec(value)
  return match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : null
}

/** Stored dates are UTC and compared as text, so an offset timestamp is rewritten as UTC. */
function utcTimestamp(value: string): string {
  const parsed = /T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? Date.parse(value) : Number.NaN
  return Number.isNaN(parsed) ? value : new Date(parsed).toISOString()
}

/**
 * The model reasons in the user's local days while records store UTC instants, so
 * a date-only bound becomes the UTC instants that day spans on this device. The
 * day itself is kept for records that store only a date.
 */
function localDateBounds(
  after: string | undefined,
  before: string | undefined,
): Pick<RecordCandidateSearchOptions, 'after' | 'before' | 'afterDay' | 'beforeDay'> {
  const afterStart = localDayStart(after)
  const beforeStart = localDayStart(before)
  return {
    ...(after
      ? afterStart
        ? { after: afterStart.toISOString(), afterDay: after }
        : { after: utcTimestamp(after) }
      : {}),
    ...(before
      ? beforeStart
        ? {
            before: new Date(addLocalDays(beforeStart, 1).getTime() - 1).toISOString(),
            beforeDay: before,
          }
        : { before: utcTimestamp(before) }
      : {}),
  }
}

function buildRecordSearchOptions(
  input: RecordFilterInput,
  sort: 'relevance' | 'recency',
) {
  const after = nonBlank(input.after)
  const before = nonBlank(input.before)
  const relatedTo: RelatedRecordRef[] | undefined =
    input.relatedTo && input.relatedTo.length > 0 ? input.relatedTo : undefined
  return {
    mode: 'hybrid' as const,
    sort,
    limit: input.limit ?? DEFAULT_SEARCH_LIMIT,
    ...(input.recordTypes && input.recordTypes.length > 0
      ? { recordTypes: input.recordTypes }
      : {}),
    ...(input.kinds && input.kinds.length > 0 ? { kinds: input.kinds } : {}),
    ...localDateBounds(after, before),
    ...(relatedTo ? { relatedTo } : {}),
  }
}

export interface BuildChatReadToolsOptions {
  databaseIdentity?: DatabaseIdentity
  recordDetailBudget?: ChatRecordDetailBudget
}

function createChatReadTools(options: BuildChatReadToolsOptions) {
  const identity = options.databaseIdentity
  const readBudget = createChatReadBudget(options.recordDetailBudget, {
    maxRecords: MAX_GET_RECORDS,
    maxTotalChars: MAX_RECORD_DETAIL_TOTAL_CHARS,
  })

  const recordRequestsSchema = z
    .array(recordLookupSchema)
    .min(1)
    .max(readBudget.maxRecords)
    .superRefine((records, context) => {
      const seen = new Set<string>()
      for (const [index, record] of records.entries()) {
        const key = `${record.recordType}:${record.recordId}`
        if (seen.has(key)) {
          context.addIssue({
            code: 'custom',
            message: 'Each record may be loaded only once per detail batch.',
            path: [index],
          })
        }
        seen.add(key)
      }
    })

  return {
    search_records: tool({
      description:
        'Search Local Brain records by topic, names, or keywords. Meaning-based recall is added when local embeddings are ready; lexical search remains available otherwise. ' +
        'Use one broad query; at most one materially different retry is available. Use filters when the topic must be scoped to a person, project, record type, interaction kind, or date. The output reports whether semantic results contributed.',
      inputSchema: z.object({
        query: z.string().trim().min(1).describe('One broad topic, name, phrase, or keyword query.'),
        ...recordFilterFields,
      }),
      execute: async ({ query, ...filters }) => {
        readBudget.reserveDiscoveryCall()
        const result = await guardedRead(identity, () =>
          searchRecordCandidates(query, buildRecordSearchOptions(filters, 'relevance')),
        )
        return {
          records: result.candidates,
          count: result.candidates.length,
          semanticAvailable: result.semanticAvailable,
        }
      },
    }),

    browse_records: tool({
      description:
        'Browse Local Brain records by recency, date, type, interaction kind, or relationship without a topic query. ' +
        'Use this for recent activity, date ranges, or records connected to a known person/project/task.',
      inputSchema: z.object(recordFilterFields),
      execute: async (filters) => {
        const hasFilter =
          (filters.recordTypes?.length ?? 0) > 0 ||
          (filters.kinds?.length ?? 0) > 0 ||
          Boolean(nonBlank(filters.after)) ||
          Boolean(nonBlank(filters.before)) ||
          (filters.relatedTo?.length ?? 0) > 0
        if (!hasFilter) {
          throw new ValidationError(
            'Choose at least one browse filter: recordTypes, kinds, after, before, or relatedTo.',
          )
        }
        readBudget.reserveDiscoveryCall()
        const result = await guardedRead(identity, () =>
          searchRecordCandidates('', buildRecordSearchOptions(filters, 'recency')),
        )
        return {
          records: result.candidates,
          count: result.candidates.length,
          semanticAvailable: result.semanticAvailable,
        }
      },
    }),

    get_records: tool({
      description:
        'Load structured details and bounded grounding chunks for specific Local Brain records found by search_records. ' +
        'Use this after search_records when a question needs details from promising hits. Pass recordType and recordId, ' +
        'and include chunkIds from search_records to focus the returned context around matched chunks.',
      inputSchema: z.object({
        records: recordRequestsSchema.describe(
          'Records to load, usually chosen from search_records hits.',
        ),
        maxCharsPerRecord: z
          .number()
          .int()
          .min(1)
          .max(MAX_RECORD_DETAIL_CHARS)
          .optional()
          .describe(`Max chunk text characters per record (default ${DEFAULT_RECORD_DETAIL_CHARS})`),
        maxTotalChars: z
          .number()
          .int()
          .min(1000)
          .max(readBudget.maxTotalChars)
          .optional()
          .describe(
            `Total chunk text budget for this batched call (default ${DEFAULT_RECORD_DETAIL_TOTAL_CHARS})`,
          ),
      }),
      execute: async ({ records, maxCharsPerRecord, maxTotalChars }) => {
        readBudget.reserveRecordDetailCall()
        const requests: ChatRecordRequest[] = records.map((record) => ({
          recordType: record.recordType,
          recordId: record.recordId,
          ...(record.chunkIds !== undefined ? { chunkIds: record.chunkIds } : {}),
        }))
        const details = await guardedRead(identity, () =>
          getChatRecords(requests, {
            ...(maxCharsPerRecord === undefined ? {} : { maxCharsPerRecord }),
            ...(options.recordDetailBudget
              ? { maxTotalChars: maxTotalChars ?? readBudget.maxTotalChars }
              : maxTotalChars === undefined
                ? {}
                : { maxTotalChars }),
          }),
        )
        return {
          records: details,
          count: details.length,
        }
      },
    }),

    list_tasks: tool({
      description:
        'Browse structured Local Brain tasks by status, due date, project, or related person. ' +
        'Use this instead of topic search for task lists, deadlines, waiting items, and overdue work.',
      inputSchema: z.object({
        statuses: z.array(z.string()).max(8).optional().describe('Exact task statuses to include.'),
        projectId: optionalString.describe('Only tasks in this exact project id.'),
        personId: optionalString.describe('Only tasks linked to this exact person id.'),
        dueAfter: optionalString.describe('Only tasks due/scheduled on or after this ISO 8601 date.'),
        dueBefore: optionalString.describe('Only tasks due/scheduled on or before this ISO 8601 date.'),
        includeCompleted: z
          .boolean()
          .optional()
          .describe('Include terminal tasks when statuses are omitted (default false).'),
        sort: z
          .enum(['due', 'recently_updated'])
          .optional()
          .describe('Sort by due date (default) or most recently updated.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe(`Max tasks to return (default ${DEFAULT_TASKS_LIMIT})`),
      }),
      execute: async ({
        statuses,
        projectId,
        personId,
        dueAfter,
        dueBefore,
        includeCompleted,
        sort,
        limit,
      }) => {
        const projectIdValue = nonBlank(projectId)
        const personIdValue = nonBlank(personId)
        const dueAfterValue = nonBlank(dueAfter)
        const dueBeforeValue = nonBlank(dueBefore)
        const records = await guardedRead(identity, () =>
          listChatTasks({
            ...(statuses && statuses.length > 0 ? { statuses } : {}),
            ...(projectIdValue ? { projectId: projectIdValue } : {}),
            ...(personIdValue ? { personId: personIdValue } : {}),
            ...(dueAfterValue ? { dueAfter: dueAfterValue } : {}),
            ...(dueBeforeValue ? { dueBefore: dueBeforeValue } : {}),
            ...(includeCompleted === undefined ? {} : { includeCompleted }),
            ...(sort === undefined ? {} : { sort }),
            limit: limit ?? DEFAULT_TASKS_LIMIT,
          }),
        )
        return { records, count: records.length }
      },
    }),

    list_projects: tool({
      description:
        'List Local Brain projects with their names, statuses, summaries, and target dates. ' +
        'Use this to answer questions about active work, project progress, or deadlines.',
      inputSchema: z.object({
        status: z
          .string()
          .optional()
          .describe('Filter by project status (e.g. "active", "paused", "completed")'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe(`Max projects to return (default ${DEFAULT_PROJECTS_LIMIT})`),
      }),
      execute: async ({ status, limit }) => {
        const statusValue = nonBlank(status)
        const projects = await guardedRead(identity, () =>
          listProjects({
            ...(statusValue ? { status: statusValue } : { activeOnly: true }),
            limit: limit ?? DEFAULT_PROJECTS_LIMIT,
          }),
        )
        return {
          records: projects.map((p) => ({
            recordType: 'project' as const,
            recordId: p.id,
            recordRef: `project:${p.id}`,
            title: p.name,
            name: p.name,
            date: p.targetDate ?? p.updatedAt,
            status: p.status ?? null,
            summary: p.summary ?? null,
            targetDate: p.targetDate ?? null,
            completedOn: p.completedOn ?? null,
          })),
          count: projects.length,
        }
      },
    }),

    find_intro_paths: createFindIntroPathsTool(identity),

    get_calendar_events: tool({
      description:
        'Read calendar events and meetings across a date range (past, today, or upcoming). ' +
        'Uses live Apple Calendar directly when enabled and authorized, and falls back to stored SQLite calendar/meeting interactions otherwise. ' +
        'Use this for schedule questions like what is on today, this week, next Monday, last Tuesday, or when meeting a specific person.',
      inputSchema: z.object({
        after: optionalString.describe(
          'Inclusive range start as a YYYY-MM-DD local date or ISO-8601 timestamp (defaults to today).',
        ),
        before: optionalString.describe(
          'Inclusive range end as a YYYY-MM-DD local date or ISO-8601 timestamp (defaults to 14 days after start).',
        ),
        query: optionalString.describe(
          'Optional case-insensitive filter matching event title, location, notes, calendar, or attendee/organizer name or email.',
        ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_CHAT_CALENDAR_LIMIT)
          .optional()
          .describe(`Max events to return (default ${DEFAULT_CHAT_CALENDAR_LIMIT})`),
      }),
      execute: async ({ after, before, query, limit }) => {
        const afterValue = nonBlank(after)
        const beforeValue = nonBlank(before)
        const queryValue = nonBlank(query)
        return guardedRead(identity, () =>
          readChatCalendarEvents({
            ...(afterValue ? { after: afterValue } : {}),
            ...(beforeValue ? { before: beforeValue } : {}),
            ...(queryValue ? { query: queryValue } : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(identity ? { databaseIdentity: identity } : {}),
          }),
        )
      },
    }),
  }
}

export type ChatReadTools = ReturnType<typeof createChatReadTools>

export function buildChatReadTools(options: BuildChatReadToolsOptions = {}): ChatReadTools {
  return createChatReadTools(options)
}
