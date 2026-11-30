//! SQLite persistence and incremental backfill pipeline for `chunk_embeddings`
//! and the `chunk_vectors` (`vec0`) virtual table.
//!
//! `content_chunks` is the durable unit; `chunk_embeddings` + `chunk_vectors`
//! are a rebuildable projection keyed by `(chunk_id, model_id)`.

use std::collections::HashMap;
use std::time::Instant;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::model::{LocalEmbedder, TextEmbedder};
use crate::{EmbedError, MODEL_ID, VECTOR_DIM};

/// Maximum number of `content_hash -> vector` entries cached in memory during a
/// single backfill run to avoid redundant ONNX inference on duplicate chunk text.
const MAX_RUN_VECTOR_CACHE: usize = 4096;

/// One freshly-embedded content chunk ready to persist into `chunk_embeddings`
/// and `chunk_vectors`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddedChunk {
    pub chunk_id: String,
    pub content_hash: String,
    pub model_id: String,
    pub vector: Vec<f32>,
}

/// Read-only snapshot of embedding coverage for [`MODEL_ID`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddingStatusSummary {
    pub total_chunks: usize,
    pub embedded_chunks: usize,
    pub pending_chunks: usize,
    pub orphan_embeddings: usize,
    pub model_id: String,
    pub coverage_pct: f64,
}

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

/// Format a float slice as the JSON array text accepted by `sqlite-vec`'s `vec0`.
pub fn vector_json(vector: &[f32]) -> String {
    let mut out = String::with_capacity(vector.len() * 10 + 2);
    out.push('[');
    for (i, value) in vector.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&value.to_string());
    }
    out.push(']');
    out
}

/// Lowercase SHA-256 hex digest of UTF-8 text, matching `contentHash` in TS and
/// `brain-cli`'s `text::content_hash`.
fn content_hash_hex(text: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let digest = Sha256::digest(text.as_bytes());
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        hex.push(HEX[(byte >> 4) as usize] as char);
        hex.push(HEX[(byte & 0x0f) as usize] as char);
    }
    hex
}

fn coverage_pct(embedded: usize, total: usize) -> f64 {
    if total == 0 {
        return 100.0;
    }
    let raw = (embedded as f64 / total as f64) * 100.0;
    (raw * 10.0).round() / 10.0
}

/// Upsert each chunk's embedding: validate all chunks first (dimension and
/// current `content_chunks.content_hash`), then replace any prior `(chunk_id,
/// model_id)` row and its `vec0` vector and insert the new pair.
///
/// Callers should wrap this in a SQLite transaction so the batch is atomic.
pub fn apply_chunks(conn: &Connection, chunks: &[EmbeddedChunk]) -> Result<usize, EmbedError> {
    // Validate the entire payload before replacing any vectors. Embedding runs
    // outside the DB lock, so a concurrent edit can replace/delete a chunk while
    // inference is in flight; applying a stale vector would make semantic search
    // disagree with the durable chunk text.
    for chunk in chunks {
        if chunk.vector.len() != VECTOR_DIM {
            return Err(EmbedError::InvalidDimension {
                chunk_id: chunk.chunk_id.clone(),
                actual: chunk.vector.len(),
                expected: VECTOR_DIM,
            });
        }

        let current_hash: Option<Option<String>> = conn
            .prepare_cached("SELECT content_hash FROM content_chunks WHERE id = ?1")?
            .query_row(params![chunk.chunk_id], |row| row.get(0))
            .optional()?;
        match current_hash {
            Some(Some(hash)) if hash == chunk.content_hash => {}
            Some(_) => {
                return Err(EmbedError::Stale(format!(
                    "content chunk {} changed while its embedding was being generated",
                    chunk.chunk_id
                )));
            }
            None => {
                return Err(EmbedError::Stale(format!(
                    "content chunk {} no longer exists",
                    chunk.chunk_id
                )));
            }
        }
    }

    let mut applied = 0;
    for chunk in chunks {
        let existing: Option<i64> = conn
            .prepare_cached(
                "SELECT id FROM chunk_embeddings WHERE chunk_id = ?1 AND model_id = ?2",
            )?
            .query_row(params![chunk.chunk_id, chunk.model_id], |row| row.get(0))
            .optional()?;
        if let Some(id) = existing {
            conn.prepare_cached("DELETE FROM chunk_vectors WHERE rowid = ?1")?
                .execute(params![id])?;
            conn.prepare_cached("DELETE FROM chunk_embeddings WHERE id = ?1")?
                .execute(params![id])?;
        }

        conn.prepare_cached(
            "INSERT INTO chunk_embeddings (chunk_id, content_hash, model_id) VALUES (?1, ?2, ?3)",
        )?
        .execute(params![chunk.chunk_id, chunk.content_hash, chunk.model_id])?;
        let id = conn.last_insert_rowid();
        conn.prepare_cached("INSERT INTO chunk_vectors(rowid, embedding) VALUES (?1, ?2)")?
            .execute(params![id, vector_json(&chunk.vector)])?;
        applied += 1;
    }
    Ok(applied)
}

