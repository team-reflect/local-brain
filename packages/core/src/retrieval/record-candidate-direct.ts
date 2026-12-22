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

function matchesTerm(value: RawBuilder<unknown>, term: string): RawBuilder<unknown> {
  // GLOB's negated alphanumeric boundary handles every punctuation separator
  // (email @/dots, phone parentheses, slashes, etc.) without an incomplete
  // replacement list. Unicode token sets verify reasons again after selection.
  // The term is class-expanded because lower() leaves accented letters alone.
  if (term.length > MAX_GLOB_NEEDLE_CHARS) {
    return sql`instr(lower(COALESCE(${value}, '')), ${term.toLowerCase()}) > 0`
  }
  return sql`(' ' || lower(COALESCE(${value}, '')) || ' ')
    GLOB ${`*[^0-9a-z]${foldedGlob(term)}[^0-9a-z]*`}`
}

function matchesAnyTerm(value: RawBuilder<unknown>, terms: readonly string[]): RawBuilder<unknown> {
  if (terms.length === 0) return sql`0`
  return sql`(${sql.join(terms.map((term) => matchesTerm(value, term)), sql` OR `)})`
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
  const haystack = sql`COALESCE(${title}, '') || ' ' || ${summary} || ' ' || ${typed}`
  const terms = candidateQueryTerms(query)
  const foldedQuery = fold(query)
  const exactTitle = foldedQuery
    ? sql`CASE WHEN ${foldedNameEquals(title, foldedQuery)} THEN 1 ELSE 0 END`
    : sql`0`
  const titleMatch = matchesAnyTerm(title, terms)
  const summaryMatch = matchesAnyTerm(summary, terms)
  const typedMatch = matchesAnyTerm(typed, terms)
  const coverage = (value: RawBuilder<unknown>): RawBuilder<unknown> => terms.length > 0
    ? sql`(${sql.join(
        terms.map((term) => sql`CASE WHEN ${matchesTerm(value, term)} THEN 1 ELSE 0 END`),
        sql` + `,
      )})`
    : sql`0`
  const titleCoverage = coverage(title)
  const summaryCoverage = coverage(summary)
  const typedCoverage = coverage(typed)
  const quality = sql`CASE
    WHEN ${exactTitle} = 1 THEN 0
    WHEN ${titleMatch} THEN 1
    WHEN ${summaryMatch} THEN 2
    WHEN ${typedMatch} THEN 3
    ELSE 4
  END`
  const termMatches = terms.length > 0
    ? sql`(${sql.join(
        terms.map(
          (term) => sql`CASE WHEN ${matchesTerm(haystack, term)} THEN 1 ELSE 0 END`,
        ),
        sql` + `,
      )})`
    : sql`0`
  const conditions: RawBuilder<unknown>[] = []
  if (terms.length > 0) {
    conditions.push(matchesAnyTerm(haystack, terms))
  }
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
  const order = foldedQuery && options.sort !== 'recency'
    ? sql`${exactTitle} DESC, ${termMatches} DESC, ${titleCoverage} DESC,
      ${summaryCoverage} DESC, ${typedCoverage} DESC, ${quality}, ${date} DESC, r.id`
    : sql`${date} DESC, r.id`
  const result = await sql<DirectRow>`
    SELECT r.id AS "recordId", ${title} AS "title", ${summary} AS "summaryText",
      ${typed} AS "typedText", ${date} AS "recordDate", ${kind} AS "recordKind"
    FROM ${sql.raw(source.table)} r
    WHERE r.archived_at IS NULL ${where}
    ORDER BY ${order}
    LIMIT ${limit}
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
