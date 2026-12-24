/**
 * Leaf types and pure helpers shared across retrieval, embeddings, relations,
 * and AI chat tools. Keeping these in a dependency-free module breaks all
 * type-only cycles between `retrieval/*` and `embeddings/*`.
 */

export type RetrievalMode = 'lexical' | 'semantic' | 'hybrid'

/**
 * Result ordering. `relevance` ranks by match quality (bm25 / vector distance,
 * recency-weighted); `recency` orders strictly newest-first and is treated as
 * chronological — it stays lexical/browse so a semantic re-rank can't fight the
 * order. Defaults to `relevance` when a query is present, `recency` when browsing.
 */
export type SortMode = 'relevance' | 'recency'

/** Non-empty tuple of every source record kind indexed into `content_chunks`. */
export const RETRIEVABLE_SOURCE_KINDS = [
  'person',
  'organization',
  'organization_profile',
  'project',
  'task',
  'document',
  'interaction',
  'interaction_transcript',
  'ai_note',
  'extracted_fact',
  'memory',
  'asset',
] as const

export type SourceRecordType = (typeof RETRIEVABLE_SOURCE_KINDS)[number]

/** Source kinds with an existing desktop detail route (also linkable/previewable). */
export type NavigableRecordType =
  | 'person'
  | 'organization'
  | 'project'
  | 'task'
  | 'document'
  | 'interaction'
  | 'asset'

export interface RetrievedChunk {
  chunkId: string
  text: string
  /** A highlighted excerpt around the match (FTS5 snippet), or a plain preview. */
  snippet: string
  recordType: SourceRecordType
  recordId: string
  recordTitle: string | null
  /** Existing detail record that should open for this source, when known. */
  navigationRecordType?: NavigableRecordType | null
  navigationRecordId?: string | null
  /** The owning record's event date (ISO 8601), or null when undated. */
  recordDate: string | null
  /** Kind of an interaction-backed chunk's interaction (e.g. `email`), when known. */
  interactionKind?: string | null
  chunkIndex: number
  /** Combined rank; higher is better. Scale depends on mode (lexical vs RRF). */
  score: number
  /** Lexical relevance in [0, 1]; 0 for a semantic-only hit. */
  lexicalScore: number
  /** Cosine similarity in [0, 1] when a vector contributed; absent otherwise. */
  semanticScore?: number
}

/** Standard RRF damping constant. Larger = flatter contribution per rank. */
export const RRF_K = 60

/** Epoch millis for a record date, or -Infinity when missing/unparseable. */
export function recordTime(date: string | null): number {
  if (!date) return Number.NEGATIVE_INFINITY
  const parsed = Date.parse(date)
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

/**
 * Expand a date-only upper bound to the end of that day so a `<=` string
 * comparison still includes records timestamped later on the same day. Without
 * this, `before: '2026-06-18'` would drop a record at `2026-06-18T09:00:00Z`
 * because `'2026-06-18T09:00:00Z' <= '2026-06-18'` is false. Full timestamps
 * pass through untouched.
 */
export function inclusiveUpperBound(before: string): string {
  return DATE_ONLY.test(before) ? `${before}T23:59:59.999Z` : before
}
