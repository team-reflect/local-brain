import type { RetrievedChunk } from '../retrieval/types'
import { embedQuery, embedStatus } from './commands'
import { isEmbedReady } from './model'
import { semanticHits, type SemanticHitOptions } from './semantic'
import { isEmbeddingsEnabled } from './status'

/**
 * Whether semantic search can serve a query now: the user has enabled it and the
 * runtime is ready. The setting is checked first, so a disabled feature never
 * touches a model that is still loaded. Any failure counts as not ready.
 */
export async function isSemanticSearchReady(): Promise<boolean> {
  try {
    return (await isEmbeddingsEnabled()) && isEmbedReady(await embedStatus())
  } catch {
    return false
  }
}

/**
 * Embed `query` and return its nearest chunks, or `null` when vectors contribute
 * nothing. Rejects on a runtime error; check {@link isSemanticSearchReady} first.
 */
export async function embedAndFindHits(
  query: string,
  options: SemanticHitOptions,
): Promise<RetrievedChunk[] | null> {
  const vector = await embedQuery(query)
  if (vector.length === 0) return null
  const hits = await semanticHits(vector, options)
  return hits.length > 0 ? hits : null
}

/**
 * Semantic hits for `query`, or `null` when semantic search is off, not ready,
 * failing, or finds nothing close enough. Never rejects, so callers can always
 * fall back to lexical results.
 */
export async function semanticHitsIfReady(
  query: string,
  options: SemanticHitOptions,
): Promise<RetrievedChunk[] | null> {
  if (!(await isSemanticSearchReady())) return null
  try {
    return await embedAndFindHits(query, options)
  } catch {
    return null
  }
}
