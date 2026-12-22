import { sql } from 'kysely'
import { db } from '../db/client'
import { embedQuery, embedStatus } from '../embeddings/commands'
import { isEmbedReady } from '../embeddings/model'
import { semanticHits } from '../embeddings/semantic'
import { isEmbeddingsEnabled } from '../embeddings/status'
import { sanitizeSnippet } from '../text/sanitize-snippet'
import {
  chunkFilterClauses,
  chunkNavigationRecordId,
  chunkNavigationRecordType,
  chunkRecordDate,
  chunkRecordJoins,
  chunkRecordTitle,
  chunkVisibilityFilter,
  type ChunkFilters,
} from './chunk-sources'
import {
  candidateQueryTerms,
  foldedTokens,
  hasQuantitativeIntent,
  matchingTerms,
  selectCandidateEvidence,
  type CandidateEvidenceHit,
} from './record-candidate-evidence'
import {
  newInternalCandidate,
  type InternalCandidate,
  type RecordCandidateSearchOptions,
} from './record-candidate-types'
import type { SortMode } from './types'

interface ChunkRow extends CandidateEvidenceHit {
  contentHash: string | null
  bm25: number
  termMatches: number
  answerStrength: number
}

const MAX_EVIDENCE = 2
const LEXICAL_EVIDENCE_POOL_SIZE = 4
const SEMANTIC_EVIDENCE_POOL_SIZE = 4

export function buildChunkFilters(
  options: RecordCandidateSearchOptions,
  allowed: ReadonlySet<string> | undefined,
): ChunkFilters {
  const recordTypes = options.recordTypes ?? (options.recordType ? [options.recordType] : undefined)
  return {
    ...(recordTypes?.length ? { recordTypes } : {}),
    ...(options.kinds?.length ? { kinds: options.kinds } : {}),
    ...(options.after ? { after: options.after } : {}),
    ...(options.before ? { before: options.before } : {}),
    ...(options.afterDay ? { afterDay: options.afterDay } : {}),
    ...(options.beforeDay ? { beforeDay: options.beforeDay } : {}),
    ...(allowed ? { recordKeys: [...allowed] } : {}),
  }
}

function preview(text: string, max = 240): string {
  return sanitizeSnippet(text, { maxLength: max })
}

function quantitativePreview(
  text: string,
  valueStart: number | null,
  valueEnd: number | null,
  max = 320,
): string {
  const trimmed = text.trim()
  if (trimmed.length <= max) return trimmed
  if (valueStart === null || valueEnd === null) return preview(trimmed, max)
  const center = Math.floor((valueStart + valueEnd) / 2)
  const start = Math.max(0, Math.min(text.length - max, center - Math.floor(max / 2)))
  const end = Math.min(text.length, start + max)
  return `${start > 0 ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`
}

export function scoreCandidateEvidence(candidate: InternalCandidate, query: string): void {
  const selected = selectCandidateEvidence(candidate.evidencePool, query, MAX_EVIDENCE)
  const evidenceTerms = selected.flatMap((item) => item.matchedTerms)
  candidate.matchedTerms = [...new Set([...candidate.fieldMatchedTerms, ...evidenceTerms])]
  candidate.termMatches = candidate.matchedTerms.length
  candidate.answerStrength = Math.max(0, ...selected.map((item) => item.answerStrength))
  candidate.evidence = selected.map(({
    hit,
    answerStrength,
    answerValueStart,
    answerValueEnd,
  }) => ({
    chunkId: hit.chunkId,
    chunkIndex: Number(hit.chunkIndex),
    snippet: answerStrength > 0
      ? quantitativePreview(hit.text, answerValueStart, answerValueEnd)
      : (hit.snippet ? sanitizeSnippet(hit.snippet) : preview(hit.text)),
  }))
}

