//! The local embedding runtime: `llama-cpp-2` + EmbeddingGemma 300M Q8_0
//! (256-dim, Matryoshka-truncated, asymmetric query/document prompts) running
//! in-process off the UI thread.
//!
//! The model (~334 MB GGUF) is downloaded on demand into app data (or reused
//! read-only from Reflect Desktop's cache when present) — never bundled — and
//! every failure degrades to a reported "unavailable" state (the same
//! recoverable contract as sqlite-vec): semantic search is strictly additive,
//! so nothing here may ever take the app down.
//!
//! Unlike Reflect Open, the desktop has no Tauri event channel wired into the
//! IPC bridge, so progress is *polled*: `embed_status` reports the latest byte
//! counts the runtime has stored, and the frontend re-queries while loading.

mod write;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use brain_embed::{
    download_model, effective_cache_dir, remove_other_models, supported, LocalEmbedder, MODEL_SIZE,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use crate::db::{ActiveDatabaseIdentity, DbState};
use crate::error::{AppError, AppResult};

pub use brain_embed::MODEL_ID;
pub use write::EmbeddedChunk;

// The SQLite vec0 schema must always match the embedding runtime's vector width.
const _: () = assert!(brain_embed::VECTOR_DIM == brain_schema::EMBEDDING_DIMS);

/// Byte counts for an active model download. Absent until the download starts;
/// after the last byte it stays at 100% through the model-load phase.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ByteProgress {
    pub downloaded: u64,
    pub total: u64,
}

/// The runtime status, serialized as `{ status, ... }` for the TS zod union.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "status"
)]
pub enum EmbedStatus {
    /// No model loaded yet; `embed_ensure` will download/load it.
    Uninitialized,
    /// Download/load in progress (first run downloads ~334 MB). The runtime
    /// keeps the latest byte counts so polls report real progress.
    Loading {
        #[serde(skip_serializing_if = "Option::is_none")]
        progress: Option<ByteProgress>,
    },
    /// `embed_query` / `embed_chunks` are ready; `model` is recorded per vector.
    Ready { model: String },
    /// Load failed; semantic search is unavailable (lexical still works).
    Failed { message: String },
    /// This platform or CPU cannot run the local embedding runtime (e.g. Intel
    /// macOS or an x86_64 CPU without AVX2/FMA/F16C).
    Unsupported,
}

/// One pending content chunk sent from the TS backfill pipeline to
/// [`embed_chunks`]. Vectors never cross the IPC bridge.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChunkToEmbed {
    pub chunk_id: String,
    pub content_hash: String,
    pub text: String,
}

#[derive(Default)]
enum Runtime {
    #[default]
    Uninitialized,
    Loading {
        progress: Option<ByteProgress>,
    },
    // llama.cpp's context encode takes `&mut self`, so the model sits behind
    // its own Mutex. `embed_chunks` locks per unique chunk so interactive
    // `embed_query` calls can interleave between chunks of a backfill batch.
    Ready(Arc<Mutex<LocalEmbedder>>),
    Failed(String),
}

/// Process-wide embedding runtime state.
#[derive(Default)]
pub struct EmbedState(Mutex<Runtime>);

/// Lock the runtime state, recovering from a poisoned mutex rather than erroring.
///
/// The guarded value is a small status enum, not data a panic could leave half-
/// written, so taking the inner guard is safe. Recovery is what keeps the load
/// robust: `embed_ensure`'s terminal `Ready`/`Failed` write goes through this, so
/// a poisoned lock (an earlier panic while holding it) can never abort that write
/// and wedge the runtime in `Loading` — later `embed_ensure` calls return early
/// on `Loading`, so a wedge would disable semantic search permanently. Returns an
/// `AppResult` purely to keep call sites uniform; it no longer fails.
fn lock_state(state: &EmbedState) -> AppResult<std::sync::MutexGuard<'_, Runtime>> {
    Ok(state
        .0
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()))
}

fn status_of(runtime: &Runtime) -> EmbedStatus {
    match runtime {
        Runtime::Uninitialized => EmbedStatus::Uninitialized,
        Runtime::Loading { progress } => EmbedStatus::Loading {
            progress: *progress,
        },
        Runtime::Ready(_) => EmbedStatus::Ready {
            model: MODEL_ID.to_string(),
        },
        Runtime::Failed(message) => EmbedStatus::Failed {
            message: message.clone(),
        },
    }
}

fn unsupported_error() -> AppError {
    AppError::unknown("the embedding runtime is not supported on this platform")
}

/// Record download progress on the runtime state, so an `embed_status` poll
/// (e.g. a settings surface opened mid-download) reports the same bytes the
/// downloader has seen. Only an in-flight load is updated.
fn store_progress(app: &AppHandle, progress: ByteProgress) {
    let state = app.state::<EmbedState>();
    let Ok(mut runtime) = state.0.lock() else {
        return;
    };
    if matches!(*runtime, Runtime::Loading { .. }) {
        *runtime = Runtime::Loading {
            progress: Some(progress),
        };
    }
}

