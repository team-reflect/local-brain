// Real-SQLite tests for the embedding backfill pipeline + status (Plan 09).
//
// Uses the shared node:sqlite harness for the durable tables (content_chunks,
// chunk_embeddings — the vec0 chunk_vectors table is stripped, since Node's
// SQLite lacks sqlite-vec) and stubs the Rust embedding runtime at the bridge:
// `embed_chunks` embeds and writes chunk_embeddings directly in Rust.
// This exercises the hash-skip incremental logic against real SQL while the
// actual vector math/storage is covered by the Rust tests.

import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import {
  EMBEDDING_MODEL_ID,
  backfillEmbeddings,
  countPending,
  getBackfillError,
  getEmbeddingsStatus,
  getLastBackfillAttemptDay,
  ingestDocument,
  pruneOrphanEmbeddings,
  setBackfillError,
  setBridge,
  setEmbeddingsEnabled,
  setLastBackfillAttemptDay,
} from '@local-brain/core'
import { freshDatabase } from '../db/sqlite-harness.mjs'

function toSqlParam(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'object') return JSON.stringify(value)
  return value
}

/** A bridge backed by `database` for db_* plus a stubbed embedding runtime. */
function installComboBridge(database, options = {}) {
  const counters = {
    embedded: 0,
    batches: 0,
    generation: 1,
    switchAfterEmbed: false,
    switchAfterHashQuery: false,
    runtimeStatus: options.runtimeStatus ?? { status: 'ready', model: EMBEDDING_MODEL_ID },
    onEmbedChunks: options.onEmbedChunks ?? null,
  }
  setBridge({
    invoke(command, args) {
      const guarded = args?.expectedGeneration !== undefined || args?.expectedDatabasePath !== undefined
      if (
        guarded &&
        (args.expectedGeneration !== counters.generation ||
          args.expectedDatabasePath !== '/test/brain.sqlite')
      ) {
        return Promise.reject({ kind: 'stale', message: 'active brain changed' })
      }
      switch (command) {
        case 'db_query': {
          const rows = database.prepare(args.sql).all(...args.params.map(toSqlParam))
          if (counters.switchAfterHashQuery && args.sql.includes('"content_hash" is null')) {
            counters.switchAfterHashQuery = false
            counters.generation += 1
          }
          return Promise.resolve(rows)
        }
        case 'db_execute':
          return Promise.resolve(Number(database.prepare(args.sql).run(...args.params.map(toSqlParam)).changes))
        case 'db_batch': {
          database.exec('BEGIN')
          try {
            const affected = args.statements.map((s) =>
              Number(database.prepare(s.sql).run(...s.params.map(toSqlParam)).changes),
            )
            database.exec('COMMIT')
            return Promise.resolve(affected)
          } catch (error) {
            database.exec('ROLLBACK')
            return Promise.reject(error)
          }
        }
        case 'embed_status':
          return Promise.resolve(counters.runtimeStatus)
        case 'embed_database_identity':
        case 'active_database_identity':
          return Promise.resolve({
            databasePath: '/test/brain.sqlite',
            generation: counters.generation,
          })
        case 'embed_chunks': {
          counters.batches += 1
          counters.onEmbedChunks?.(args.chunks)
          if (counters.switchAfterEmbed) {
            counters.generation += 1
          }
          if (args.expectedGeneration !== counters.generation) {
            return Promise.reject({ kind: 'stale', message: 'active brain changed' })
          }
          for (const chunk of args.chunks) {
            database
              .prepare('DELETE FROM chunk_embeddings WHERE chunk_id = ? AND model_id = ?')
              .run(chunk.chunkId, EMBEDDING_MODEL_ID)
            database
              .prepare('INSERT INTO chunk_embeddings (chunk_id, content_hash, model_id) VALUES (?, ?, ?)')
              .run(chunk.chunkId, chunk.contentHash, EMBEDDING_MODEL_ID)
            counters.embedded += 1
          }
          return Promise.resolve(args.chunks.length)
        }
        case 'embed_delete': {
          let deleted = 0
          for (const id of args.chunkIds) {
            deleted += Number(database.prepare('DELETE FROM chunk_embeddings WHERE chunk_id = ?').run(id).changes)
          }
          return Promise.resolve(deleted)
        }
        case 'embed_clear':
          return Promise.resolve(Number(database.prepare('DELETE FROM chunk_embeddings').run().changes))
        default:
          return Promise.reject(new Error(`unexpected command: ${command}`))
      }
    },
  })
  return counters
}