function collapseChunkHits(
  hits: readonly CandidateEvidenceHit[],
  reason: 'chunk_lexical' | 'chunk_semantic' | 'recent',
  query = '',
): InternalCandidate[] {
  const grouped = new Map<string, CandidateEvidenceHit[]>()
  for (const hit of hits) {
    const key = `${hit.recordType}:${hit.recordId}`
    const recordHits = grouped.get(key) ?? []
    recordHits.push(hit)
    grouped.set(key, recordHits)
  }

  return [...grouped.values()].map((recordHits) => {
    const first = recordHits[0]!
    const navigation = first.navigationRecordType && first.navigationRecordId
      ? { recordType: first.navigationRecordType, recordId: first.navigationRecordId }
      : null
    const candidate = newInternalCandidate(
      first.recordType,
      first.recordId,
      first.recordTitle,
      first.recordDate,
      [reason],
      navigation,
    )
    const titleTokens = new Set(foldedTokens(first.recordTitle ?? ''))
    candidate.fieldMatchedTerms = matchingTerms(titleTokens, candidateQueryTerms(query))
    candidate.evidencePool = [...recordHits]
    scoreCandidateEvidence(candidate, query)
    return candidate
  })
}

export async function lexicalChunkCandidates(
  query: string,
  match: string,
  filters: ChunkFilters,
  sort: SortMode,
  limit: number,
): Promise<InternalCandidate[]> {
  const terms = candidateQueryTerms(query)
  const quantitativeIntent = hasQuantitativeIntent(query, terms)
  const termMatches = terms.length > 0
    ? sql<number>`(${sql.join(
        terms.map((term) => sql`CASE WHEN cc.rowid IN (
          SELECT token_hits.rowid
          FROM content_chunks_fts AS token_hits
          WHERE content_chunks_fts MATCH ${`"${term}"`}
        ) THEN 1 ELSE 0 END`),
        sql` + `,
      )})`
    : sql<number>`0`
  const answerMatch = quantitativeIntent
    ? sql<number>`CASE
        WHEN cc.text GLOB '*[0-9]*%*'
          OR ((instr(cc.text, '$') > 0 OR instr(cc.text, '£') > 0 OR instr(cc.text, '€') > 0)
            AND cc.text GLOB '*[0-9]*') THEN 3
        WHEN cc.text GLOB '*[0-9]*.[0-9]*' THEN 2
        WHEN cc.text GLOB '*[0-9]*' THEN 1
        ELSE 0
      END`
    : sql<number>`0`
  const normalizedContent = sql<string>`lower(trim(replace(replace(replace(replace(replace(
    cc.text, char(13), ' '), char(10), ' '), char(9), ' '), '  ', ' '), '  ', ' ')))`
  const bestOrder = sort === 'recency'
    ? sql`MAX("recordDate") DESC`
    : sql`MAX("evidenceScore") DESC, MAX("termMatches") DESC, MIN(bm25) ASC`
  const outerOrder = sort === 'recency'
    ? sql`selected.bestRecordDate DESC, selected.bm25`
    : sql`selected.bestEvidenceScore DESC, selected.bestTermMatches DESC,
        selected."evidenceScore" DESC, selected.bm25`
  const result = await sql<ChunkRow>`
    WITH matching AS MATERIALIZED (
      SELECT
        cc.rowid AS "chunkRowid",
        cc.id AS "chunkId",
        cc.text AS "text",
        cc.content_hash AS "contentHash",
        COALESCE(NULLIF(cc.content_hash, ''), NULLIF(${normalizedContent}, ''), cc.id) AS "evidenceKey",
        cc.record_type AS "recordType",
        cc.record_id AS "recordId",
        cc.chunk_index AS "chunkIndex",
        ${chunkRecordTitle} AS "recordTitle",
        ${chunkRecordDate} AS "recordDate",
        ${chunkNavigationRecordType} AS "navigationRecordType",
        ${chunkNavigationRecordId} AS "navigationRecordId",
        ${termMatches} AS "termMatches",
        ${answerMatch} AS "answerStrength",
        bm25(content_chunks_fts) AS bm25
      FROM content_chunks_fts
      JOIN content_chunks cc ON cc.rowid = content_chunks_fts.rowid
      ${chunkRecordJoins}
      WHERE content_chunks_fts MATCH ${match}
        AND ${chunkVisibilityFilter}
        ${chunkFilterClauses(filters)}
    ), scored AS (
      SELECT matching.*, "termMatches" * 3 + "answerStrength" * 2 AS "evidenceScore"
      FROM matching
    ), deduplicated AS (
      SELECT scored.*, ROW_NUMBER() OVER (
        PARTITION BY "recordType", "recordId", "evidenceKey"
        ORDER BY "evidenceScore" DESC, "answerStrength" DESC, "termMatches" DESC, bm25, "chunkIndex"
      ) AS duplicateRank
      FROM scored
    ), unique_matching AS MATERIALIZED (
      SELECT *
      FROM deduplicated
      WHERE duplicateRank = 1
    ), best AS (
      SELECT "recordType", "recordId", MAX("evidenceScore") AS bestEvidenceScore,
        MAX("termMatches") AS bestTermMatches,
        MAX("recordDate") AS "recordDate"
      FROM unique_matching
      GROUP BY "recordType", "recordId"
      ORDER BY ${bestOrder}
      LIMIT ${limit}
    ), selected AS (
      SELECT unique_matching.*, best.bestEvidenceScore, best.bestTermMatches,
        best."recordDate" AS bestRecordDate,
        ROW_NUMBER() OVER (
          PARTITION BY unique_matching."recordType", unique_matching."recordId"
          ORDER BY unique_matching."evidenceScore" DESC, unique_matching."answerStrength" DESC,
            unique_matching."termMatches" DESC, unique_matching.bm25, unique_matching."chunkIndex"
        ) AS evidenceRank
      FROM unique_matching
      JOIN best USING ("recordType", "recordId")
    )
    SELECT selected.*, (
      -- Built only for returned rows: a snippet re-reads and tokenizes its whole chunk.
      SELECT snippet(content_chunks_fts, 0, '[', ']', '…', 12)
      FROM content_chunks_fts
      WHERE content_chunks_fts MATCH ${match} AND content_chunks_fts.rowid = selected."chunkRowid"
    ) AS "snippet"
    FROM selected
    WHERE selected.evidenceRank <= ${LEXICAL_EVIDENCE_POOL_SIZE}
    ORDER BY ${outerOrder}
  `.execute(db)
  return collapseChunkHits(result.rows, 'chunk_lexical', query)
}

