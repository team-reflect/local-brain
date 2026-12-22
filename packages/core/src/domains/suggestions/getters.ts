import { z } from 'zod'
import { db } from '../../db/client'

/** A record cited as evidence for a suggestion, resolved to a display title. */
export interface SuggestionLink {
  recordType: string
  recordId: string
  title: string
}

export const suggestionPayloadSchema = z.object({
  name: z.string().nullable().optional(),
  summary: z.string().nullable().optional(),
  domain: z.string().nullable().optional(),
  kind: z.string().nullable().optional(),
})

/** The proposed-entity fields persisted in `suggestions.payload_json`. */
export type SuggestionPayload = z.infer<typeof suggestionPayloadSchema>

/** An open curation proposal (a project/organization the importer didn't create).
 * Named `CurationSuggestion` to avoid colliding with the extraction pipeline's
 * unrelated `Suggestion` (a proposed memory). */
export interface CurationSuggestion {
  id: string
  /** `create_project` | `create_organization` */
  kind: string
  title: string
  rationale: string | null
  status: string
  payload: SuggestionPayload | null
  links: SuggestionLink[]
  createdAt: string
}

/** Parse and validate `suggestions.payload_json` with Zod; returns null when missing or invalid. */
export function parseSuggestionPayload(raw: string | null): SuggestionPayload | null {
  if (!raw) return null
  try {
    const parsed = suggestionPayloadSchema.safeParse(JSON.parse(raw) as unknown)
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

const UNTITLED = '(untitled)'

interface TitleRow {
  id: string
  title: string | null
}

/** Batched title lookup per citable record type. Archived records still resolve. */
const TITLE_QUERIES: Readonly<Record<string, (ids: readonly string[]) => Promise<TitleRow[]>>> = {
  person: (ids) =>
    db.selectFrom('people').select(['id', 'fullName as title']).where('id', 'in', ids).execute(),
  organization: (ids) =>
    db.selectFrom('organizations').select(['id', 'name as title']).where('id', 'in', ids).execute(),
  project: (ids) =>
    db.selectFrom('projects').select(['id', 'name as title']).where('id', 'in', ids).execute(),
  task: (ids) => db.selectFrom('tasks').select(['id', 'title']).where('id', 'in', ids).execute(),
  document: (ids) =>
    db.selectFrom('documents').select(['id', 'title']).where('id', 'in', ids).execute(),
  interaction: (ids) =>
    db.selectFrom('interactions').select(['id', 'title']).where('id', 'in', ids).execute(),
}

type LinkRef = Pick<SuggestionLink, 'recordType' | 'recordId'>

function linkKey(link: LinkRef): string {
  return `${link.recordType}\0${link.recordId}`
}

/** Titles of cited records keyed by {@link linkKey}, one query per record type present. */
async function loadLinkTitles(links: readonly LinkRef[]): Promise<Map<string, string>> {
  const idsByType = new Map<string, Set<string>>()
  for (const { recordType, recordId } of links) {
    const ids = idsByType.get(recordType) ?? new Set<string>()
    ids.add(recordId)
    idsByType.set(recordType, ids)
  }

  const titles = new Map<string, string>()
  await Promise.all(
    [...idsByType].map(async ([recordType, ids]) => {
      const rows = (await TITLE_QUERIES[recordType]?.([...ids])) ?? []
      for (const { id, title } of rows) {
        if (title !== null) titles.set(linkKey({ recordType, recordId: id }), title)
      }
    }),
  )
  return titles
}

/**
 * Open suggestions, newest first, each with its evidence links resolved to
 * titles. Read-only; the desktop surfaces these for the user to accept/dismiss.
 */
export async function listOpenSuggestions(): Promise<CurationSuggestion[]> {
  const rows = await db
    .selectFrom('suggestions')
    .select(['id', 'kind', 'title', 'rationale', 'status', 'payloadJson', 'createdAt'])
    .where('status', '=', 'open')
    .orderBy('createdAt', 'desc')
    .execute()
  if (rows.length === 0) return []

  const linkRows = await db
    .selectFrom('suggestionLinks')
    .select(['suggestionId', 'recordType', 'recordId'])
    .where(
      'suggestionId',
      'in',
      rows.map((row) => row.id),
    )
    .orderBy('createdAt', 'asc')
    .execute()
  const titles = await loadLinkTitles(linkRows)

  const linksBySuggestion = new Map<string, SuggestionLink[]>()
  for (const link of linkRows) {
    const { suggestionId, recordType, recordId } = link
    const links = linksBySuggestion.get(suggestionId) ?? []
    links.push({ recordType, recordId, title: titles.get(linkKey(link)) ?? UNTITLED })
    linksBySuggestion.set(suggestionId, links)
  }

  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    title: row.title,
    rationale: row.rationale,
    status: row.status,
    payload: parseSuggestionPayload(row.payloadJson),
    links: linksBySuggestion.get(row.id) ?? [],
    createdAt: row.createdAt,
  }))
}
