import { tool } from 'ai'
import { z } from 'zod'
import {
  assertActiveDatabaseIdentity,
  type DatabaseIdentity,
} from '../../db/identity'
import { listProjects } from '../../domains/projects/getters'
import { findIntroPaths } from '../../domains/relationships/intros'
import { searchRecordCandidates } from '../../retrieval/record-candidates'
import type { RelatedRecordRef } from '../../retrieval/related-records'
import { RETRIEVABLE_SOURCE_KINDS } from '../../retrieval/types'
import { trimToNull } from '../../text/normalize'
import { ValidationError } from '../../validation'
import { createChatReadBudget, type ChatRecordDetailBudget } from './read-budget'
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
const DEFAULT_INTRO_PATHS_LIMIT = 8
const MAX_INTRO_PATHS_LIMIT = 15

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
  after: optionalString.describe('Only records on/after this ISO 8601 date.'),
  before: optionalString.describe('Only records on/before this ISO 8601 (UTC) date.'),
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
    ...(after ? { after } : {}),
    ...(before ? { before } : {}),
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
        const projects = await guardedRead(identity, () =>
          listProjects({
            ...(status !== undefined ? { status } : { activeOnly: true }),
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

    find_intro_paths: tool({
      description:
        'Find ranked direct connections and warm-introduction paths (1–3 hops) from the user to a target person or organization across explicit relationships, shared interactions, shared organizations, and shared projects. ' +
        'Resolve the exact targetId with search_records first when needed.',
      inputSchema: z.object({
        targetKind: z
          .enum(['person', 'organization'])
          .describe('Whether the target is a person or an organization.'),
        targetId: z
          .string()
          .trim()
          .min(1)
          .describe('Exact Local Brain record id of the target person or organization.'),
        maxHops: z
          .number()
          .int()
          .min(1)
          .max(3)
          .optional()
          .describe('Max hops from the user: 1 direct, 2 warm intro (default), 3 extended.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_INTRO_PATHS_LIMIT)
          .optional()
          .describe(`Max ranked intro paths to return (default ${DEFAULT_INTRO_PATHS_LIMIT}).`),
      }),
      execute: async ({ targetKind, targetId, maxHops, limit }) => {
        const result = await guardedRead(identity, () =>
          findIntroPaths(
            { kind: targetKind, id: targetId },
            {
              ...(maxHops !== undefined ? { maxHops: maxHops as 1 | 2 | 3 } : {}),
              limit: limit ?? DEFAULT_INTRO_PATHS_LIMIT,
            },
          ),
        )
        return {
          selfId: result.selfId,
          target: {
            recordType: result.target.kind,
            recordId: result.target.id,
            recordRef: `${result.target.kind}:${result.target.id}`,
            name: result.target.name,
            found: result.target.found,
          },
          count: result.paths.length,
          paths: result.paths.map((path) => ({
            hopCount: path.hopCount,
            isDirect: path.isDirect,
            overallScore: path.overallScore,
            strength: path.strength,
            summary: path.summary,
            targetPerson: {
              recordType: 'person' as const,
              recordId: path.targetPerson.id,
              recordRef: `person:${path.targetPerson.id}`,
              name: path.targetPerson.name,
              headline: path.targetPerson.headline,
            },
            ...(path.targetAffiliation
              ? {
                  targetAffiliation: {
                    organizationId: path.targetAffiliation.organizationId,
                    organizationName: path.targetAffiliation.organizationName,
                    title: path.targetAffiliation.title,
                    role: path.targetAffiliation.role,
                    isCurrent: path.targetAffiliation.isCurrent,
                  },
                }
              : {}),
            connectors: path.connectors.map((connector) => ({
              recordType: 'person' as const,
              recordId: connector.id,
              recordRef: `person:${connector.id}`,
              name: connector.name,
              headline: connector.headline,
            })),
            hops: path.hops.map((hop) => ({
              fromPersonId: hop.fromPersonId,
              fromName: hop.fromName,
              toPersonId: hop.toPersonId,
              toName: hop.toName,
              score: hop.score,
              strength: hop.strength,
              summary: hop.summary,
              explicitKinds: hop.explicitKinds,
              sharedInteractionCount: hop.sharedInteractionCount,
              smallGroupInteractionCount: hop.smallGroupInteractionCount,
              ...(hop.latestInteractionId
                ? {
                    latestInteractionId: hop.latestInteractionId,
                    latestInteractionRef: `interaction:${hop.latestInteractionId}`,
                    latestInteractionTitle: hop.latestInteractionTitle,
                  }
                : {}),
              sharedOrganizations: hop.sharedOrganizations,
              sharedProjects: hop.sharedProjects,
            })),
          })),
        }
      },
    }),
  }
}

export type ChatReadTools = ReturnType<typeof createChatReadTools>

export function buildChatReadTools(options: BuildChatReadToolsOptions = {}): ChatReadTools {
  return createChatReadTools(options)
}