/// Drop every embedding + vector for the given content-chunk ids. Returns the
/// number of `chunk_embeddings` rows deleted.
pub fn delete_chunks(conn: &Connection, chunk_ids: &[String]) -> Result<usize, EmbedError> {
    let mut deleted = 0;
    for chunk_id in chunk_ids {
        conn.prepare_cached(
            "DELETE FROM chunk_vectors WHERE rowid IN \
               (SELECT id FROM chunk_embeddings WHERE chunk_id = ?1)",
        )?
        .execute(params![chunk_id])?;
        deleted += conn
            .prepare_cached("DELETE FROM chunk_embeddings WHERE chunk_id = ?1")?
            .execute(params![chunk_id])?;
    }
    Ok(deleted)
}

/// Wipe the entire embedding projection (`chunk_vectors` and `chunk_embeddings`).
/// Durable product tables and FTS5 indexes are untouched. Returns the number of
/// `chunk_embeddings` rows removed.
pub fn clear_embeddings(conn: &Connection) -> Result<usize, EmbedError> {
    conn.execute("DELETE FROM chunk_vectors", [])?;
    Ok(conn.execute("DELETE FROM chunk_embeddings", [])?)
}

/// Prune `chunk_embeddings` / `chunk_vectors` rows whose `chunk_id` no longer
/// exists in `content_chunks` or whose `model_id != MODEL_ID`, plus any stray
/// `chunk_vectors` rows lacking a parent `chunk_embeddings` row.
///
/// Returns the number of `chunk_embeddings` rows pruned.
pub fn prune_orphans(conn: &Connection) -> Result<usize, EmbedError> {
    conn.execute(
        "DELETE FROM chunk_vectors
         WHERE rowid IN (
           SELECT ce.id
           FROM chunk_embeddings ce
           LEFT JOIN content_chunks cc ON cc.id = ce.chunk_id
           WHERE cc.id IS NULL OR ce.model_id != ?1
         )",
        params![MODEL_ID],
    )?;
    let pruned = conn.execute(
        "DELETE FROM chunk_embeddings
         WHERE id IN (
           SELECT ce.id
           FROM chunk_embeddings ce
           LEFT JOIN content_chunks cc ON cc.id = ce.chunk_id
           WHERE cc.id IS NULL OR ce.model_id != ?1
         )",
        params![MODEL_ID],
    )?;
    conn.execute(
        "DELETE FROM chunk_vectors
         WHERE rowid NOT IN (SELECT id FROM chunk_embeddings)",
        [],
    )?;
    Ok(pruned)
}

/// Populate `content_chunks.content_hash` for any legacy rows where it is `NULL`.
/// Mirrors `ensureChunkHashes` in `@local-brain/core`.
pub fn ensure_chunk_hashes(conn: &mut Connection) -> Result<usize, EmbedError> {
    let missing: Vec<(String, String)> = {
        let mut stmt = conn.prepare(
            "SELECT id, text
             FROM content_chunks
             WHERE content_hash IS NULL",
        )?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    if missing.is_empty() {
        return Ok(0);
    }

    let tx = conn.transaction()?;
    let mut updated = 0;
    {
        let mut stmt = tx.prepare(
            "UPDATE content_chunks
             SET content_hash = ?1
             WHERE id = ?2 AND text = ?3 AND content_hash IS NULL",
        )?;
        for (id, text) in &missing {
            let hash = content_hash_hex(text);
            updated += stmt.execute(params![hash, id, text])?;
        }
    }
    tx.commit()?;
    Ok(updated)
}

/// Fast existence check: returns `true` when at least one `chunk_embeddings`
/// row exists for [`MODEL_ID`].
pub fn has_embeddings(conn: &Connection) -> Result<bool, EmbedError> {
    let hit: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM chunk_embeddings WHERE model_id = ?1 LIMIT 1",
            params![MODEL_ID],
            |row| row.get(0),
        )
        .optional()?;
    Ok(hit.is_some())
}

