import { z } from 'zod'
import { call } from '../ipc/invoke'
import { type EmbedStatus, embedStatusSchema } from './model'

/**
 * Typed bindings for the Rust embedding commands (Reflect-embeddings port).
 * Every call funnels through the validated `call()` boundary; the UI and the
 * pipeline never reach for the bridge directly.
 *
 * Asymmetric native boundary: `embedQuery` encodes a search query with the
 * query prompt and returns its vector for KNN, while `embedChunks` encodes
 * document chunks with the document prompt and persists `chunk_embeddings` +
 * `chunk_vectors` directly in Rust so batch vectors never cross IPC back to JS.
 */

const chunkToEmbedSchema = z.object({
  chunkId: z.string().min(1),
  contentHash: z.string().min(1),
  text: z.string(),
})

/** One content chunk to embed with the document prompt and persist natively. */
export type ChunkToEmbed = z.infer<typeof chunkToEmbedSchema>

const embedQueryPayloadSchema = z.object({
  text: z.string(),
})

const embedChunksPayloadSchema = z.object({
  expectedDatabasePath: z.string().min(1),
  expectedGeneration: z.number().int().nonnegative(),
  chunks: z.array(chunkToEmbedSchema),
})

const vectorSchema = z.array(z.number())
const affectedSchema = z.number().int().nonnegative()
const embeddingDatabaseIdentitySchema = z.object({
  databasePath: z.string().min(1),
  generation: z.number().int().nonnegative(),
})

/** Exact active connection an asynchronous embedding pass is bound to. */
export type EmbeddingDatabaseIdentity = z.infer<typeof embeddingDatabaseIdentitySchema>

/** Current runtime status (carries live download progress). Poll this. */
export function embedStatus(): Promise<EmbedStatus> {
  return call('embed_status', {}, embedStatusSchema)
}

/** Capture the active database path + monotonic connection generation. */
export function embedDatabaseIdentity(): Promise<EmbeddingDatabaseIdentity> {
  return call('embed_database_identity', {}, embeddingDatabaseIdentitySchema)
}

/** Structural identity comparison, including the ABA-safe connection generation. */
export function embeddingDatabaseIdentitiesEqual(
  left: EmbeddingDatabaseIdentity,
  right: EmbeddingDatabaseIdentity,
): boolean {
  return left.databasePath === right.databasePath && left.generation === right.generation
}

/** Whether the captured connection is still the active Local Brain database. */
export async function isEmbeddingDatabaseIdentityCurrent(
  expected: EmbeddingDatabaseIdentity,
): Promise<boolean> {
  try {
    return embeddingDatabaseIdentitiesEqual(expected, await embedDatabaseIdentity())
  } catch {
    return false
  }
}

/** Ensure the model is loaded, downloading it on first use. Idempotent. */
export function embedEnsure(): Promise<EmbedStatus> {
  return call('embed_ensure', {}, embedStatusSchema)
}

/** Embed a search query with the query prompt → vector. Rejects unless `ready`. */
export function embedQuery(text: string): Promise<number[]> {
  const payload = embedQueryPayloadSchema.parse({ text })
  return call('embed_query', payload, vectorSchema)
}

/**
 * Embed a batch of content chunks with the document prompt and persist them
 * atomically in Rust (`chunk_embeddings` + `chunk_vectors`). Returns the number
 * of embedded chunks persisted.
 */
export function embedChunks(
  identity: EmbeddingDatabaseIdentity,
  chunks: readonly ChunkToEmbed[],
): Promise<number> {
  const payload = embedChunksPayloadSchema.parse({
    expectedDatabasePath: identity.databasePath,
    expectedGeneration: identity.generation,
    chunks,
  })
  return call('embed_chunks', payload, affectedSchema)
}

/** Drop embeddings for content chunks that no longer exist (pruning). */
export function embedDelete(
  identity: EmbeddingDatabaseIdentity,
  chunkIds: readonly string[],
): Promise<number> {
  return call('embed_delete', {
    expectedDatabasePath: identity.databasePath,
    expectedGeneration: identity.generation,
    chunkIds,
  }, affectedSchema)
}

/** Wipe the whole embedding projection (rebuild / model change). */
export function embedClear(identity: EmbeddingDatabaseIdentity): Promise<number> {
  return call('embed_clear', {
    expectedDatabasePath: identity.databasePath,
    expectedGeneration: identity.generation,
  }, affectedSchema)
}
