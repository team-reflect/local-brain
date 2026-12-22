//! Thin Tauri command surface for local embeddings (`llama-cpp-2` +
//! EmbeddingGemma 300M Q8_0, 256-dim, asymmetric query/document prompts) and
//! `sqlite-vec` vector persistence.
//!
//! Delegates model downloading, llama.cpp inference, and `sqlite-vec`
//! persistence to [`brain_embed`]. Semantic search is strictly additive: every
//! runtime failure degrades cleanly to `EmbedStatus::Failed` or
//! `EmbedStatus::Unsupported` while lexical search keeps working.
//!
//! Unlike Reflect Open, the desktop has no Tauri event channel wired into the
//! IPC bridge, so progress is *polled*: `embed_status` reports the latest byte
//! counts written by the background downloader.

mod runtime;

use brain_embed::{effective_cache_dir, supported};
use tauri::{AppHandle, Manager, State};

use crate::db::{ActiveDatabaseIdentity, DbState};
use crate::error::{AppError, AppResult};

pub use runtime::{ChunkToEmbed, EmbedState, EmbedStatus};

// The SQLite vec0 schema must always match the embedding runtime's vector width.
const _: () = assert!(brain_embed::VECTOR_DIM == brain_schema::EMBEDDING_DIMS);

/// Current runtime status. Poll this; it carries live download progress.
#[tauri::command]
pub fn embed_status(state: State<'_, EmbedState>) -> AppResult<EmbedStatus> {
    Ok(state.status())
}

/// Identity of the database an embedding pass is about to inspect. Every later
/// derived-index write must present this same path + generation.
#[tauri::command]
pub async fn embed_database_identity(db: State<'_, DbState>) -> AppResult<ActiveDatabaseIdentity> {
    crate::db::active_database_identity(db).await
}

/// Ensure the model is loaded, downloading it on first use. Idempotent: a
/// concurrent call while loading returns immediately. Runs the load off the UI
/// thread.
#[tauri::command]
pub async fn embed_ensure(app: AppHandle, state: State<'_, EmbedState>) -> AppResult<EmbedStatus> {
    if !supported() {
        return Ok(EmbedStatus::Unsupported);
    }

    // Resolve the cache dir BEFORE flipping to Loading: it's the only step here
    // that may fail without a guaranteed state transition afterwards.
    let app_data_models = app
        .path()
        .app_data_dir()
        .map_err(|err| AppError::io(format!("no app data dir: {err}")))?
        .join("models");
    let hf_home_overridden = std::env::var("HF_HOME")
        .ok()
        .is_some_and(|value| !value.trim().is_empty());
    let cache_dir = effective_cache_dir(&app_data_models);
    Ok(state
        .ensure_loaded(app_data_models, cache_dir, hf_home_overridden)
        .await)
}

/// Embed a single search query using the query prompt -> 256-dim unit vector.
/// Rejects if unsupported or the model is not `Ready`.
#[tauri::command]
pub async fn embed_query(text: String, state: State<'_, EmbedState>) -> AppResult<Vec<f32>> {
    state.embed_query(text).await
}

/// Embed a batch of pending content chunks using the document prompt and write
/// them atomically to SQLite on the expected database connection + generation.
///
/// Deduplicates identical `content_hash` values within the batch and acquires
/// the model mutex *per unique chunk* so an interactive [`embed_query`] call
/// can interleave between chunks of a backfill batch.
#[tauri::command]
pub async fn embed_chunks(
    db: State<'_, DbState>,
    state: State<'_, EmbedState>,
    expected_database_path: String,
    expected_generation: u64,
    chunks: Vec<ChunkToEmbed>,
) -> AppResult<usize> {
    if !supported() {
        return Err(runtime::unsupported_error());
    }
    let db = db.inner().clone();
    if chunks.is_empty() {
        return tauri::async_runtime::spawn_blocking(move || {
            db.with_expected_connection_mut(&expected_database_path, expected_generation, |conn| {
                brain_embed::apply_chunks(conn, &[]).map_err(AppError::from)
            })
        })
        .await
        .map_err(|err| AppError::io(format!("embedding apply task panicked: {err}")))?;
    }

    let embedded = state.embed_chunks(chunks).await?;
    tauri::async_runtime::spawn_blocking(move || {
        db.with_expected_connection_mut(&expected_database_path, expected_generation, |conn| {
            brain_embed::apply_chunks(conn, &embedded).map_err(AppError::from)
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
mod cache_dir {
    //! The effective cache path must be ONE value shared by the download and
    //! the loader (Bugbot #27): `HF_HOME` overrides the app-data default when
    //! set and non-empty, otherwise the default wins.

    use brain_embed::resolve_cache_dir;
    use std::path::{Path, PathBuf};

    #[test]
    fn defaults_when_hf_home_unset() {
        let default = Path::new("/app/data/models");
        assert_eq!(resolve_cache_dir(None, default), default.to_path_buf());
    }

    #[test]
    fn defaults_when_hf_home_empty() {
        let default = Path::new("/app/data/models");
        assert_eq!(
            resolve_cache_dir(Some(String::new()), default),
            default.to_path_buf()
        );
    }

    #[test]
    fn overrides_with_hf_home_when_set() {
        let default = Path::new("/app/data/models");
        assert_eq!(
            resolve_cache_dir(Some("/custom/hf".to_string()), default),
            PathBuf::from("/custom/hf")
        );
    }
}

#[cfg(test)]
mod e2e {
    //! End-to-end validation of the real native path: the actual EmbeddingGemma
    //! model produces 256-dim vectors with asymmetric prompts, `apply_chunks`
    //! stores them, and a real vec0 cosine-KNN ranks a query by *meaning*.
    //! Ignored by default because it downloads ~334 MB on first run; exercise
    //! with:
    //!   GGML_METAL_NO_RESIDENCY=1 cargo test -p local-brain-desktop -- --ignored embeds_and_ranks_by_meaning

    use brain_embed::{
        apply_chunks, vector_json, EmbeddedChunk, LocalEmbedder, MODEL_ID, VECTOR_DIM,
    };

    #[test]
    #[ignore = "downloads ~334MB model if not cached; run with --ignored and GGML_METAL_NO_RESIDENCY=1 on macOS"]
    fn embeds_and_ranks_by_meaning() {
        let mut model = LocalEmbedder::load_default().unwrap();
        let docs = [
            "Quarterly revenue grew on strong enterprise software sales.",
            "My cat likes to nap in the afternoon sun by the window.",
        ];
        let vectors: Vec<Vec<f32>> = docs
            .iter()
            .map(|doc| model.embed_document(doc).unwrap())
            .collect();
        assert_eq!(
            vectors[0].len(),
            VECTOR_DIM,
            "EmbeddingGemma must produce {VECTOR_DIM}-dim vectors"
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

        // A finance-flavoured query should rank the revenue chunk first.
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