export async function browseChunkCandidates(
  filters: ChunkFilters,
  limit: number,
): Promise<InternalCandidate[]> {
  const result = await sql<ChunkRow>`
    WITH first_chunks AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY record_type, record_id ORDER BY chunk_index) AS rn
      FROM content_chunks
    )
    SELECT
      cc.id AS "chunkId",
      cc.text AS "text",
      cc.content_hash AS "contentHash",
      cc.text AS "snippet",
      cc.record_type AS "recordType",
      cc.record_id AS "recordId",
      cc.chunk_index AS "chunkIndex",
      ${chunkRecordTitle} AS "recordTitle",
      ${chunkRecordDate} AS "recordDate",
      ${chunkNavigationRecordType} AS "navigationRecordType",
      ${chunkNavigationRecordId} AS "navigationRecordId",
      0 AS bm25,
      0 AS "termMatches",
      0 AS "answerStrength"
    FROM first_chunks cc
    ${chunkRecordJoins}
    WHERE cc.rn = 1
      AND ${chunkVisibilityFilter}
      ${chunkFilterClauses(filters)}
    ORDER BY ${chunkRecordDate} DESC
    LIMIT ${limit}
  `.execute(db)
  return collapseChunkHits(result.rows, 'recent')
}

export async function semanticChunkCandidates(
  query: string,
  filters: ChunkFilters,
  limit: number,
): Promise<InternalCandidate[] | null> {
  try {
    if (!(await isEmbeddingsEnabled())) return null
    const status = await embedStatus()
    if (!isEmbedReady(status)) return null
    const vector = await embedQuery(query)
    if (vector.length === 0) return null
    const hits = await semanticHits(vector, {
      limit: limit * 2,
      filters,
      minUniqueRecords: limit,
      maxChunksPerRecord: SEMANTIC_EVIDENCE_POOL_SIZE,
    })
    if (hits.length === 0) return null
    return collapseChunkHits(hits, 'chunk_semantic', query).slice(0, limit)
  } catch {
    return null
  }
}
