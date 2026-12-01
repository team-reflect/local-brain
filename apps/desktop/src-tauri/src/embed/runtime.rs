//! In-process local embedding runtime state backed by [`brain_embed::LocalEmbedder`]
//! (`llama-cpp-2` + EmbeddingGemma 300M Q8_0, 256-dim, asymmetric query/document
//! prompts).
//!
//! The model (~334 MB GGUF) is downloaded on demand into app data (or reused
//! read-only from Reflect Desktop's cache when present) and loaded off the UI
//! thread. Every failure degrades to a reported `Failed` or `Unsupported` status
//! so semantic search never takes the desktop app down.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};

use brain_embed::{
    download_model, remove_other_models, supported, EmbeddedChunk, LocalEmbedder, MODEL_ID,
    MODEL_SIZE,
};
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};

/// How many newly-downloaded bytes accumulate between progress updates.
const PROGRESS_STEP: u64 = 1024 * 1024;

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
/// `embed_chunks`. Vectors never cross the IPC bridge.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChunkToEmbed {
    pub chunk_id: String,
    pub content_hash: String,
    pub text: String,
}

#[derive(Default)]
pub(super) enum Runtime {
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
#[derive(Clone, Default)]
pub struct EmbedState(Arc<Mutex<Runtime>>);

pub(super) fn unsupported_error() -> AppError {
    AppError::unknown("the embedding runtime is not supported on this platform")
}

/// Deduplicate identical `content_hash`es within `chunks`, invoke `embed_one`
/// once per unique chunk, and assemble `EmbeddedChunk` payloads in the original
/// order.
pub(super) fn embed_chunk_batch(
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

impl EmbedState {
    /// Lock the runtime state, recovering from a poisoned mutex rather than
    /// erroring.
    ///
    /// The guarded value is a small status enum, not data a panic could leave
    /// half-written, so taking the inner guard is safe and guarantees that
    /// `embed_ensure`'s terminal `Ready`/`Failed` write can never fail and
    /// wedge the runtime in `Loading`.
    pub(super) fn lock_state(&self) -> MutexGuard<'_, Runtime> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Snapshot the current runtime status.
    pub fn status(&self) -> EmbedStatus {
        if !supported() {
            return EmbedStatus::Unsupported;
        }
        status_of(&self.lock_state())
    }

    /// Record download progress on the runtime state while an in-flight load is
    /// active. Uses [`Self::lock_state`] so poison recovery stays consistent.
    pub(super) fn store_progress(&self, progress: ByteProgress) {
        let mut runtime = self.lock_state();
        if matches!(*runtime, Runtime::Loading { .. }) {
            *runtime = Runtime::Loading {
                progress: Some(progress),
            };
        }
    }

    /// Ensure the embedding model is downloaded and loaded from `cache_dir`.
    /// Idempotent while `Loading` or `Ready`.
    pub async fn ensure_loaded(
        &self,
        app_data_models: PathBuf,
        cache_dir: PathBuf,
        hf_home_overridden: bool,
    ) -> EmbedStatus {
        if !supported() {
            return EmbedStatus::Unsupported;
        }

        {
            let mut runtime = self.lock_state();
            match &*runtime {
                Runtime::Ready(_) | Runtime::Loading { .. } => return status_of(&runtime),
                Runtime::Uninitialized | Runtime::Failed(_) => {
                    *runtime = Runtime::Loading { progress: None };
                }
            }
        }

        // From here every path — success, download error, load failure, even a
        // panicked blocking task — must land the state in Ready or Failed so
        // the runtime can never wedge in Loading.
        let mut stored_bytes: Option<u64> = None;
        let downloaded = download_model(&cache_dir, |bytes| {
            // `abs_diff`: the count drops to zero if the server ignores Range
            // and restarts from byte 0.
            let due = stored_bytes
                .is_none_or(|last| bytes.abs_diff(last) >= PROGRESS_STEP || bytes == MODEL_SIZE);
            if due {
                stored_bytes = Some(bytes);
                self.store_progress(ByteProgress {
                    downloaded: bytes,
                    total: MODEL_SIZE,
                });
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

        let mut runtime = self.lock_state();
        *runtime = match loaded {
            Ok(model) => Runtime::Ready(Arc::new(Mutex::new(model))),
            Err(message) => Runtime::Failed(message),
        };
        status_of(&runtime)
    }

    fn ready_model(&self) -> AppResult<Arc<Mutex<LocalEmbedder>>> {
        let runtime = self.lock_state();
        match &*runtime {
            Runtime::Ready(model) => Ok(Arc::clone(model)),
            _ => Err(AppError::io("embedding model is not loaded")),
        }
    }

    /// Embed a single search query using the query prompt -> 256-dim unit vector.
    pub async fn embed_query(&self, text: String) -> AppResult<Vec<f32>> {
        if !supported() {
            return Err(unsupported_error());
        }
        let model = self.ready_model()?;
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

    /// Embed a batch of pending chunks using the document prompt off the UI
    /// thread, locking per unique chunk so interactive [`Self::embed_query`]
    /// calls can interleave.
    pub async fn embed_chunks(&self, chunks: Vec<ChunkToEmbed>) -> AppResult<Vec<EmbeddedChunk>> {
        if !supported() {
            return Err(unsupported_error());
        }
        let model = self.ready_model()?;
        tauri::async_runtime::spawn_blocking(move || {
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
        .map_err(|err| AppError::io(format!("embedding task panicked: {err}")))?
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lock_recovers_from_a_poisoned_mutex_so_loading_cannot_wedge() {
        let state = EmbedState::default();

        {
            let mut runtime = state.lock_state();
            *runtime = Runtime::Loading {
                progress: Some(ByteProgress {
                    downloaded: 1,
                    total: 2,
                }),
            };
        }

        // A panic while holding the lock poisons the mutex.
        let poisoner = state.clone();
        let _ = std::thread::spawn(move || {
            let _guard = poisoner.0.lock().unwrap();
            panic!("poison the embed state mutex");
        })
        .join();

        // Both progress updates and terminal transitions recover cleanly.
        state.store_progress(ByteProgress {
            downloaded: 2,
            total: 2,
        });
        assert_eq!(
            status_of(&state.lock_state()),
            EmbedStatus::Loading {
                progress: Some(ByteProgress {
                    downloaded: 2,
                    total: 2,
                }),
            }
        );

        let mut runtime = state.lock_state();
        *runtime = Runtime::Failed("load failed".to_string());
        assert!(
            matches!(&*runtime, Runtime::Failed(message) if message == "load failed"),
            "the runtime must reach a terminal state after a poisoned lock",
        );
    }

    #[test]
    fn store_progress_only_updates_when_loading() {
        let state = EmbedState::default();
        state.store_progress(ByteProgress {
            downloaded: 10,
            total: 100,
        });
        assert_eq!(status_of(&state.lock_state()), EmbedStatus::Uninitialized);
    }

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