/// Read-only summary of embedding coverage, pending work, and orphans for
/// [`MODEL_ID`]. Uses the exact same pending predicate as `@local-brain/core`
/// so CLI and desktop always report identical coverage.
pub fn embedding_status(conn: &Connection) -> Result<EmbeddingStatusSummary, EmbedError> {
    let total_chunks = conn.query_row("SELECT COUNT(*) FROM content_chunks", [], |row| {
        row.get::<_, i64>(0)
    })? as usize;

    let pending_chunks = conn.query_row(
        "SELECT COUNT(*)
         FROM content_chunks cc
         LEFT JOIN chunk_embeddings ce
           ON ce.chunk_id = cc.id AND ce.model_id = ?1
         WHERE ce.id IS NULL OR ce.content_hash IS NOT cc.content_hash",
        params![MODEL_ID],
        |row| row.get::<_, i64>(0),
    )? as usize;

    let orphan_embeddings = conn.query_row(
        "SELECT COUNT(*)
         FROM chunk_embeddings ce
         LEFT JOIN content_chunks cc ON cc.id = ce.chunk_id
         WHERE cc.id IS NULL OR ce.model_id != ?1",
        params![MODEL_ID],
        |row| row.get::<_, i64>(0),
    )? as usize;

    let embedded_chunks = total_chunks.saturating_sub(pending_chunks);
    Ok(EmbeddingStatusSummary {
        total_chunks,
        embedded_chunks,
        pending_chunks,
        orphan_embeddings,
        model_id: MODEL_ID.to_string(),
        coverage_pct: coverage_pct(embedded_chunks, total_chunks),
    })
}

