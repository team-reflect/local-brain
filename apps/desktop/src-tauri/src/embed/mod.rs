//! Thin Tauri command surface for local embeddings and vector persistence.
//!
//! Delegates model downloading, ONNX inference, and `sqlite-vec` persistence to
//! [`brain_embed`]. Semantic search is strictly additive: every runtime failure
//! degrades cleanly to `EmbedStatus::Failed` while lexical search keeps working.

mod runtime;

use brain_embed::{effective_cache_dir, EmbeddedChunk};
use tauri::{AppHandle, Manager, State};

use crate::db::{ActiveDatabaseIdentity, DbState};
use crate::error::{AppError, AppResult};

pub use runtime::{EmbedState, EmbedStatus};

/// Current runtime status. Poll this; it carries live download progress.
#[tauri::command]
pub fn embed_status(state: State<'_, EmbedState>) -> AppResult<EmbedStatus> {
    Ok(state.status())
}

/// Identity of the database an embedding pass is about to inspect. Every later
/// derived-index write must present this same path + generation.
#[tauri::command]
pub fn embed_database_identity(db: State<'_, DbState>) -> AppResult<ActiveDatabaseIdentity> {
    db.active_database_identity()
}

/// Ensure the model is loaded, downloading it on first use. Idempotent: a
/// concurrent call while loading returns immediately. Runs the load on a
/// blocking thread — model init is seconds even when cached.
#[tauri::command]
pub async fn embed_ensure(app: AppHandle, state: State<'_, EmbedState>) -> AppResult<EmbedStatus> {
    // Resolve the cache dir BEFORE flipping to Loading so `download_missing_with_progress`
    // and `load_with_cache_dir` always use the same effective directory.
    let app_data_models = app
        .path()
        .app_data_dir()
        .map_err(|err| AppError::io(format!("no app data dir: {err}")))?
        .join("models");
    let cache_dir = effective_cache_dir(&app_data_models);
    Ok(state.ensure_loaded(cache_dir).await)
}

/// Embed a batch of texts → 384-dim vectors, off the UI thread. Errors if the
/// model isn't `Ready` (callers gate on `embed_status`/`embed_ensure`).
#[tauri::command]
pub async fn embed_texts(
    texts: Vec<String>,
    state: State<'_, EmbedState>,
) -> AppResult<Vec<Vec<f32>>> {
    state.embed_texts(texts).await
}

/// Apply a batch of freshly-embedded chunks: upsert each `(chunk_id, model_id)`
/// row and its vec0 vector, but only on the exact database connection the TS
/// pipeline inspected before doing model work.
#[tauri::command]
pub async fn embed_apply(
    db: State<'_, DbState>,
    expected_database_path: String,
    expected_generation: u64,
    chunks: Vec<EmbeddedChunk>,
) -> AppResult<usize> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.with_expected_connection_mut(&expected_database_path, expected_generation, |conn| {
            brain_embed::apply_chunks(conn, &chunks).map_err(AppError::from)
        })
    })
    .await
    .map_err(|err| AppError::io(format!("embedding apply task panicked: {err}")))?
}

/// Drop the embeddings for content chunks that no longer exist (pruning).
#[tauri::command]
pub async fn embed_delete(
    db: State<'_, DbState>,
    expected_database_path: String,
    expected_generation: u64,
    chunk_ids: Vec<String>,
) -> AppResult<usize> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.with_expected_connection_mut(&expected_database_path, expected_generation, |conn| {
            brain_embed::delete_chunks(conn, &chunk_ids).map_err(AppError::from)
        })
    })
    .await
    .map_err(|err| AppError::io(format!("embedding delete task panicked: {err}")))?
}

/// Wipe every embedding + vector (rebuild / model change). Product data and the
/// FTS index are untouched — only this derived projection is cleared.
#[tauri::command]
pub async fn embed_clear(
    db: State<'_, DbState>,
    expected_database_path: String,
    expected_generation: u64,
) -> AppResult<usize> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.with_expected_connection_mut(&expected_database_path, expected_generation, |conn| {
            brain_embed::clear_embeddings(conn).map_err(AppError::from)
        })
    })
    .await
    .map_err(|err| AppError::io(format!("embedding clear task panicked: {err}")))?
}

#[cfg(test)]
mod e2e {
    //! End-to-end validation of the real native path via [`brain_embed::LocalEmbedder`].
    //! Ignored by default because it downloads ~90MB on first run; exercise with:
    //!   cargo test -p local-brain-desktop -- --ignored embeds_and_ranks_by_meaning

    use brain_embed::{apply_chunks, vector_json, EmbeddedChunk, LocalEmbedder, MODEL_ID};

    #[test]
    #[ignore = "downloads ~90MB model; run with --ignored and network access"]
    fn embeds_and_ranks_by_meaning() {
        let mut model = LocalEmbedder::load_default().unwrap();
        let docs = vec![
            "Quarterly revenue grew on strong enterprise software sales.".to_string(),
            "My cat likes to nap in the afternoon sun by the window.".to_string(),
        ];
        let vectors = model.embed_texts(&docs).unwrap();
        assert_eq!(
            vectors[0].len(),
            brain_embed::VECTOR_DIM,
            "LocalEmbedder must produce 384-dim vectors"
        );

        let conn = brain_schema::open_in_memory().unwrap();
        for i in 0..vectors.len() {
            conn.execute(
                "INSERT INTO content_chunks \
                 (id, record_type, record_id, chunk_index, text, content_hash) \
                 VALUES (?1, 'document', ?1, 0, 'text', ?2)",
                rusqlite::params![format!("c{i}"), format!("h{i}")],
            )
            .unwrap();
        }
        let chunks: Vec<EmbeddedChunk> = vectors
            .iter()
            .enumerate()
            .map(|(i, vector)| EmbeddedChunk {
                chunk_id: format!("c{i}"),
                content_hash: format!("h{i}"),
                model_id: MODEL_ID.to_string(),
                vector: vector.clone(),
            })
            .collect();
        apply_chunks(&conn, &chunks).unwrap();

        let query = model
            .embed_query("How did our company sales perform last quarter?")
            .unwrap();
        let nearest: String = conn
            .query_row(
                "SELECT ce.chunk_id FROM chunk_vectors v \
                 JOIN chunk_embeddings ce ON ce.id = v.rowid \
                 WHERE v.embedding MATCH ?1 AND k = 2 ORDER BY v.distance LIMIT 1",
                rusqlite::params![vector_json(&query)],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            nearest, "c0",
            "semantic KNN should surface the revenue chunk"
        );
    }
}