/// How many newly-downloaded bytes accumulate between progress updates.
const PROGRESS_STEP: u64 = 1024 * 1024;

/// Current runtime status. Poll this; it carries live download progress.
#[tauri::command]
pub fn embed_status(state: State<EmbedState>) -> AppResult<EmbedStatus> {
    if !supported() {
        return Ok(EmbedStatus::Unsupported);
    }
    let runtime = lock_state(&state)?;
    Ok(status_of(&runtime))
}

/// Identity of the database an embedding pass is about to inspect. Every later
/// derived-index write must present this same path + generation.
#[tauri::command]
pub fn embed_database_identity(db: State<DbState>) -> AppResult<ActiveDatabaseIdentity> {
    db.active_database_identity()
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

    {
        let mut runtime = lock_state(&state)?;
        match &*runtime {
            Runtime::Ready(_) | Runtime::Loading { .. } => return Ok(status_of(&runtime)),
            Runtime::Uninitialized | Runtime::Failed(_) => {
                *runtime = Runtime::Loading { progress: None };
            }
        }
    }

    // From here every path — success, download error, load failure, even a
    // panicked blocking task — must land the state in Ready or Failed: an
    // early `?` would wedge the runtime in Loading forever (later ensures
    // return early on Loading).
    let mut stored_bytes: Option<u64> = None;
    let downloaded = download_model(&cache_dir, |bytes| {
        // `abs_diff`: the count drops to zero if the server ignores Range and
        // restarts from byte 0.
        let due = stored_bytes
            .is_none_or(|last| bytes.abs_diff(last) >= PROGRESS_STEP || bytes == MODEL_SIZE);
        if due {
            stored_bytes = Some(bytes);
            store_progress(
                &app,
                ByteProgress {
                    downloaded: bytes,
                    total: MODEL_SIZE,
                },
            );
        }
    })
    .await
    .map_err(|err| err.to_string());

    let loaded: Result<LocalEmbedder, String> = match downloaded {
        Ok(path) => {
            match tauri::async_runtime::spawn_blocking(move || {
                let embedder =
                    LocalEmbedder::load_from_file(&path).map_err(|err| err.to_string())?;
                if !hf_home_overridden {
                    remove_other_models(&app_data_models, &path);
                }
                Ok(embedder)
            })
            .await
            {
                Ok(result) => result,
                Err(err) => Err(format!("embedding load task panicked: {err}")),
            }
        }
        Err(message) => Err(message),
    };

    let status = {
        let mut runtime = lock_state(&state)?;
        *runtime = match loaded {
            Ok(model) => Runtime::Ready(Arc::new(Mutex::new(model))),
            Err(message) => Runtime::Failed(message),
        };
        status_of(&runtime)
    };
    Ok(status)
}

fn ready_model(state: &EmbedState) -> AppResult<Arc<Mutex<LocalEmbedder>>> {
    let runtime = lock_state(state)?;
    match &*runtime {
        Runtime::Ready(model) => Ok(Arc::clone(model)),
        _ => Err(AppError::io("embedding model is not loaded")),
    }
}

/// Embed a single search query using the query prompt -> 256-dim unit vector.
/// Rejects if unsupported or the model is not `Ready`.
#[tauri::command]
pub async fn embed_query(text: String, state: State<'_, EmbedState>) -> AppResult<Vec<f32>> {
    if !supported() {
        return Err(unsupported_error());
    }
    let model = ready_model(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut model = model
            .lock()
            .map_err(|_| AppError::io("embedding model lock poisoned"))?;
        model
            .embed_query(&text)
            .map_err(|err| AppError::io(format!("embedding failed: {err}")))
    })
    .await
    .map_err(|err| AppError::io(format!("embedding task panicked: {err}")))?
}

/// Deduplicate identical `content_hash`es within `chunks`, invoke `embed_one`
/// once per unique chunk, and assemble `EmbeddedChunk` payloads in the original
/// order.
fn embed_chunk_batch(
    chunks: Vec<ChunkToEmbed>,
    mut embed_one: impl FnMut(&str) -> AppResult<Vec<f32>>,
) -> AppResult<Vec<EmbeddedChunk>> {
    let mut vectors_by_hash: HashMap<String, Vec<f32>> = HashMap::new();
    for chunk in &chunks {
        if vectors_by_hash.contains_key(&chunk.content_hash) {
            continue;
        }
        let vector = embed_one(&chunk.text)?;
        vectors_by_hash.insert(chunk.content_hash.clone(), vector);
    }

    Ok(chunks
        .into_iter()
        .map(|chunk| {
            let vector = vectors_by_hash
                .get(&chunk.content_hash)
                .cloned()
                .unwrap_or_default();
            EmbeddedChunk {
                chunk_id: chunk.chunk_id,
                content_hash: chunk.content_hash,
                model_id: MODEL_ID.to_string(),
                vector,
            }
        })
        .collect())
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
        return Err(unsupported_error());
    }
    if chunks.is_empty() {
        return db.with_expected_connection_mut(
            &expected_database_path,
            expected_generation,
            |conn| write::apply_chunks(conn, &[]),
        );
    }

    let model = ready_model(&state)?;
    let embedded = tauri::async_runtime::spawn_blocking(move || {
        embed_chunk_batch(chunks, |text| {
            let mut guard = model
                .lock()
                .map_err(|_| AppError::io("embedding model lock poisoned"))?;
            guard
                .embed_document(text)
                .map_err(|err| AppError::io(format!("embedding failed: {err}")))
        })
    })
    .await
    .map_err(|err| AppError::io(format!("embedding task panicked: {err}")))??;

    db.with_expected_connection_mut(&expected_database_path, expected_generation, |conn| {
        write::apply_chunks(conn, &embedded)
    })
}