fn select_pending_chunks(
    conn: &Connection,
    limit: Option<usize>,
) -> Result<Vec<PendingChunk>, EmbedError> {
    let mut pending = Vec::new();
    if let Some(limit) = limit {
        if limit == 0 {
            return Ok(pending);
        }
        let mut stmt = conn.prepare(
            "SELECT cc.id, cc.text, cc.content_hash
             FROM content_chunks cc
             LEFT JOIN chunk_embeddings ce
               ON ce.chunk_id = cc.id AND ce.model_id = ?1
             WHERE ce.id IS NULL OR ce.content_hash IS NOT cc.content_hash
             ORDER BY cc.id ASC
             LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![MODEL_ID, limit as i64], |row| {
            let chunk_id: String = row.get(0)?;
            let text: String = row.get(1)?;
            let stored_hash: Option<String> = row.get(2)?;
            Ok((chunk_id, text, stored_hash))
        })?;
        for row in rows {
            let (chunk_id, text, stored_hash) = row?;
            let content_hash = stored_hash.unwrap_or_else(|| content_hash_hex(&text));
            pending.push(PendingChunk {
                chunk_id,
                text,
                content_hash,
            });
        }
    } else {
        let mut stmt = conn.prepare(
            "SELECT cc.id, cc.text, cc.content_hash
             FROM content_chunks cc
             LEFT JOIN chunk_embeddings ce
               ON ce.chunk_id = cc.id AND ce.model_id = ?1
             WHERE ce.id IS NULL OR ce.content_hash IS NOT cc.content_hash
             ORDER BY cc.id ASC",
        )?;
        let rows = stmt.query_map(params![MODEL_ID], |row| {
            let chunk_id: String = row.get(0)?;
            let text: String = row.get(1)?;
            let stored_hash: Option<String> = row.get(2)?;
            Ok((chunk_id, text, stored_hash))
        })?;
        for row in rows {
            let (chunk_id, text, stored_hash) = row?;
            let content_hash = stored_hash.unwrap_or_else(|| content_hash_hex(&text));
            pending.push(PendingChunk {
                chunk_id,
                text,
                content_hash,
            });
        }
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

    let pending = select_pending_chunks(conn, limit)?;
    let total_to_embed = pending.len();
    let mut embedded = 0usize;
    let mut run_cache: HashMap<String, Vec<f32>> = HashMap::new();

    for batch in pending.chunks(batch_size) {
        // Deduplicate identical `content_hash`es before running ONNX inference
        // to save compute while still persisting the vector for every pending
        // chunk row so CLI and Desktop agree 100% on coverage.
        let mut unique_hashes: Vec<String> = Vec::new();
        let mut unique_texts: Vec<String> = Vec::new();
        let mut batch_vectors: HashMap<String, Vec<f32>> = HashMap::new();

        for chunk in batch {
            if batch_vectors.contains_key(&chunk.content_hash) {
                continue;
            }
            if let Some(cached) = run_cache.get(&chunk.content_hash) {
                batch_vectors.insert(chunk.content_hash.clone(), cached.clone());
                continue;
            }
            // Mark hash as queued so duplicates within this batch only infer once.
            batch_vectors.insert(chunk.content_hash.clone(), Vec::new());
            unique_hashes.push(chunk.content_hash.clone());
            unique_texts.push(chunk.text.clone());
        }

        if !unique_texts.is_empty() {
            let computed = embedder.embed_batch(&unique_texts)?;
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

        let payload: Vec<EmbeddedChunk> = batch
            .iter()
            .map(|chunk| {
                let vector = batch_vectors
                    .get(&chunk.content_hash)
                    .cloned()
                    .unwrap_or_default();
                EmbeddedChunk {
                    chunk_id: chunk.chunk_id.clone(),
                    content_hash: chunk.content_hash.clone(),
                    model_id: MODEL_ID.to_string(),
                    vector,
                }
            })
            .collect();

        let tx = conn.transaction()?;
        let applied = apply_chunks(&tx, &payload)?;
        tx.commit()?;
        embedded += applied;

        if let Some(callback) = on_progress.as_deref_mut() {
            callback(embedded, total_to_embed);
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
        fn embed_batch(&mut self, texts: &[String]) -> Result<Vec<Vec<f32>>, EmbedError> {
            let mut out = Vec::with_capacity(texts.len());
            for text in texts {
                self.inferred_texts.push(text.clone());
                let mut vec = vec![0.0f32; VECTOR_DIM];
                let first_byte = text.bytes().next().unwrap_or(1) as f32;
                vec[0] = 1.0;
                vec[1] = first_byte / 255.0;
                out.push(vec);
            }
            Ok(out)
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

    fn count(conn: &Connection, table: &str) -> i64 {
        conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
            .unwrap()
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
    fn apply_delete_clear_roundtrip() {
        let conn = db();
        insert_chunk(&conn, "c1", "hello", Some("h1"));
        insert_chunk(&conn, "c2", "world", Some("h2"));

        let applied = apply_chunks(
            &conn,
            &[
                EmbeddedChunk {
                    chunk_id: "c1".into(),
                    content_hash: "h1".into(),
                    model_id: MODEL_ID.into(),
                    vector: unit_vector(1.0),
                },
                EmbeddedChunk {
                    chunk_id: "c2".into(),
                    content_hash: "h2".into(),
                    model_id: MODEL_ID.into(),
                    vector: unit_vector(0.5),
                },
            ],
        )
        .unwrap();
        assert_eq!(applied, 2);
        assert_eq!(count(&conn, "chunk_embeddings"), 2);
        assert_eq!(count(&conn, "chunk_vectors"), 2);
        assert!(has_embeddings(&conn).unwrap());

        assert_eq!(delete_chunks(&conn, &["c1".into()]).unwrap(), 1);
        assert_eq!(count(&conn, "chunk_embeddings"), 1);
        assert_eq!(count(&conn, "chunk_vectors"), 1);

        assert_eq!(clear_embeddings(&conn).unwrap(), 1);
        assert_eq!(count(&conn, "chunk_embeddings"), 0);
        assert_eq!(count(&conn, "chunk_vectors"), 0);
        assert!(!has_embeddings(&conn).unwrap());
    }

    #[test]
    fn apply_rejects_wrong_dimension_and_stale_chunk() {
        let conn = db();
        insert_chunk(&conn, "c1", "hello", Some("h1"));

        let bad_dim = apply_chunks(
            &conn,
            &[EmbeddedChunk {
                chunk_id: "c1".into(),
                content_hash: "h1".into(),
                model_id: MODEL_ID.into(),
                vector: vec![1.0, 2.0],
            }],
        );
        assert!(matches!(bad_dim, Err(EmbedError::InvalidDimension { .. })));

        let stale = apply_chunks(
            &conn,
            &[EmbeddedChunk {
                chunk_id: "c1".into(),
                content_hash: "wrong-hash".into(),
                model_id: MODEL_ID.into(),
                vector: unit_vector(1.0),
            }],
        );
        assert!(matches!(stale, Err(EmbedError::Stale(_))));
        assert_eq!(count(&conn, "chunk_embeddings"), 0);
    }

    #[test]
    fn backfill_prunes_orphans_deduplicates_inference_and_respects_limit() {
        let mut conn = db();
        // Legacy chunk with NULL content_hash + two chunks sharing identical text.
        let shared_text = "Quarterly planning notes";
        let shared_hash = content_hash_hex(shared_text);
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
}