/** A body that chunks into three ~900-char paragraphs. */
function threeChunkBody() {
  const paragraph = 'lorem ipsum dolor sit amet '.repeat(34) // ~918 chars
  return [paragraph, paragraph.replace('lorem', 'consectetur'), paragraph.replace('lorem', 'adipiscing')].join('\n\n')
}

describe('embedding backfill pipeline', () => {
  afterEach(() => setBridge({ invoke: () => Promise.reject(new Error('no bridge')) }))

  it('embeds all pending chunks, then skips unchanged ones on re-run (hash-skip)', async () => {
    const database = freshDatabase()
    const counters = installComboBridge(database)

    const ingest = await ingestDocument({ title: 'Roadmap', bodyText: threeChunkBody() })
    expect(ingest.chunkCount).toBe(3)
    expect(await countPending()).toBe(3)

    const first = await backfillEmbeddings()
    expect(first.status).toBe('completed')
    expect(first.embedded).toBe(3)
    expect(await countPending()).toBe(0)

    counters.embedded = 0
    const second = await backfillEmbeddings()
    expect(second.embedded).toBe(0) // nothing changed → nothing re-embedded
    expect(counters.embedded).toBe(0)
  })

  it('re-embeds a chunk whose text changed', async () => {
    const database = freshDatabase()
    installComboBridge(database)
    await ingestDocument({ title: 'Note', bodyText: threeChunkBody() })
    await backfillEmbeddings()
    expect(await countPending()).toBe(0)

    // Mutate one chunk's text the way a re-ingest does: new text, new stored
    // hash. The stored hash now differs from the embedded one → pending.
    const changed = 'totally different text'
    const changedHash = createHash('sha256').update(changed).digest('hex')
    database
      .prepare('UPDATE content_chunks SET text = ?, content_hash = ? WHERE chunk_index = 0')
      .run(changed, changedHash)
    expect(await countPending()).toBe(1)

    const result = await backfillEmbeddings()
    expect(result.embedded).toBe(1)
    expect(await countPending()).toBe(0)
  })

  it('aborts without applying vectors when the active database changes during model work', async () => {
    const database = freshDatabase()
    const counters = installComboBridge(database)
    await ingestDocument({ title: 'Switching', bodyText: 'pending semantic text' })
    counters.switchAfterEmbed = true

    const result = await backfillEmbeddings()

    expect(result).toMatchObject({ status: 'aborted', embedded: 0 })
    expect(counters.embedded).toBe(0)
    expect(database.prepare('SELECT count(*) AS n FROM chunk_embeddings').get().n).toBe(0)
  })

  it('aborts after a database switch during the legacy-hash scan', async () => {
    const database = freshDatabase()
    const counters = installComboBridge(database)
    await ingestDocument({ title: 'Switching', bodyText: 'pending semantic text' })
    counters.switchAfterHashQuery = true

    const result = await backfillEmbeddings()

    expect(result).toMatchObject({ status: 'aborted', embedded: 0 })
    expect(counters.embedded).toBe(0)
    expect(database.prepare('SELECT count(*) AS n FROM chunk_embeddings').get().n).toBe(0)
  })

  it('backfills a chunk hash written before the column was populated, then stays settled', async () => {
    const database = freshDatabase()
    installComboBridge(database)
    // A legacy chunk: row exists but content_hash was never written (NULL).
    database
      .prepare(
        "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text) VALUES ('legacy', 'document', 'doc', 0, 'legacy chunk text')",
      )
      .run()
    expect(await countPending()).toBe(1)

    const first = await backfillEmbeddings()
    expect(first.embedded).toBe(1)
    // The stored hash is now persisted, so the chunk is settled — not re-embedded
    // on the next poll/run (no perpetual-pending loop).
    expect(await countPending()).toBe(0)
    const second = await backfillEmbeddings()
    expect(second.embedded).toBe(0)
  })

  it('prunes embeddings whose source chunk no longer exists', async () => {
    const database = freshDatabase()
    installComboBridge(database)
    database
      .prepare('INSERT INTO chunk_embeddings (chunk_id, content_hash, model_id) VALUES (?, ?, ?)')
      .run('ghost', 'h', EMBEDDING_MODEL_ID)
    const pruned = await pruneOrphanEmbeddings()
    expect(pruned).toBe(1)
    const remaining = database.prepare('SELECT count(*) AS n FROM chunk_embeddings').get()
    expect(remaining.n).toBe(0)
  })

  it('paces background backfill between batches and caps the sleep duration', async () => {
    const database = freshDatabase()
    for (let index = 0; index < 35; index += 1) {
      const text = `chunk ${index}`
      const hash = createHash('sha256').update(text).digest('hex')
      database
        .prepare(
          'INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(`c-${index}`, 'document', 'doc-pace', index, text, hash)
    }

    let clock = 1_000
    const batchElapsed = [420, 9_000]
    let batchIndex = 0
    installComboBridge(database, {
      onEmbedChunks: () => {
        clock += batchElapsed[batchIndex] ?? 0
        batchIndex += 1
      },
    })

    const slept = []
    const result = await backfillEmbeddings({
      pace: true,
      now: () => clock,
      sleep: async (ms) => {
        slept.push(ms)
      },
    })

    expect(result).toEqual({ status: 'completed', embedded: 35, pruned: 0 })
    // Batch 1 took 420ms -> rest 420ms; batch 2 took 9000ms -> capped at 5000ms.
    expect(slept).toEqual([420, 5_000])
  })

  it('does not sleep when pace is false and stops pacing when stale', async () => {
    const database = freshDatabase()
    for (let index = 0; index < 35; index += 1) {
      const text = `chunk ${index}`
      const hash = createHash('sha256').update(text).digest('hex')
      database
        .prepare(
          'INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(`c-${index}`, 'document', 'doc-stale', index, text, hash)
    }

    let clock = 1_000
    let stale = false
    const slept = []
    const counters = installComboBridge(database, {
      onEmbedChunks: () => {
        clock += 250
      },
    })

    // First verify default (pace: false) never sleeps.
    await backfillEmbeddings({
      now: () => clock,
      sleep: async (ms) => {
        slept.push(ms)
      },
    })
    expect(slept).toEqual([])
    expect(counters.batches).toBe(2)

    // Clear and re-run with pace: true where staleness flips during sleep.
    database.prepare('DELETE FROM chunk_embeddings').run()
    counters.batches = 0
    const aborted = await backfillEmbeddings({
      pace: true,
      isStale: () => stale,
      now: () => clock,
      sleep: async (ms) => {
        slept.push(ms)
        stale = true
      },
    })

    expect(aborted).toEqual({ status: 'aborted', embedded: 32, pruned: 0 })
    expect(counters.batches).toBe(1)
    expect(slept).toEqual([250])
  })
})

describe('getEmbeddingsStatus', () => {
  afterEach(() => setBridge({ invoke: () => Promise.reject(new Error('no bridge')) }))

  it('reports unsupported runtime cleanly with ready=false', async () => {
    const database = freshDatabase()
    installComboBridge(database, { runtimeStatus: { status: 'unsupported' } })
    await setEmbeddingsEnabled(true)

    const status = await getEmbeddingsStatus()
    expect(status.runtime).toEqual({ status: 'unsupported' })
    expect(status.ready).toBe(false)
    expect(status.modelId).toBe(EMBEDDING_MODEL_ID)
  })

  it('reports disabled by default with honest counts', async () => {
    const database = freshDatabase()
    installComboBridge(database)
    await ingestDocument({ title: 'Doc', bodyText: threeChunkBody() })

    const status = await getEmbeddingsStatus()
    expect(status.enabled).toBe(false)
    expect(status.totalChunks).toBe(3)
    expect(status.indexed).toBe(0)
    expect(status.pending).toBe(3)
    expect(status.ready).toBe(false)
    expect(status.backfillError).toBeNull()
    expect(status.lastBackfillAttemptDay).toBeNull()
  })

  it('surfaces a persisted backfill error and clears it on null', async () => {
    const database = freshDatabase()
    installComboBridge(database)
    await ingestDocument({ title: 'Doc', bodyText: threeChunkBody() })
    await setEmbeddingsEnabled(true)

    // A backfill that threw mid-pass records the failure; pending stays > 0, so
    // without this marker the status would keep claiming indexing is in flight.
    await setBackfillError('embed_chunks failed: llama runtime blew up')
    expect(await getBackfillError()).toBe('embed_chunks failed: llama runtime blew up')

    const failed = await getEmbeddingsStatus()
    expect(failed.backfillError).toBe('embed_chunks failed: llama runtime blew up')
    expect(failed.pending).toBe(3)
    expect(failed.ready).toBe(false)

    // An explicit recovery (re-enable / rebuild) clears the sticky error.
    await setBackfillError(null)
    const cleared = await getEmbeddingsStatus()
    expect(cleared.backfillError).toBeNull()
  })

  it('reports the last local-day backfill attempt marker', async () => {
    const database = freshDatabase()
    installComboBridge(database)
    await setLastBackfillAttemptDay('2026-06-18')

    expect(await getLastBackfillAttemptDay()).toBe('2026-06-18')
    const status = await getEmbeddingsStatus()
    expect(status.lastBackfillAttemptDay).toBe('2026-06-18')
  })

  it('reports ready once enabled, indexed, and nothing pending', async () => {
    const database = freshDatabase()
    installComboBridge(database)
    await ingestDocument({ title: 'Doc', bodyText: threeChunkBody() })
    await setEmbeddingsEnabled(true)
    await backfillEmbeddings()

    const status = await getEmbeddingsStatus()
    expect(status.enabled).toBe(true)
    expect(status.indexed).toBe(3)
    expect(status.pending).toBe(0)
    expect(status.orphaned).toBe(0)
    expect(status.ready).toBe(true)
  })

  it('status exposes orphaned embedding maintenance', async () => {
    const database = freshDatabase()
    installComboBridge(database)
    await setEmbeddingsEnabled(true)
    database
      .prepare('INSERT INTO chunk_embeddings (chunk_id, content_hash, model_id) VALUES (?, ?, ?)')
      .run('ghost-status', 'h', EMBEDDING_MODEL_ID)

    const status = await getEmbeddingsStatus()
    expect(status.pending).toBe(0)
    expect(status.orphaned).toBe(1)
    expect(status.ready).toBe(false)
  })

  it('reports orphaned vectors as maintenance work even when no chunk is pending', async () => {
    const database = freshDatabase()
    installComboBridge(database)
    await ingestDocument({ title: 'Doc', bodyText: 'settled searchable text' })
    await setEmbeddingsEnabled(true)
    await backfillEmbeddings()
    database
      .prepare('INSERT INTO chunk_embeddings (chunk_id, content_hash, model_id) VALUES (?, ?, ?)')
      .run('ghost', 'h', EMBEDDING_MODEL_ID)

    const status = await getEmbeddingsStatus()
    expect(status.pending).toBe(0)
    expect(status.orphaned).toBe(1)
    expect(status.ready).toBe(false)

    const repaired = await backfillEmbeddings()
    expect(repaired.pruned).toBe(1)
    expect((await getEmbeddingsStatus()).orphaned).toBe(0)
  })
})
