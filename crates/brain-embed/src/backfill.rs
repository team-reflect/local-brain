//! Cursor-paginated incremental backfill pipeline for `content_chunks`.

use std::collections::{HashMap, HashSet};
use std::time::Instant;

use brain_schema::sha256_hex;
use rusqlite::{params, Connection, TransactionBehavior};
use serde::{Deserialize, Serialize};

use crate::model::{LocalEmbedder, TextEmbedder};
use crate::status::{embedding_status, ensure_chunk_hashes};
use crate::store::{apply_chunks_lenient, prune_orphans, EmbeddedChunk};
use crate::{EmbedError, MODEL_ID};

/// Maximum number of `content_hash -> vector` entries cached in memory during a
/// single backfill run to avoid redundant model inference on duplicate chunk text.
const MAX_RUN_VECTOR_CACHE: usize = 4096;

/// Summary returned by [`embed_pending_chunks`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbedRunSummary {
    pub model_id: String,
    pub embedded: usize,
    pub skipped: usize,
    pub pruned: usize,
    pub remaining: usize,
    pub total_chunks: usize,
    pub coverage_pct: f64,
    pub elapsed_ms: u64,
}

struct PendingChunk {
    chunk_id: String,
    text: String,
    content_hash: String,
}

fn select_pending_chunks_batch(
    conn: &Connection,
    after_id: Option<&str>,
    limit: usize,
) -> Result<Vec<PendingChunk>, EmbedError> {
    if limit == 0 {
        return Ok(Vec::new());
    }

    let mut stmt = conn.prepare_cached(
        "SELECT cc.id, cc.text, cc.content_hash
         FROM content_chunks cc
         LEFT JOIN chunk_embeddings ce
           ON ce.chunk_id = cc.id AND ce.model_id = ?1
         WHERE (ce.id IS NULL OR ce.content_hash IS NOT cc.content_hash)
           AND (?2 IS NULL OR cc.id > ?2)
         ORDER BY cc.id ASC
         LIMIT ?3",
    )?;

    let rows = stmt.query_map(params![MODEL_ID, after_id, limit as i64], |row| {
        let chunk_id: String = row.get(0)?;
        let text: String = row.get(1)?;
        let stored_hash: Option<String> = row.get(2)?;
        Ok((chunk_id, text, stored_hash))
    })?;

    let mut pending = Vec::new();
    for row in rows {
        let (chunk_id, text, stored_hash) = row?;
        let content_hash = stored_hash.unwrap_or_else(|| sha256_hex(text.as_bytes()));
        pending.push(PendingChunk {
            chunk_id,
            text,
            content_hash,
        });
    }
    Ok(pending)
}

/// Incrementally prune orphans and embed pending `content_chunks` in atomic
/// batches using `embedder`.
pub fn embed_pending_chunks(
    conn: &mut Connection,
    embedder: &mut LocalEmbedder,
    batch_size: usize,
    limit: Option<usize>,
) -> Result<EmbedRunSummary, EmbedError> {
    embed_pending_chunks_with_progress(conn, embedder, batch_size, limit, None)
}

