import { z } from 'zod'
import {
  databaseIdentitiesEqual,
  databaseIdentitySchema,
  expectedDatabaseArgs,
  type DatabaseIdentity,
} from '../db/identity'
import { call } from '../ipc/invoke'
import { affectedSchema } from '../ipc/schemas'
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

/** Exact active connection an asynchronous embedding pass is bound to. */
export type EmbeddingDatabaseIdentity = DatabaseIdentity

/** Current runtime status (carries live download progress). Poll this. */
export function embedStatus(): Promise<EmbedStatus> {
  return call('embed_status', {}, embedStatusSchema)
}

/** Capture the active database path + monotonic connection generation. */
export function embedDatabaseIdentity(): Promise<DatabaseIdentity> {
  return call('embed_database_identity', {}, databaseIdentitySchema)
}

/** Structural identity comparison, including the ABA-safe connection generation. */
export function embeddingDatabaseIdentitiesEqual(
  left: DatabaseIdentity,
  right: DatabaseIdentity,
): boolean {
  return databaseIdentitiesEqual(left, right)
}

/** Whether the captured connection is still the active Local Brain database. */
export async function isEmbeddingDatabaseIdentityCurrent(
  expected: DatabaseIdentity,
): Promise<boolean> {
  try {
    return databaseIdentitiesEqual(expected, await embedDatabaseIdentity())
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
  identity: DatabaseIdentity,
  chunks: readonly ChunkToEmbed[],
): Promise<number> {
  const payload = embedChunksPayloadSchema.parse({
    ...expectedDatabaseArgs(identity),
    chunks,
  })
  return call('embed_chunks', payload, affectedSchema)
}

/** Drop embeddings for content chunks that no longer exist (pruning). */
export function embedDelete(
  identity: DatabaseIdentity,
  chunkIds: readonly string[],
): Promise<number> {
  return call('embed_delete', { ...expectedDatabaseArgs(identity), chunkIds }, affectedSchema)
}

/** Wipe the whole embedding projection (rebuild / model change). */
export function embedClear(identity: DatabaseIdentity): Promise<number> {
  return call('embed_clear', expectedDatabaseArgs(identity), affectedSchema)
}
