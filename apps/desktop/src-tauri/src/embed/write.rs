//! Embedding-table writes: `chunk_embeddings` rows + their vec0 vectors.
//! Thin desktop adapter over [`brain_embed`], mapping [`EmbedError`] into the
//! Tauri IPC [`AppError`] contract while the command layer ([`super`]) wraps
//! each write in an identity-guarded transaction via
//! `DbState::with_expected_connection_mut`.

use brain_embed::EmbedError;
use rusqlite::Connection;

use crate::error::{AppError, AppResult};

pub use brain_embed::EmbeddedChunk;

fn map_embed_error(err: EmbedError) -> AppError {
    match err {
        EmbedError::InvalidDimension { .. } => AppError::parse(err.to_string()),
        EmbedError::Stale(message) => AppError::stale(message),
        EmbedError::Sqlite(sql_err) => AppError::io(sql_err.to_string()),
        EmbedError::Model(message) | EmbedError::Io(message) => AppError::io(message),
        EmbedError::Unsupported(message) => AppError::unknown(message),
    }
}

/// Upsert each chunk's embedding: replace any prior `(chunk_id, model_id)` row
/// and its vector, then insert the new pair. Returns how many were applied.
pub(super) fn apply_chunks(conn: &Connection, chunks: &[EmbeddedChunk]) -> AppResult<usize> {
    brain_embed::apply_chunks(conn, chunks).map_err(map_embed_error)
}

/// Drop every embedding + vector for the given content-chunk ids (pruning rows
/// whose source chunk no longer exists). Returns rows deleted.
pub(super) fn delete_chunks(conn: &Connection, chunk_ids: &[String]) -> AppResult<usize> {
    brain_embed::delete_chunks(conn, chunk_ids).map_err(map_embed_error)
}

/// Wipe the whole embedding projection (rebuild / model change). Returns the
/// number of `chunk_embeddings` rows removed.
pub(super) fn clear(conn: &Connection) -> AppResult<usize> {
    brain_embed::clear_embeddings(conn).map_err(map_embed_error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use brain_embed::{MODEL_ID, VECTOR_DIM};
    use rusqlite::params;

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

    fn chunk(id: &str, hash: &str, vector: Vec<f32>) -> EmbeddedChunk {
        EmbeddedChunk {
            chunk_id: id.to_string(),
            content_hash: hash.to_string(),
            model_id: MODEL_ID.to_string(),
            vector,
        }
    }

    fn source_chunk(conn: &Connection, id: &str, hash: &str) {
        conn.execute(
            "INSERT INTO content_chunks \
             (id, record_type, record_id, chunk_index, text, content_hash) \
             VALUES (?1, 'document', ?1, 0, 'text', ?2)",
            params![id, hash],
        )
        .unwrap();
    }

    #[test]
    fn apply_inserts_row_and_vector() {
        let conn = db();
        source_chunk(&conn, "c1", "h1");
        let applied = apply_chunks(&conn, &[chunk("c1", "h1", unit_vector(1.0))]).unwrap();
        assert_eq!(applied, 1);
        assert_eq!(count(&conn, "chunk_embeddings"), 1);
        assert_eq!(count(&conn, "chunk_vectors"), 1);
    }

    #[test]
    fn apply_is_idempotent_per_chunk_and_model() {
        let conn = db();
        source_chunk(&conn, "c1", "h1");
        apply_chunks(&conn, &[chunk("c1", "h1", unit_vector(1.0))]).unwrap();
        // Re-embed the same chunk (e.g. after a rebuild): one row, not two.
        conn.execute(
            "UPDATE content_chunks SET content_hash = 'h2' WHERE id = 'c1'",
            [],
        )
        .unwrap();
        apply_chunks(&conn, &[chunk("c1", "h2", unit_vector(0.5))]).unwrap();
        assert_eq!(count(&conn, "chunk_embeddings"), 1);
        assert_eq!(count(&conn, "chunk_vectors"), 1);
        let hash: String = conn
            .query_row(
                "SELECT content_hash FROM chunk_embeddings WHERE chunk_id='c1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(hash, "h2", "the latest embedding wins");
    }

    #[test]
    fn delete_removes_rows_and_vectors() {
        let conn = db();
        source_chunk(&conn, "c1", "h1");
        source_chunk(&conn, "c2", "h2");
        apply_chunks(
            &conn,
            &[
                chunk("c1", "h1", unit_vector(1.0)),
                chunk("c2", "h2", unit_vector(0.5)),
            ],
        )
        .unwrap();
        let deleted = delete_chunks(&conn, &["c1".to_string()]).unwrap();
        assert_eq!(deleted, 1);
        assert_eq!(count(&conn, "chunk_embeddings"), 1);
        assert_eq!(count(&conn, "chunk_vectors"), 1);
    }

    #[test]
    fn clear_wipes_everything() {
        let conn = db();
        source_chunk(&conn, "c1", "h1");
        source_chunk(&conn, "c2", "h2");
        apply_chunks(
            &conn,
            &[
                chunk("c1", "h1", unit_vector(1.0)),
                chunk("c2", "h2", unit_vector(0.5)),
            ],
        )
        .unwrap();
        let removed = clear(&conn).unwrap();
        assert_eq!(removed, 2);
        assert_eq!(count(&conn, "chunk_embeddings"), 0);
        assert_eq!(count(&conn, "chunk_vectors"), 0);
    }

    #[test]
    fn apply_rejects_wrong_dimension() {
        let conn = db();
        source_chunk(&conn, "c1", "h1");
        let result = apply_chunks(&conn, &[chunk("c1", "h1", vec![1.0, 2.0, 3.0])]);
        assert!(
            matches!(result, Err(AppError::Parse { .. })),
            "a vector with wrong dimensions must be rejected as Parse"
        );
    }

    #[test]
    fn apply_rejects_missing_or_changed_source_chunks() {
        let conn = db();
        let missing = apply_chunks(&conn, &[chunk("gone", "h1", unit_vector(1.0))]);
        assert!(matches!(missing, Err(AppError::Stale { .. })));

        source_chunk(&conn, "c1", "new-hash");
        let changed = apply_chunks(&conn, &[chunk("c1", "old-hash", unit_vector(1.0))]);
        assert!(matches!(changed, Err(AppError::Stale { .. })));
        assert_eq!(count(&conn, "chunk_embeddings"), 0);
        assert_eq!(count(&conn, "chunk_vectors"), 0);
    }
}