/// Generic version of [`embed_pending_chunks`] supporting any [`TextEmbedder`]
/// implementation and an optional progress callback `(done, total)`.
///
/// Pending chunks are fetched in cursor-paginated batches of `batch_size` so
/// memory stays bounded regardless of database size. If a chunk is modified or
/// deleted concurrently during model inference, that individual chunk is skipped
/// rather than aborting the backfill run.
pub fn embed_pending_chunks_with_progress<E: TextEmbedder>(
    conn: &mut Connection,
    embedder: &mut E,
    batch_size: usize,
    limit: Option<usize>,
    mut on_progress: Option<&mut dyn FnMut(usize, usize)>,
) -> Result<EmbedRunSummary, EmbedError> {
    let started = Instant::now();
    let batch_size = batch_size.max(1);

    // Ensure legacy NULL hashes are filled so pending detection & apply checks
    // match `@local-brain/core` 100%.
    ensure_chunk_hashes(conn)?;

    let pruned = {
        let tx = conn.transaction()?;
        let count = prune_orphans(&tx)?;
        tx.commit()?;
        count
    };

    let before = embedding_status(conn)?;
    let skipped = before.embedded_chunks;
    let total_to_embed = limit.map_or(before.pending_chunks, |max| max.min(before.pending_chunks));

    let mut remaining_budget = limit;
    let mut last_id: Option<String> = None;
    let mut embedded = 0usize;
    let mut run_cache: HashMap<String, Vec<f32>> = HashMap::new();

    loop {
        let fetch_limit = match remaining_budget {
            Some(0) => break,
            Some(rem) => batch_size.min(rem),
            None => batch_size,
        };

        let batch = select_pending_chunks_batch(conn, last_id.as_deref(), fetch_limit)?;
        if batch.is_empty() {
            break;
        }
        last_id = batch.last().map(|chunk| chunk.chunk_id.clone());
        if let Some(rem) = remaining_budget.as_mut() {
            *rem = rem.saturating_sub(batch.len());
        }

        // Deduplicate identical `content_hash`es before running model inference
        // to save compute while still persisting the vector for every pending
        // chunk row so CLI and Desktop agree 100% on coverage.
        let mut unique_hashes: Vec<String> = Vec::new();
        let mut unique_texts: Vec<String> = Vec::new();
        let mut queued_hashes: HashSet<String> = HashSet::new();
        let mut batch_vectors: HashMap<String, Vec<f32>> = HashMap::new();

        for chunk in &batch {
            if batch_vectors.contains_key(&chunk.content_hash)
                || queued_hashes.contains(&chunk.content_hash)
            {
                continue;
            }
            if let Some(cached) = run_cache.get(&chunk.content_hash) {
                batch_vectors.insert(chunk.content_hash.clone(), cached.clone());
                continue;
            }
            queued_hashes.insert(chunk.content_hash.clone());
            unique_hashes.push(chunk.content_hash.clone());
            unique_texts.push(chunk.text.clone());
        }

        if !unique_texts.is_empty() {
            let computed = embedder.embed_documents(&unique_texts)?;
            if computed.len() != unique_hashes.len() {
                return Err(EmbedError::Model(format!(
                    "embedder returned {} vectors for {} unique texts",
                    computed.len(),
                    unique_hashes.len()
                )));
            }
            for (hash, vector) in unique_hashes.into_iter().zip(computed) {
                if run_cache.len() < MAX_RUN_VECTOR_CACHE {
                    run_cache.insert(hash.clone(), vector.clone());
                }
                batch_vectors.insert(hash, vector);
            }
        }

        let mut payload = Vec::with_capacity(batch.len());
        for chunk in &batch {
            let vector = batch_vectors
                .get(&chunk.content_hash)
                .cloned()
                .ok_or_else(|| {
                    EmbedError::Model(format!(
                        "missing computed embedding vector for chunk {} (hash {})",
                        chunk.chunk_id, chunk.content_hash
                    ))
                })?;
            payload.push(EmbeddedChunk {
                chunk_id: chunk.chunk_id.clone(),
                content_hash: chunk.content_hash.clone(),
                model_id: MODEL_ID.to_string(),
                vector,
            });
        }

        // Reads each chunk's hash before writing: a deferred transaction would
        // fail at once, ignoring the busy timeout, if another process is writing.
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let applied = apply_chunks_lenient(&tx, &payload)?;
        tx.commit()?;
        embedded += applied;

        if let Some(callback) = on_progress.as_deref_mut() {
            callback(embedded, total_to_embed.max(embedded));
        }
    }

    let after = embedding_status(conn)?;
    Ok(EmbedRunSummary {
        model_id: MODEL_ID.to_string(),
        embedded,
        skipped,
        pruned,
        remaining: after.pending_chunks,
        total_chunks: after.total_chunks,
        coverage_pct: after.coverage_pct,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::vector_json;
    use crate::VECTOR_DIM;
    use std::path::PathBuf;

    struct CountingFakeEmbedder {
        inferred_texts: Vec<String>,
    }

    impl CountingFakeEmbedder {
        fn new() -> Self {
            Self {
                inferred_texts: Vec::new(),
            }
        }
    }

    impl TextEmbedder for CountingFakeEmbedder {
        fn embed_document(&mut self, text: &str) -> Result<Vec<f32>, EmbedError> {
            self.inferred_texts.push(text.to_string());
            let mut vec = vec![0.0f32; VECTOR_DIM];
            let first_byte = text.bytes().next().unwrap_or(1) as f32;
            vec[0] = 1.0;
            vec[1] = first_byte / 255.0;
            Ok(vec)
        }

        fn embed_query(&mut self, text: &str) -> Result<Vec<f32>, EmbedError> {
            self.embed_document(text)
        }
    }

    fn unit_vector(seed: f32) -> Vec<f32> {
        let mut v = vec![0.0f32; VECTOR_DIM];
        v[0] = seed;
        v
    }

    fn db() -> Connection {
        brain_schema::open_in_memory().expect("in-memory database")
    }

    fn insert_chunk(conn: &Connection, id: &str, text: &str, hash: Option<&str>) {
        conn.execute(
            "INSERT INTO content_chunks \
             (id, record_type, record_id, chunk_index, text, content_hash) \
             VALUES (?1, 'document', ?1, 0, ?2, ?3)",
            params![id, text, hash],
        )
        .unwrap();
    }

    #[test]
    fn backfill_prunes_orphans_deduplicates_inference_and_respects_limit() {
        let mut conn = db();
        // Legacy chunk with NULL content_hash + two chunks sharing identical text.
        let shared_text = "Quarterly planning notes";
        let shared_hash = sha256_hex(shared_text.as_bytes());
        insert_chunk(&conn, "c1", shared_text, Some(&shared_hash));
        insert_chunk(&conn, "c2", shared_text, Some(&shared_hash));
        insert_chunk(&conn, "c3", "Unique design spec", None);

        // Insert an orphan (no matching content_chunks row) and a stale-model row.
        conn.execute(
            "INSERT INTO chunk_embeddings (chunk_id, content_hash, model_id)
             VALUES ('ghost', 'h-ghost', ?1), ('c1', ?2, 'old-model')",
            params![MODEL_ID, shared_hash],
        )
        .unwrap();
        let mut ids = Vec::new();
        {
            let mut stmt = conn.prepare("SELECT id FROM chunk_embeddings").unwrap();
            for row in stmt.query_map([], |r| r.get::<_, i64>(0)).unwrap() {
                ids.push(row.unwrap());
            }
        }
        for id in ids {
            conn.execute(
                "INSERT INTO chunk_vectors (rowid, embedding) VALUES (?1, ?2)",
                params![id, vector_json(&unit_vector(1.0))],
            )
            .unwrap();
        }

        let before = embedding_status(&conn).unwrap();
        assert_eq!(before.total_chunks, 3);
        assert_eq!(before.embedded_chunks, 0);
        assert_eq!(before.pending_chunks, 3);
        assert_eq!(before.orphan_embeddings, 2);
        assert_eq!(before.coverage_pct, 0.0);

        let mut embedder = CountingFakeEmbedder::new();
        let first = embed_pending_chunks_with_progress(&mut conn, &mut embedder, 64, Some(2), None)
            .unwrap();
        assert_eq!(first.pruned, 2);
        assert_eq!(first.embedded, 2);
        assert_eq!(first.skipped, 0);
        assert_eq!(first.remaining, 1);
        assert_eq!(first.total_chunks, 3);
        // c1 and c2 had identical content_hash -> only 1 inference call!
        assert_eq!(embedder.inferred_texts.len(), 1);

        // Second pass finishes c3 (whose NULL hash was filled during pass 1) and skips c1/c2.
        let second =
            embed_pending_chunks_with_progress(&mut conn, &mut embedder, 64, None, None).unwrap();
        assert_eq!(second.pruned, 0);
        assert_eq!(second.embedded, 1);
        assert_eq!(second.skipped, 2);
        assert_eq!(second.remaining, 0);
        assert_eq!(second.coverage_pct, 100.0);
        assert_eq!(embedder.inferred_texts.len(), 2);

        // Third pass is a clean no-op.
        let third =
            embed_pending_chunks_with_progress(&mut conn, &mut embedder, 64, None, None).unwrap();
        assert_eq!(third.embedded, 0);
        assert_eq!(third.skipped, 3);
        assert_eq!(third.remaining, 0);
        assert_eq!(embedder.inferred_texts.len(), 2);
    }

    #[test]
    fn backfill_paginates_across_multiple_batches() {
        let mut conn = db();
        for idx in 0..5 {
            let id = format!("c{idx}");
            let text = format!("chunk text {idx}");
            let hash = sha256_hex(text.as_bytes());
            insert_chunk(&conn, &id, &text, Some(&hash));
        }

        let mut embedder = CountingFakeEmbedder::new();
        let mut progress_events = Vec::new();
        let summary = embed_pending_chunks_with_progress(
            &mut conn,
            &mut embedder,
            2,
            None,
            Some(&mut |done, total| progress_events.push((done, total))),
        )
        .unwrap();

        assert_eq!(summary.embedded, 5);
        assert_eq!(summary.remaining, 0);
        assert_eq!(progress_events, vec![(2, 5), (4, 5), (5, 5)]);
    }

    #[test]
    fn backfill_skips_concurrently_modified_and_deleted_chunks() {
        struct MutatingEmbedder {
            db_path: PathBuf,
            mutated: bool,
        }

        impl TextEmbedder for MutatingEmbedder {
            fn embed_document(&mut self, _text: &str) -> Result<Vec<f32>, EmbedError> {
                if !self.mutated {
                    self.mutated = true;
                    let concurrent = brain_schema::open_and_migrate(&self.db_path).unwrap();
                    // Modify c1's content_hash and delete c2 while inference is running.
                    concurrent
                        .execute(
                            "UPDATE content_chunks SET text = 'updated', content_hash = 'h1-v2' WHERE id = 'c1'",
                            [],
                        )
                        .unwrap();
                    concurrent
                        .execute("DELETE FROM content_chunks WHERE id = 'c2'", [])
                        .unwrap();
                }

                Ok(unit_vector(1.0))
            }

            fn embed_query(&mut self, text: &str) -> Result<Vec<f32>, EmbedError> {
                self.embed_document(text)
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("brain.sqlite");
        let mut conn = brain_schema::open_and_migrate(&db_path).unwrap();

        insert_chunk(&conn, "c1", "first", Some("h1-v1"));
        insert_chunk(&conn, "c2", "second", Some("h2"));
        insert_chunk(&conn, "c3", "third", Some("h3"));

        let mut embedder = MutatingEmbedder {
            db_path: db_path.clone(),
            mutated: false,
        };
        let summary =
            embed_pending_chunks_with_progress(&mut conn, &mut embedder, 64, None, None).unwrap();

        // Only c3 remained unchanged and was embedded; c1 was modified (still pending)
        // and c2 was deleted.
        assert_eq!(summary.embedded, 1);
        assert_eq!(summary.remaining, 1);
        assert_eq!(summary.total_chunks, 2);

        let embedded_ids: Vec<String> = conn
            .prepare("SELECT chunk_id FROM chunk_embeddings ORDER BY chunk_id")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(embedded_ids, vec!["c3".to_string()]);
    }

    /// Another process starts writing while inference runs and finishes shortly
    /// after the backfill tries to store the vectors.
    struct WriterDuringInference {
        inner: CountingFakeEmbedder,
        path: PathBuf,
        writer: Option<std::thread::JoinHandle<()>>,
    }

    impl TextEmbedder for WriterDuringInference {
        fn embed_document(&mut self, text: &str) -> Result<Vec<f32>, EmbedError> {
            let other = Connection::open(&self.path).unwrap();
            other.execute_batch("BEGIN IMMEDIATE").unwrap();
            self.writer = Some(std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(100));
                other.execute_batch("COMMIT").unwrap();
            }));
            self.inner.embed_document(text)
        }

        fn embed_query(&mut self, text: &str) -> Result<Vec<f32>, EmbedError> {
            self.embed_document(text)
        }
    }

    #[test]
    fn backfill_waits_for_a_concurrent_writer() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("brain.sqlite");
        let mut conn = brain_schema::open_and_migrate(&path).unwrap();
        insert_chunk(&conn, "c1", "Quarterly planning notes", None);
        let mut embedder = WriterDuringInference {
            inner: CountingFakeEmbedder::new(),
            path,
            writer: None,
        };

        let summary =
            embed_pending_chunks_with_progress(&mut conn, &mut embedder, 8, None, None).unwrap();

        assert_eq!(summary.embedded, 1);
        embedder.writer.take().unwrap().join().unwrap();
    }
}
