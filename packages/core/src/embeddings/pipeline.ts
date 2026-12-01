import { sql } from 'kysely'
import { db, dbForDatabase } from '../db/client'
import { batch } from '../db/commands'
import type { DatabaseIdentity } from '../db/identity'
import { isAppError } from '../errors'
import { contentHash } from '../ingest/hash'
import {
  type EmbeddedChunkInput,
  embedApply,
  embedClear,
  embedDatabaseIdentity,
  embedDelete,
  embedTexts,
  isEmbeddingDatabaseIdentityCurrent,
} from './commands'
import { EMBEDDING_MODEL_ID } from './model'

/**
 * The embedding backfill pipeline (Reflect-embeddings port), adapted to Local
 * Brain's durable `content_chunks` table. Chunk text is the unit; vectors are a
 * rebuildable projection. Backfill is incremental and idempotent via hash-skip:
 * a chunk is only re-embedded when its text hash (for the current model) has no
 * stored vector, so re-runs after a partial pass are cheap.
 *
 * Generation runs in the Rust runtime (fastembed); this module orchestrates
 * which chunks to embed and persists the results through `embedApply`.
 */

/** How many chunk texts to embed per `embed_texts` call. */
const EMBED_BATCH = 32

export interface BackfillProgress {
  /** Chunks embedded so far this run. */
  done: number
  /** Chunks that needed embedding when the run started. */
  total: number
}

export interface BackfillOptions {
  modelId?: string
  onProgress?: (progress: BackfillProgress) => void
  /** Abort cooperatively between batches (e.g. semantic search was disabled). */
  isStale?: () => boolean
  /** Bind a larger clear + backfill operation to one captured connection. */
  databaseIdentity?: DatabaseIdentity
}

export interface BackfillResult {
  status: 'completed' | 'aborted'
  embedded: number
  pruned: number
}

interface PendingChunk {
  chunkId: string
  text: string
  contentHash: string
}

class StaleBackfillAbort extends Error {
  constructor() {
    super('embedding backfill aborted because the brain became stale')
  }
}

function pendingQuery(modelId: string, database: typeof db = db) {
  return database
    .selectFrom('contentChunks as cc')
    .leftJoin('chunkEmbeddings as ce', (join) =>
      join.onRef('ce.chunkId', '=', 'cc.id').on('ce.modelId', '=', modelId),
    )
    .where((eb) =>
      eb.or([eb('ce.id', 'is', null), sql<boolean>`ce.content_hash is not cc.content_hash`]),
    )
}

async function ensureChunkHashes(identity: DatabaseIdentity): Promise<void> {
  const database = dbForDatabase(identity)
  const rows = await database
    .selectFrom('contentChunks')
    .select(['id', 'text'])
    .where('contentHash', 'is', null)
    .execute()
  if (rows.length === 0) return
  const updates = await Promise.all(
    rows.map(async (row) =>
      database
        .updateTable('contentChunks')
        .set({ contentHash: await contentHash(row.text) })
        .where('id', '=', row.id)
        .where('text', '=', row.text)
        .where('contentHash', 'is', null),
    ),
  )
  await batch(updates, identity)
}

async function pendingChunks(
  modelId: string,
  identity: DatabaseIdentity,
): Promise<PendingChunk[]> {
  const rows = await pendingQuery(modelId, dbForDatabase(identity))
    .select(['cc.id as chunkId', 'cc.text as text', 'cc.contentHash as storedHash'])
    .execute()

  const pending: PendingChunk[] = []
  for (const row of rows) {
    const hash = row.storedHash ?? (await contentHash(row.text))
    pending.push({ chunkId: row.chunkId, text: row.text, contentHash: hash })
  }
  return pending
}

/**
 * Count chunks that still need embedding for the current model. Pure SQL: it
 * never loads chunk text or hashes anything, so the status poll stays cheap.
 */
export async function countPending(modelId: string = EMBEDDING_MODEL_ID): Promise<number> {
  const row = await pendingQuery(modelId)
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .executeTakeFirst()
  return Number(row?.count ?? 0)
}

