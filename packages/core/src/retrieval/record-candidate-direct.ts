import { sql, type RawBuilder } from 'kysely'
import { db } from '../db/client'
import { recordDateClauses } from './chunk-sources'
import { foldAccents, foldedGlob, foldedNameEquals, MAX_GLOB_NEEDLE_CHARS } from '../text/accent-fold'
import { candidateQueryTerms, foldedTokens, matchingTerms } from './record-candidate-evidence'
import {
  candidateRecordTime,
  newInternalCandidate,
  type InternalCandidate,
  type RecordCandidateSearchOptions,
} from './record-candidate-types'
import type { SourceRecordType } from './types'

interface DirectRow {
  recordId: string
  title: string | null
  summaryText: string | null
  typedText: string | null
  recordDate: string | null
  recordKind: string | null
}

interface DirectSource {
  recordType: Extract<
    SourceRecordType,
    'person' | 'organization' | 'project' | 'task' | 'document' | 'interaction' | 'memory'
  >
  table: string
  titleColumn: string
  summaryColumns: readonly string[]
  typedColumns: readonly string[]
  dateExpression: string
  /** Planning dates, which are calendar days rather than instants. */
  planColumns?: readonly string[]
  kindColumn?: string
}

const DIRECT_SOURCES: readonly DirectSource[] = [
  {
    recordType: 'person',
    table: 'people',
    titleColumn: 'full_name',
    summaryColumns: ['headline', 'summary', 'notes'],
    typedColumns: [
      'preferred_name',
      'primary_email',
      'primary_phone',
      'location',
      'city',
      'region',
      'country',
      'current_title',
      'current_department',
      'role_family',
      'seniority',
    ],
    dateExpression: 'COALESCE(r.last_interaction_at, r.updated_at)',
  },
  {
    recordType: 'organization',
    table: 'organizations',
    titleColumn: 'name',
    summaryColumns: ['headline', 'summary', 'notes'],
    typedColumns: ['kind', 'domain', 'website', 'industry', 'location', 'hq_city', 'hq_region', 'hq_country'],
    dateExpression: 'r.updated_at',
  },
  {
    recordType: 'project',
    table: 'projects',
    titleColumn: 'name',
    summaryColumns: ['summary', 'notes'],
    typedColumns: ['status', 'kind'],
    dateExpression: 'COALESCE(r.completed_on, r.target_date, r.updated_at)',
    planColumns: ['completed_on', 'target_date'],
  },
  {
    recordType: 'task',
    table: 'tasks',
    titleColumn: 'title',
    summaryColumns: ['description'],
    typedColumns: ['status'],
    dateExpression: 'COALESCE(r.due_at, r.scheduled_for, r.updated_at)',
    planColumns: ['due_at', 'scheduled_for'],
  },
  {
    recordType: 'document',
    table: 'documents',
    titleColumn: 'title',
    summaryColumns: ['summary'],
    typedColumns: ['kind', 'mime_type', 'original_url'],
    dateExpression: 'COALESCE(r.occurred_at, r.authored_at, r.updated_at)',
  },
  {
    recordType: 'interaction',
    table: 'interactions',
    titleColumn: 'title',
    summaryColumns: ['summary'],
    typedColumns: ['kind', 'location', 'original_url'],
    dateExpression: 'COALESCE(r.occurred_at, r.updated_at)',
    kindColumn: 'kind',
  },
  {
    recordType: 'memory',
    table: 'memories',
    titleColumn: 'claim',
    summaryColumns: [],
    typedColumns: ['kind'],
    dateExpression: 'COALESCE(r.valid_from, r.updated_at)',
    kindColumn: 'kind',
  },
]

function fold(value: string | null | undefined): string {
  return foldAccents(value ?? '').trim().replace(/\s+/g, ' ')
}

function hasTokenPhrase(valueTokens: readonly string[], terms: readonly string[]): boolean {
  if (terms.length < 2 || valueTokens.length < terms.length) return false
  const folded = terms.map(foldAccents)
  return valueTokens.some((_, index) =>
    folded.every((term, termIndex) => valueTokens[index + termIndex] === term),
  )
}

/** Lowercase text padded with spaces, so a term at either end still has a boundary. */
function paddedText(value: RawBuilder<unknown>): RawBuilder<unknown> {
  return sql`' ' || lower(COALESCE(${value}, '')) || ' '`
}

