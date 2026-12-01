//! Read-only embedding coverage queries and legacy `content_hash` backfilling.

use brain_schema::sha256_hex;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::{EmbedError, MODEL_ID};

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

pub(crate) fn coverage_pct(embedded: usize, total: usize) -> f64 {
    if total == 0 {
        return 100.0;
    }
    let raw = (embedded as f64 / total as f64) * 100.0;
    (raw * 10.0).round() / 10.0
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
            let hash = sha256_hex(text.as_bytes());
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
