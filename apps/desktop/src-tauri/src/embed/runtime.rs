//! In-process local embedding runtime state backed by [`brain_embed::LocalEmbedder`].
//!
//! The model (`all-MiniLM-L6-v2`, 384-dim) is downloaded on demand into app
//! data via [`LocalEmbedder::download_missing_with_progress`] and loaded off
//! the UI thread. Every failure degrades to a reported `Failed` status so
//! semantic search never takes the desktop app down.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};

use brain_embed::{LocalEmbedder, MODEL_ID};
use serde::Serialize;

use crate::error::{AppError, AppResult};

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
    /// Download/load in progress (first run downloads ~90MB). The runtime keeps
    /// the latest byte counts so polls report real progress.
    Loading {
        #[serde(skip_serializing_if = "Option::is_none")]
        progress: Option<ByteProgress>,
    },
    /// `embed_texts` is ready; `model` is recorded per vector (rebuild key).
    Ready { model: String },
    /// Load failed; semantic search is unavailable (lexical still works).
    Failed { message: String },
}

#[derive(Default)]
pub(super) enum Runtime {
    #[default]
    Uninitialized,
    Loading {
        progress: Option<ByteProgress>,
    },
    // `LocalEmbedder::embed_texts` takes `&mut self`, so the model sits behind
    // its own Mutex — embed calls serialize, which batching makes irrelevant.
    Ready(Arc<Mutex<LocalEmbedder>>),
    Failed(String),
}

/// Process-wide embedding runtime state.
#[derive(Clone, Default)]
pub struct EmbedState(Arc<Mutex<Runtime>>);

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
    pub async fn ensure_loaded(&self, cache_dir: PathBuf) -> EmbedStatus {
        {
            let mut runtime = self.lock_state();
            match &*runtime {
                Runtime::Ready(_) | Runtime::Loading { .. } => return status_of(&runtime),
                Runtime::Uninitialized | Runtime::Failed(_) => {
                    *runtime = Runtime::Loading { progress: None };
                }
            }
        }

        // From here every path — success, download/load failure, or even a
        // panicked blocking task — must land the state in Ready or Failed so
        // the runtime can never wedge in Loading.
        let progress_state = self.clone();
        let loaded: Result<LocalEmbedder, String> =
            match tauri::async_runtime::spawn_blocking(move || {
                LocalEmbedder::download_missing_with_progress(&cache_dir, |downloaded, total| {
                    progress_state.store_progress(ByteProgress { downloaded, total });
                })
                .map_err(|err| err.to_string())?;
                LocalEmbedder::load_with_cache_dir(&cache_dir).map_err(|err| err.to_string())
            })
            .await
            {
                Ok(result) => result,
                Err(err) => Err(format!("embedding load task panicked: {err}")),
            };

        let mut runtime = self.lock_state();
        *runtime = match loaded {
            Ok(model) => Runtime::Ready(Arc::new(Mutex::new(model))),
            Err(message) => Runtime::Failed(message),
        };
        status_of(&runtime)
    }

    /// Embed a batch of texts into 384-dim vectors off the UI thread.
    pub async fn embed_texts(&self, texts: Vec<String>) -> AppResult<Vec<Vec<f32>>> {
        let model = {
            let runtime = self.lock_state();
            match &*runtime {
                Runtime::Ready(model) => Arc::clone(model),
                _ => return Err(AppError::io("embedding model is not loaded")),
            }
        };
        tauri::async_runtime::spawn_blocking(move || {
            let mut model = model
                .lock()
                .map_err(|_| AppError::io("embedding model lock poisoned"))?;
            model.embed_texts(&texts).map_err(AppError::from)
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
            state.status(),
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
        assert_eq!(state.status(), EmbedStatus::Uninitialized);
    }
}
