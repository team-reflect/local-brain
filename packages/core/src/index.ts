export {
  APP_ERROR_KINDS,
  type AppError,
  type AppErrorKind,
  isAppError,
  toAppError,
} from './errors'
export { ValidationError, requireText } from './validation'
export {
  normalizeName,
  normalizeEmail,
  normalizeDomain,
  squish,
  trimToNull,
} from './text/normalize'
export { stripImportArtifacts } from './text/ingestion-noise'
export { safeSlice } from './text/safe-slice'
export { sanitizeSnippet, type SanitizeSnippetOptions } from './text/sanitize-snippet'
export { formatInteractionNotes } from './text/format-interaction-notes'

export * from './ipc'
export * from './db'

// Record domains
export * from './domains/people'
export * from './domains/projects'
export * from './domains/suggestions'
export * from './domains/tasks'
export * from './domains/documents'
export * from './domains/interactions'
export * from './domains/calendar'
export * from './domains/assets'
export * from './domains/organizations'
export * from './domains/sources'
export * from './domains/memories'
export * from './domains/relations'
export * from './domains/citations'
export * from './domains/chat'
export * from './domains/relationships'
export * from './domains/brains'
export * from './domains/settings'
export * from './domains/maintenance'

// Cross-cutting engines
export {
  retrieve,
  searchRecordCandidates,
  globalSearch,
  paletteSearch,
  parseSearchQuery,
  toMatchQuery,
  toLikePattern,
  lexicalScore,
  recencyScore,
  combineScore,
  RECENCY_HALF_LIFE_DAYS,
  RETRIEVABLE_SOURCE_KINDS,
  type RetrievalMode,
  type RetrievalResult,
  type RetrievedChunk,
  type RetrieveOptions,
  type RecordCandidate,
  type RecordCandidateEvidence,
  type RecordCandidateSearchOptions,
  type RecordCandidateSearchResult,
  type RelatedRecordRef,
  type NavigableRecordType,
  type SourceRecordType as RetrievalSourceType,
  type SearchHit,
  type SearchOptions,
  type ParsedSearchQuery,
  type RankInputs,
} from './retrieval'
export * from './embeddings'
export * from './ai'
export * from './ai/chat'
export * from './reports'
export * from './onboarding'
export * from './ingest'
export * from './extraction'
export {
  getGraph,
  type Graph,
  type GraphNode,
  type GraphEdge,
  type GraphNodeKind,
  type GraphEdgeKind,
} from './graph/getters'
export { seedDemoData, type SeedResult } from './seed/seed'
