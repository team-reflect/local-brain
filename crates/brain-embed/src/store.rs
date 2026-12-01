//! Low-level `sqlite-vec` persistence for `chunk_embeddings` and
//! `chunk_vectors`.
//!
//! `content_chunks` is the durable unit; `chunk_embeddings` + `chunk_vectors`
//! are a rebuildable projection keyed by `(chunk_id, model_id)`.

use std::fmt::Write as _;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::{EmbedError, MODEL_ID, VECTOR_DIM};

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

/// Format a float slice as the JSON array text accepted by `sqlite-vec`'s
/// `vec0`, writing directly into a single pre-sized `String` without
/// per-element allocations.
pub fn vector_json(vector: &[f32]) -> String {
    let mut out = String::with_capacity(vector.len() * 12 + 2);
    out.push('[');
    for (i, value) in vector.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        let _ = write!(out, "{value}");
    }
    out.push(']');
    out
}

fn validate_chunk_vector(chunk: &EmbeddedChunk) -> Result<(), EmbedError> {
    if chunk.vector.len() != VECTOR_DIM {
        return Err(EmbedError::InvalidDimension {
            chunk_id: chunk.chunk_id.clone(),
            actual: chunk.vector.len(),
            expected: VECTOR_DIM,
        });
    }
    if chunk.vector.iter().any(|value| !value.is_finite()) {
        return Err(EmbedError::Model(format!(
            "embedding for chunk {} contains a non-finite float value",
            chunk.chunk_id
        )));
    }
    Ok(())
}

fn upsert_single_chunk(conn: &Connection, chunk: &EmbeddedChunk) -> Result<(), EmbedError> {
    let existing: Option<i64> = conn
        .prepare_cached("SELECT id FROM chunk_embeddings WHERE chunk_id = ?1 AND model_id = ?2")?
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
    Ok(())
}

/// Upsert each chunk's embedding strictly: validate all chunks first
/// (dimension, finite floats, and current `content_chunks.content_hash`), then
/// replace any prior `(chunk_id, model_id)` row and its `vec0` vector and
/// insert the new pair.
///
/// Callers should wrap this in a SQLite transaction so the batch is atomic.
pub fn apply_chunks(conn: &Connection, chunks: &[EmbeddedChunk]) -> Result<usize, EmbedError> {
    // Validate the entire payload before replacing any vectors. Embedding runs
    // outside the DB lock, so a concurrent edit can replace/delete a chunk while
    // inference is in flight; applying a stale vector would make semantic search
    // disagree with the durable chunk text.
    for chunk in chunks {
        validate_chunk_vector(chunk)?;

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
        upsert_single_chunk(conn, chunk)?;
        applied += 1;
    }
    Ok(applied)
}

/// Upsert each chunk's embedding in lenient backfill mode: validates vector
/// dimensions and finite floats up front (failing the batch on model errors),
/// then skips any individual chunk whose `content_chunks` row was modified or
/// deleted concurrently while model inference was running.
pub(crate) fn apply_chunks_lenient(
    conn: &Connection,
    chunks: &[EmbeddedChunk],
) -> Result<usize, EmbedError> {
    for chunk in chunks {
        validate_chunk_vector(chunk)?;
    }

    let mut applied = 0;
    for chunk in chunks {
        let current_hash: Option<Option<String>> = conn
            .prepare_cached("SELECT content_hash FROM content_chunks WHERE id = ?1")?
            .query_row(params![chunk.chunk_id], |row| row.get(0))
            .optional()?;
        if !matches!(current_hash, Some(Some(ref hash)) if hash == &chunk.content_hash) {
            continue;
        }
        upsert_single_chunk(conn, chunk)?;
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

/// Drop every embedding + vector belonging to `content_chunks` for
/// `(record_type, record_id)`. Call before deleting the owning `content_chunks`
/// rows (or follow up with [`prune_orphans`]). Returns the number of
/// `chunk_embeddings` rows deleted.
pub fn delete_record_embeddings(
    conn: &Connection,
    record_type: &str,
    record_id: &str,
) -> Result<usize, EmbedError> {
    conn.prepare_cached(
        "DELETE FROM chunk_vectors WHERE rowid IN (
           SELECT ce.id
           FROM chunk_embeddings ce
           JOIN content_chunks cc ON cc.id = ce.chunk_id
           WHERE cc.record_type = ?1 AND cc.record_id = ?2
         )",
    )?
    .execute(params![record_type, record_id])?;
    let deleted = conn
        .prepare_cached(
            "DELETE FROM chunk_embeddings WHERE chunk_id IN (
               SELECT id FROM content_chunks
               WHERE record_type = ?1 AND record_id = ?2
             )",
        )?
        .execute(params![record_type, record_id])?;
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::status::has_embeddings;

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

    fn insert_chunk(
        conn: &Connection,
        id: &str,
        record_type: &str,
        record_id: &str,
        chunk_index: i64,
        text: &str,
        hash: Option<&str>,
    ) {
        conn.execute(
            "INSERT INTO content_chunks \
             (id, record_type, record_id, chunk_index, text, content_hash) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, record_type, record_id, chunk_index, text, hash],
        )
        .unwrap();
    }

    #[test]
    fn vector_json_formats_floats_without_spaces() {
        assert_eq!(vector_json(&[]), "[]");
        assert_eq!(vector_json(&[1.0, -0.5, 0.25]), "[1,-0.5,0.25]");
    }

    #[test]
    fn apply_delete_clear_roundtrip() {
        let conn = db();
        insert_chunk(&conn, "c1", "document", "d1", 0, "hello", Some("h1"));
        insert_chunk(&conn, "c2", "document", "d2", 0, "world", Some("h2"));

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
    fn delete_record_embeddings_removes_only_matching_record() {
        let conn = db();
        insert_chunk(&conn, "c1", "document", "doc-1", 0, "a", Some("h1"));
        insert_chunk(&conn, "c2", "document", "doc-1", 1, "b", Some("h2"));
        insert_chunk(&conn, "c3", "document", "doc-2", 0, "c", Some("h3"));
        insert_chunk(&conn, "c4", "interaction", "doc-1", 0, "d", Some("h4"));

        apply_chunks(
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
                    vector: unit_vector(0.8),
                },
                EmbeddedChunk {
                    chunk_id: "c3".into(),
                    content_hash: "h3".into(),
                    model_id: MODEL_ID.into(),
                    vector: unit_vector(0.6),
                },
                EmbeddedChunk {
                    chunk_id: "c4".into(),
                    content_hash: "h4".into(),
                    model_id: MODEL_ID.into(),
                    vector: unit_vector(0.4),
                },
            ],
        )
        .unwrap();

        let removed = delete_record_embeddings(&conn, "document", "doc-1").unwrap();
        assert_eq!(removed, 2);
        assert_eq!(count(&conn, "chunk_embeddings"), 2);
        assert_eq!(count(&conn, "chunk_vectors"), 2);
    }

    #[test]
    fn apply_rejects_wrong_dimension_non_finite_and_stale_chunk() {
        let conn = db();
        insert_chunk(&conn, "c1", "document", "c1", 0, "hello", Some("h1"));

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

        for bad_val in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let mut vec = unit_vector(1.0);
            vec[10] = bad_val;
            let err = apply_chunks(
                &conn,
                &[EmbeddedChunk {
                    chunk_id: "c1".into(),
                    content_hash: "h1".into(),
                    model_id: MODEL_ID.into(),
                    vector: vec,
                }],
            );
            assert!(
                matches!(err, Err(EmbedError::Model(_))),
                "expected non-finite float {bad_val} to be rejected"
            );
        }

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
}