/// Drop the embeddings for content chunks that no longer exist (pruning).
#[tauri::command]
pub fn embed_delete(
    db: State<DbState>,
    expected_database_path: String,
    expected_generation: u64,
    chunk_ids: Vec<String>,
) -> AppResult<usize> {
    db.with_expected_connection_mut(&expected_database_path, expected_generation, |conn| {
        write::delete_chunks(conn, &chunk_ids)
    })
}

/// Wipe every embedding + vector (rebuild / model change). Product data and the
/// FTS index are untouched — only this derived projection is cleared.
#[tauri::command]
pub fn embed_clear(
    db: State<DbState>,
    expected_database_path: String,
    expected_generation: u64,
) -> AppResult<usize> {
    db.with_expected_connection_mut(&expected_database_path, expected_generation, write::clear)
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
mod batch_embed {
    use super::*;

    #[test]
    fn deduplicates_identical_hashes_and_preserves_order() {
        let chunks = vec![
            ChunkToEmbed {
                chunk_id: "c1".into(),
                content_hash: "h-shared".into(),
                text: "Shared text".into(),
            },
            ChunkToEmbed {
                chunk_id: "c2".into(),
                content_hash: "h-unique".into(),
                text: "Unique text".into(),
            },
            ChunkToEmbed {
                chunk_id: "c3".into(),
                content_hash: "h-shared".into(),
                text: "Shared text".into(),
            },
        ];

        let mut inferred = Vec::new();
        let embedded = embed_chunk_batch(chunks, |text| {
            inferred.push(text.to_string());
            Ok(vec![inferred.len() as f32])
        })
        .unwrap();

        assert_eq!(inferred, vec!["Shared text", "Unique text"]);
        assert_eq!(embedded.len(), 3);
        assert_eq!(embedded[0].chunk_id, "c1");
        assert_eq!(embedded[0].vector, vec![1.0]);
        assert_eq!(embedded[1].chunk_id, "c2");
        assert_eq!(embedded[1].vector, vec![2.0]);
        assert_eq!(embedded[2].chunk_id, "c3");
        assert_eq!(embedded[2].vector, vec![1.0]);
        assert!(embedded.iter().all(|c| c.model_id == MODEL_ID));
    }

    #[test]
    fn serializes_unsupported_status_tag() {
        let value = serde_json::to_value(EmbedStatus::Unsupported).unwrap();
        assert_eq!(value, serde_json::json!({ "status": "unsupported" }));
    }
}

#[cfg(test)]
mod load_state {
    //! The load state transition must be robust (Bugbot "Load can wedge Loading
    //! state"): `embed_ensure` flips the runtime to `Loading`, runs the load,
    //! then writes the terminal `Ready`/`Failed`. If that final write could
    //! fail on a poisoned lock, the runtime would stay `Loading` forever and
    //! every later `embed_ensure` would return early without retrying.
    //! `lock_state` recovers a poisoned mutex, so the terminal write always
    //! lands.

    use super::{lock_state, ByteProgress, EmbedState, Runtime};
    use std::sync::Arc;

    #[test]
    fn lock_recovers_from_a_poisoned_mutex_so_loading_cannot_wedge() {
        let state = Arc::new(EmbedState::default());

        // Drive the runtime into `Loading`, exactly as `embed_ensure` does before
        // the blocking model load.
        {
            let mut runtime = lock_state(&state).unwrap();
            *runtime = Runtime::Loading {
                progress: Some(ByteProgress {
                    downloaded: 1,
                    total: 2,
                }),
            };
        }

        // A panic while holding the lock poisons the mutex (e.g. a progress write
        // or load step panicked mid-flight).
        let poisoner = Arc::clone(&state);
        let _ = std::thread::spawn(move || {
            let _guard = poisoner.0.lock().unwrap();
            panic!("poison the embed state mutex");
        })
        .join();

        // The terminal transition must still land instead of erroring out and
        // leaving the runtime stuck in `Loading`.
        let mut runtime = lock_state(&state).expect("a poisoned lock must recover, not error");
        *runtime = Runtime::Failed("load failed".to_string());
        assert!(
            matches!(&*runtime, Runtime::Failed(message) if message == "load failed"),
            "the runtime must reach a terminal state after a poisoned lock",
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

    use super::write::{apply_chunks, EmbeddedChunk};
    use brain_embed::{vector_json, LocalEmbedder, VECTOR_DIM};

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
                model_id: super::MODEL_ID.to_string(),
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