/** SQL 0/1: whether a {@link paddedText} column contains `term` as a whole token. */
function matchesTerm(column: string, term: string): RawBuilder<unknown> {
  const text = sql.raw(column)
  if (term.length > MAX_GLOB_NEEDLE_CHARS) {
    return sql`instr(${text}, ${term.toLowerCase()}) > 0`
  }
  // GLOB's negated alphanumeric boundary handles every punctuation separator
  // (email @/dots, phone parentheses, slashes, etc.) without an incomplete
  // replacement list. Unicode token sets verify reasons again after selection.
  // The term is class-expanded because lower() leaves accented letters alone.
  // That is slow, and ASCII text can only match the plain folded term, so rule
  // most of it out with instr() first. CASE, unlike AND, skips the GLOB.
  return sql`CASE WHEN instr(${text}, ${foldAccents(term)}) > 0 OR octet_length(${text}) > length(${text})
    THEN ${text} GLOB ${`*[^0-9a-z]${foldedGlob(term)}[^0-9a-z]*`} ELSE 0 END`
}

function concatenatedColumns(columns: readonly string[]): RawBuilder<unknown> {
  if (columns.length === 0) return sql`''`
  return sql.raw(columns.map((column) => `COALESCE(r.${column}, '')`).join(" || ' ' || "))
}

function sourceAllowed(source: DirectSource, options: RecordCandidateSearchOptions): boolean {
  const recordTypes = options.recordTypes ?? (options.recordType ? [options.recordType] : undefined)
  if (recordTypes?.length && !recordTypes.includes(source.recordType)) return false
  return !(options.kinds?.length && source.recordType !== 'interaction')
}