/** Count embedding rows whose source chunk was removed from the durable projection. */
export async function countOrphanEmbeddings(): Promise<number> {
  const row = await db
    .selectFrom('chunkEmbeddings as ce')
    .leftJoin('contentChunks as cc', 'cc.id', 'ce.chunkId')
    .where('cc.id', 'is', null)
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .executeTakeFirst()
  return Number(row?.count ?? 0)
}

/**
 * Drop embeddings whose source content chunk was removed. Surviving projected
 * chunks keep stable ids; shorter projections and hard deletes can leave vector
 * rows for ids that no longer exist. Returns the number of orphaned ids removed.
 */
export async function pruneOrphanEmbeddings(
  expectedIdentity?: DatabaseIdentity,
): Promise<number> {
  const identity = expectedIdentity ?? (await embedDatabaseIdentity())
  const orphans = await dbForDatabase(identity)
    .selectFrom('chunkEmbeddings as ce')
    .leftJoin('contentChunks as cc', 'cc.id', 'ce.chunkId')
    .where('cc.id', 'is', null)
    .select('ce.chunkId as chunkId')
    .distinct()
    .execute()
  const ids = orphans.map((row) => row.chunkId)
  if (ids.length === 0) return 0
  if (!(await isEmbeddingDatabaseIdentityCurrent(identity))) return 0
  await embedDelete(identity, ids)
  return ids.length
}

function isStaleEmbeddingError(error: unknown): boolean {
  return error instanceof StaleBackfillAbort || (isAppError(error) && error.kind === 'stale')
}

async function assertBackfillCurrent(
  identity: DatabaseIdentity,
  isStale?: () => boolean,
): Promise<void> {
  if (isStale?.() || !(await isEmbeddingDatabaseIdentityCurrent(identity))) {
    throw new StaleBackfillAbort()
  }
}

/**
 * Embed every pending chunk in batches and persist the vectors. Idempotent and
 * resumable: a second run after a partial pass only embeds what's still missing.
 * Prunes orphaned vectors first so a rebuild can't leave dangling rows.
 */
export async function backfillEmbeddings(options: BackfillOptions = {}): Promise<BackfillResult> {
  const modelId = options.modelId ?? EMBEDDING_MODEL_ID
  const identity = options.databaseIdentity ?? (await embedDatabaseIdentity())
  let pruned = 0
  let done = 0

  try {
    await assertBackfillCurrent(identity, options.isStale)
    await ensureChunkHashes(identity)
    await assertBackfillCurrent(identity, options.isStale)
    pruned = await pruneOrphanEmbeddings(identity)
    await assertBackfillCurrent(identity)
    const pending = await pendingChunks(modelId, identity)
    await assertBackfillCurrent(identity)

    const total = pending.length
    options.onProgress?.({ done, total })

    for (let i = 0; i < pending.length; i += EMBED_BATCH) {
      await assertBackfillCurrent(identity, options.isStale)
      const chunkBatch = pending.slice(i, i + EMBED_BATCH)
      const vectors = await embedTexts(chunkBatch.map((chunk) => chunk.text))
      // Model work is the long await in this loop. Re-check immediately after it
      // so a brain switch/unmount cannot proceed to a write even before the native
      // identity guard gets the final say.
      await assertBackfillCurrent(identity, options.isStale)
      const payload: EmbeddedChunkInput[] = chunkBatch.map((chunk, index) => ({
        chunkId: chunk.chunkId,
        contentHash: chunk.contentHash,
        modelId,
        vector: vectors[index] ?? [],
      }))
      await embedApply(identity, payload)
      done += chunkBatch.length
      options.onProgress?.({ done, total })
    }
    return { status: 'completed', embedded: done, pruned }
  } catch (error) {
    // A concurrent source edit (hash mismatch/missing chunk) and a brain switch
    // are normal stale-work outcomes. The next status pass will pick up the
    // current chunks; neither should become a sticky indexing failure.
    if (isStaleEmbeddingError(error)) return { status: 'aborted', embedded: done, pruned }
    throw error
  }
}

/** Wipe the embedding projection (rebuild / model change). */
export async function clearEmbeddings(identity?: DatabaseIdentity): Promise<number> {
  return embedClear(identity ?? (await embedDatabaseIdentity()))
}
