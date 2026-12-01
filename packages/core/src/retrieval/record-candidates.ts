import { toMatchQuery } from './match-query'
import {
  browseChunkCandidates,
  buildChunkFilters,
  lexicalChunkCandidates,
  semanticChunkCandidates,
} from './record-candidate-chunks'
import { searchDirectRecordCandidates } from './record-candidate-direct'
import { candidateQueryTerms } from './record-candidate-evidence'
import { filterRelated, fuseRecordLists } from './record-candidate-fusion'
import type {
  RecordCandidateSearchOptions,
  RecordCandidateSearchResult,
} from './record-candidate-types'
import { relatedRecordKeys } from './related-records'

export { fuseRecordLists } from './record-candidate-fusion'
export type {
  RecordCandidate,
  RecordCandidateEvidence,
  RecordCandidateSearchOptions,
  RecordCandidateSearchResult,
} from './record-candidate-types'

const DEFAULT_LIMIT = 12
const CANDIDATE_MULTIPLIER = 4

function hasStructuralFilters(options: RecordCandidateSearchOptions): boolean {
  return Boolean(
    options.recordType ||
      options.recordTypes?.length ||
      options.kinds?.length ||
      options.after ||
      options.before ||
      options.relatedTo?.length,
  )
}

/**
 * Search at record granularity for grounded Chat and other agent workflows.
 * Direct names/titles/summaries/typed fields and chunk lexical/semantic signals
 * are ranked independently, collapsed to unique records, then combined with
 * scale-free RRF. Recency is a tie-break (or the explicit chronological sort),
 * never an absolute number mixed with SQLite's corpus-dependent BM25 scale.
 */
export async function searchRecordCandidates(
  query: string,
  options: RecordCandidateSearchOptions = {},
): Promise<RecordCandidateSearchResult> {
  const mode = options.mode ?? 'hybrid'
  const sort = options.sort ?? 'relevance'
  const limit = Math.max(1, options.limit ?? DEFAULT_LIMIT)
  const candidateLimit = limit * CANDIDATE_MULTIPLIER
  const terms = candidateQueryTerms(query)
  // Keep the raw query as a safe FTS fallback when normalization intentionally
  // removes every ranking term; structural browsing still handles empty input.
  const match = toMatchQuery(terms.length > 0 ? terms.join(' ') : query, { op: 'or' })
  if (!match && !hasStructuralFilters(options)) {
    return { query, mode, semanticAvailable: false, candidates: [] }
  }

  // Resolve relationship ids before any text query applies its LIMIT. Filtering
  // a capped global result afterwards can miss the one older/selective related
  // record behind a page of newer unrelated matches.
  const allowed = await relatedRecordKeys(options.relatedTo)
  if (allowed?.size === 0) {
    return { query, mode, semanticAvailable: false, candidates: [] }
  }
  const filters = buildChunkFilters(options, allowed)
  const directPromise = searchDirectRecordCandidates(query, options, allowed, candidateLimit)
  const lexicalPromise = match
    ? lexicalChunkCandidates(query, match, filters, sort, candidateLimit)
    : browseChunkCandidates(filters, candidateLimit)
  const semanticPromise = match && mode !== 'lexical' && sort !== 'recency'
    ? semanticChunkCandidates(query, filters, candidateLimit)
    : Promise.resolve(null)
  // The direct, FTS, and embedding legs are independent once relation ids have
  // been resolved. Run them concurrently to keep Chat latency near the slowest
  // leg rather than the sum of all three.
  const [direct, lexical, semantic] = await Promise.all([
    directPromise,
    lexicalPromise,
    semanticPromise,
  ])
  const semanticAvailable = Boolean(semantic?.length)
  const lexicalNeeded = mode !== 'semantic' || !semanticAvailable || !match
  const lists = [
    filterRelated(direct, allowed),
    ...(lexicalNeeded ? [filterRelated(lexical, allowed)] : []),
    ...(semantic ? [filterRelated(semantic, allowed)] : []),
  ]

  return {
    query,
    mode,
    semanticAvailable,
    candidates: fuseRecordLists(lists, sort, query).slice(0, limit),
  }
}