async function directSourceHits(
  source: DirectSource,
  query: string,
  options: RecordCandidateSearchOptions,
  allowed: ReadonlySet<string> | undefined,
  limit: number,
): Promise<InternalCandidate[]> {
  const title = sql.raw(`r.${source.titleColumn}`)
  const summary = concatenatedColumns(source.summaryColumns)
  const typed = concatenatedColumns(source.typedColumns)
  const date = sql.raw(source.dateExpression)
  const kind = source.kindColumn ? sql.raw(`r.${source.kindColumn}`) : sql`NULL`
  const terms = candidateQueryTerms(query)
  const foldedQuery = fold(query)
  const exactTitle = foldedQuery
    ? sql`CASE WHEN ${foldedNameEquals(title, foldedQuery)} THEN 1 ELSE 0 END`
    : sql`0`
  const conditions: RawBuilder<unknown>[] = []
  // An unplanned record falls back to `updated_at`, which is an instant.
  const plansByDay = source.planColumns
    ? sql.raw(source.planColumns.map((column) => `r.${column} IS NOT NULL`).join(' OR '))
    : sql`0`
  conditions.push(...recordDateClauses(date, plansByDay, options))
  if (options.kinds?.length && source.recordType === 'interaction') {
    conditions.push(sql`${kind} IN (${sql.join(options.kinds.map((value) => sql`${value}`))})`)
  }
  if (allowed) {
    const prefix = `${source.recordType}:`
    const ids = [...allowed].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length))
    conditions.push(ids.length > 0 ? sql`r.id IN (${sql.join(ids.map((id) => sql`${id}`))})` : sql`0`)
  }
  const where = conditions.length > 0 ? sql`AND ${sql.join(conditions, sql` AND `)}` : sql``
  const texts = terms.length > 0
    ? sql`, ${paddedText(title)} AS title_text, ${paddedText(summary)} AS summary_text,
        ${paddedText(typed)} AS typed_text`
    : sql``
  // Matching text is the expensive part, so test each field against each term
  // once per row. `hits` packs the four counts the ranking needs into 10-bit
  // fields (SQLite's expression depth limit keeps queries under 1000 terms);
  // a column per flag would hit its column limit on long queries.
  const hits = terms.length > 0
    ? sql`(${sql.join(
        terms.map((term) => sql`(
          SELECT t + (s << 10) + (y << 20) + ((t OR s OR y) << 30)
          FROM (SELECT ${matchesTerm('title_text', term)} AS t,
            ${matchesTerm('summary_text', term)} AS s, ${matchesTerm('typed_text', term)} AS y)
        )`),
        sql` + `,
      )})`
    : sql`0`
  const titleCoverage = sql`(hit.hits & 1023)`
  const summaryCoverage = sql`((hit.hits >> 10) & 1023)`
  const typedCoverage = sql`((hit.hits >> 20) & 1023)`
  const termMatches = sql`(hit.hits >> 30)`
  const quality = sql`CASE
    WHEN hit."exactTitle" = 1 THEN 0
    WHEN ${titleCoverage} > 0 THEN 1
    WHEN ${summaryCoverage} > 0 THEN 2
    WHEN ${typedCoverage} > 0 THEN 3
    ELSE 4
  END`
  const order = foldedQuery && options.sort !== 'recency'
    ? sql`hit."exactTitle" DESC, ${termMatches} DESC, ${titleCoverage} DESC,
      ${summaryCoverage} DESC, ${typedCoverage} DESC, ${quality}, hit."recordDate" DESC, hit.id`
    : sql`hit."recordDate" DESC, hit.id`
  const result = await sql<DirectRow>`
    WITH fields AS MATERIALIZED (
      SELECT r.id AS id, ${exactTitle} AS "exactTitle", ${date} AS "recordDate"${texts}
      FROM ${sql.raw(source.table)} r
      WHERE r.archived_at IS NULL ${where}
    ), flagged AS MATERIALIZED (
      SELECT id, "exactTitle", "recordDate", ${hits} AS hits
      FROM fields
    ), ranked AS MATERIALIZED (
      SELECT hit.*
      FROM flagged AS hit
      ${terms.length > 0 ? sql`WHERE hit.hits > 0` : sql``}
      ORDER BY ${order}
      LIMIT ${limit}
    )
    SELECT r.id AS "recordId", ${title} AS "title", ${summary} AS "summaryText",
      ${typed} AS "typedText", hit."recordDate" AS "recordDate", ${kind} AS "recordKind"
    FROM ranked AS hit JOIN ${sql.raw(source.table)} r ON r.id = hit.id
    ORDER BY ${order}
  `.execute(db)

  const candidates = result.rows.map((row) => {
    const candidate = newInternalCandidate(source.recordType, row.recordId, row.title, row.recordDate, [])
    if (!foldedQuery) {
      candidate.matchReasons = ['recent']
      return candidate
    }
    const titleTokenList = foldedTokens(row.title ?? '')
    const summaryTokenList = foldedTokens(row.summaryText ?? '')
    const typedTokenList = foldedTokens(row.typedText ?? '')
    const titleTokens = new Set(titleTokenList)
    const summaryTokens = new Set(summaryTokenList)
    const typedTokens = new Set(typedTokenList)
    const fieldTokens = new Set([...titleTokens, ...summaryTokens, ...typedTokens])
    candidate.exactTitle = fold(row.title) === foldedQuery
    const titleMatch = matchingTerms(titleTokens, terms).length > 0
    const summaryMatch = matchingTerms(summaryTokens, terms).length > 0
    const typedMatch = matchingTerms(typedTokens, terms).length > 0
    candidate.matchReasons = [
      ...(candidate.exactTitle ? ['exact_title'] : []),
      ...(!candidate.exactTitle && titleMatch ? ['title'] : []),
      ...(summaryMatch ? ['summary'] : []),
      ...(typedMatch ? ['typed_field'] : []),
    ]
    candidate.fieldMatchedTerms = matchingTerms(fieldTokens, terms)
    candidate.matchedTerms = [...candidate.fieldMatchedTerms]
    candidate.termMatches = candidate.fieldMatchedTerms.length
    candidate.quality = candidate.exactTitle
      ? 0
      : hasTokenPhrase(titleTokenList, terms)
        ? 1
        : titleMatch
          ? 2
          : hasTokenPhrase(summaryTokenList, terms)
            ? 3
            : summaryMatch
              ? 4
              : typedMatch ? 5 : 6
    return candidate
  })
  return candidates.sort(
    options.sort === 'recency'
      ? (a, b) => candidateRecordTime(b.date) - candidateRecordTime(a.date)
      : compareDirect,
  )
}

function compareRecency(a: InternalCandidate, b: InternalCandidate): number {
  return candidateRecordTime(b.date) - candidateRecordTime(a.date)
    || compareDirect(a, b)
}

function compareDirect(a: InternalCandidate, b: InternalCandidate): number {
  return Number(b.exactTitle) - Number(a.exactTitle)
    || b.termMatches - a.termMatches
    || a.quality - b.quality
    || candidateRecordTime(b.date) - candidateRecordTime(a.date)
}

/** Search every direct record source concurrently and merge its ranked rows. */
export async function searchDirectRecordCandidates(
  query: string,
  options: RecordCandidateSearchOptions,
  allowed: ReadonlySet<string> | undefined,
  limit: number,
): Promise<InternalCandidate[]> {
  const lists = await Promise.all(
    DIRECT_SOURCES.filter((source) => sourceAllowed(source, options)).map((source) =>
      directSourceHits(source, query, options, allowed, limit),
    ),
  )
  const comparator = options.sort === 'recency' ? compareRecency : compareDirect
  return lists.flat().sort(comparator).slice(0, limit)
}
