//! In-process ONNX embedding model loader (`fastembed::TextEmbedding`) and
//! progress-reporting model downloader (`hf-hub`).

use std::cell::RefCell;
use std::path::{Path, PathBuf};

use fastembed::{EmbeddingModel, InitOptions, TextEmbedding};
use hf_hub::api::sync::ApiBuilder;
use hf_hub::api::Progress;
use hf_hub::Cache;

use crate::cache::{has_complete_model_cache, resolve_default_cache_dir};
use crate::{EmbedError, MODEL_FILES, MODEL_ID, MODEL_REPO, VECTOR_DIM};

/// Minimum newly-downloaded bytes accumulated between progress callbacks.
const PROGRESS_STEP_BYTES: u64 = 1024 * 1024;

/// Trait abstracting batch text embedding so storage/pipeline logic can be unit
/// tested deterministically without loading an ONNX model.
pub trait TextEmbedder {
    /// Embed a slice of texts into [`VECTOR_DIM`]-dimensional vectors in the
    /// same order as the input.
    fn embed_batch(&mut self, texts: &[String]) -> Result<Vec<Vec<f32>>, EmbedError>;

    /// Embed a single search query string into a [`VECTOR_DIM`]-dimensional vector.
    fn embed_query(&mut self, query: &str) -> Result<Vec<f32>, EmbedError> {
        let mut vectors = self.embed_batch(&[query.to_string()])?;
        let vector = vectors
            .pop()
            .ok_or_else(|| EmbedError::Model("embedding model returned no query vector".into()))?;
        if vector.len() != VECTOR_DIM {
            return Err(EmbedError::InvalidDimension {
                chunk_id: "query".to_string(),
                actual: vector.len(),
                expected: VECTOR_DIM,
            });
        }
        Ok(vector)
    }
}

struct DownloadProgressState<F> {
    on_progress: F,
    downloaded: u64,
    total: u64,
    reported: u64,
}

impl<F: FnMut(u64, u64)> DownloadProgressState<F> {
    fn emit(&mut self) {
        self.reported = self.downloaded;
        let total = self.total.max(self.downloaded);
        (self.on_progress)(self.downloaded, total);
    }
}

struct DownloadProgressAdapter<'a, F>(&'a RefCell<DownloadProgressState<F>>);

impl<F> Clone for DownloadProgressAdapter<'_, F> {
    fn clone(&self) -> Self {
        *self
    }
}

impl<F> Copy for DownloadProgressAdapter<'_, F> {}

impl<F: FnMut(u64, u64)> Progress for DownloadProgressAdapter<'_, F> {
    fn init(&mut self, _size: usize, _filename: &str) {}

    fn update(&mut self, size: usize) {
        let mut state = self.0.borrow_mut();
        state.downloaded = state.downloaded.saturating_add(size as u64);
        let crossed_step = state.downloaded.saturating_sub(state.reported) >= PROGRESS_STEP_BYTES;
        let hit_total =
            state.total > 0 && state.downloaded >= state.total && state.reported < state.total;
        if crossed_step || hit_total {
            state.emit();
        }
    }

    fn finish(&mut self) {}
}

/// Local in-process `all-MiniLM-L6-v2` embedder backed by `fastembed`.
pub struct LocalEmbedder {
    model: TextEmbedding,
    cache_dir: PathBuf,
}

impl LocalEmbedder {
    /// Fetch any [`MODEL_FILES`] missing from `cache_dir` via `hf-hub`,
    /// reporting cumulative `(downloaded_bytes, total_bytes)` progress to
    /// `on_progress`.
    ///
    /// Honors the `HF_ENDPOINT` environment variable (defaulting to
    /// `https://huggingface.co`). Returns immediately without network I/O when
    /// all model files are already cached in `cache_dir`.
    pub fn download_missing_with_progress<F>(
        cache_dir: &Path,
        on_progress: F,
    ) -> Result<(), EmbedError>
    where
        F: FnMut(u64, u64),
    {
        let cached = Cache::new(cache_dir.to_path_buf()).model(MODEL_REPO.to_string());
        let missing: Vec<&str> = MODEL_FILES
            .iter()
            .copied()
            .filter(|file| cached.get(file).is_none())
            .collect();
        if missing.is_empty() {
            return Ok(());
        }

        std::fs::create_dir_all(cache_dir).map_err(|err| {
            EmbedError::Io(format!(
                "failed to create model cache directory {}: {err}",
                cache_dir.display()
            ))
        })?;

        let endpoint = std::env::var("HF_ENDPOINT")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| "https://huggingface.co".to_string());

        let api = ApiBuilder::new()
            .with_cache_dir(cache_dir.to_path_buf())
            .with_endpoint(endpoint)
            .build()
            .map_err(|err| EmbedError::Model(format!("hf-hub api: {err}")))?;
        let repo = api.model(MODEL_REPO.to_string());

        let mut total: u64 = 0;
        for file in &missing {
            total = total.saturating_add(
                api.metadata(&repo.url(file))
                    .map_err(|err| EmbedError::Model(format!("sizing {file}: {err}")))?
                    .size() as u64,
            );
        }

        let state = RefCell::new(DownloadProgressState {
            on_progress,
            downloaded: 0,
            total,
            reported: 0,
        });
        state.borrow_mut().emit();

        let adapter = DownloadProgressAdapter(&state);
        for file in missing {
            repo.download_with_progress(file, adapter)
                .map_err(|err| EmbedError::Model(format!("downloading {file}: {err}")))?;
        }

        let mut final_state = state.borrow_mut();
        if final_state.reported < final_state.downloaded {
            final_state.emit();
        }
        Ok(())
    }

    /// Load the embedding model using [`resolve_default_cache_dir`].
    pub fn load_default() -> Result<Self, EmbedError> {
        let cache_dir = resolve_default_cache_dir();
        Self::load_with_cache_dir(&cache_dir)
    }

    /// Load the embedding model from an explicit hf-hub `cache_dir`.
    ///
    /// If `cache_dir` does not already contain the complete model cache, the
    /// directory is created (when needed) and `fastembed` downloads the missing
    /// files on demand.
    pub fn load_with_cache_dir(cache_dir: &Path) -> Result<Self, EmbedError> {
        if !has_complete_model_cache(cache_dir) {
            std::fs::create_dir_all(cache_dir).map_err(|err| {
                EmbedError::Io(format!(
                    "failed to create model cache directory {}: {err}",
                    cache_dir.display()
                ))
            })?;
        }
        let model = TextEmbedding::try_new(
            InitOptions::new(EmbeddingModel::AllMiniLML6V2).with_cache_dir(cache_dir.to_path_buf()),
        )
        .map_err(|err| EmbedError::Model(err.to_string()))?;
        Ok(Self {
            model,
            cache_dir: cache_dir.to_path_buf(),
        })
    }

    /// Wrap an already-constructed `TextEmbedding` instance.
    pub fn from_text_embedding(model: TextEmbedding, cache_dir: PathBuf) -> Self {
        Self { model, cache_dir }
    }

    /// The resolved hf-hub cache directory this model was loaded from.
    pub fn cache_dir(&self) -> &Path {
        &self.cache_dir
    }

    /// The canonical model identifier recorded in `chunk_embeddings.model_id`.
    pub fn model_id(&self) -> &'static str {
        MODEL_ID
    }

    /// Embed a batch of texts into [`VECTOR_DIM`]-dimensional vectors.
    pub fn embed_texts(&mut self, texts: &[String]) -> Result<Vec<Vec<f32>>, EmbedError> {
        if texts.is_empty() {
            return Ok(Vec::new());
        }
        let vectors = self
            .model
            .embed(texts, None)
            .map_err(|err| EmbedError::Model(format!("embedding failed: {err}")))?;
        if vectors.len() != texts.len() {
            return Err(EmbedError::Model(format!(
                "embedding model returned {} vectors for {} inputs",
                vectors.len(),
                texts.len()
            )));
        }
        for (idx, vec) in vectors.iter().enumerate() {
            if vec.len() != VECTOR_DIM {
                return Err(EmbedError::InvalidDimension {
                    chunk_id: format!("input[{idx}]"),
                    actual: vec.len(),
                    expected: VECTOR_DIM,
                });
            }
            if vec.iter().any(|value| !value.is_finite()) {
                return Err(EmbedError::Model(format!(
                    "embedding model returned non-finite float for input[{idx}]"
                )));
            }
        }
        Ok(vectors)
    }

    /// Embed a single search query string.
    pub fn embed_query(&mut self, query: &str) -> Result<Vec<f32>, EmbedError> {
        let mut vectors = self.embed_texts(&[query.to_string()])?;
        vectors
            .pop()
            .ok_or_else(|| EmbedError::Model("embedding model returned no query vector".into()))
    }
}

impl TextEmbedder for LocalEmbedder {
    fn embed_batch(&mut self, texts: &[String]) -> Result<Vec<Vec<f32>>, EmbedError> {
        self.embed_texts(texts)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    struct StubEmbedder(Vec<Vec<f32>>);

    impl TextEmbedder for StubEmbedder {
        fn embed_batch(&mut self, _texts: &[String]) -> Result<Vec<Vec<f32>>, EmbedError> {
            Ok(self.0.clone())
        }
    }

    #[test]
    fn default_text_embedder_embed_query_validates_result() {
        let mut ok = StubEmbedder(vec![vec![0.5f32; VECTOR_DIM]]);
        let vec = ok.embed_query("hello").unwrap();
        assert_eq!(vec.len(), VECTOR_DIM);

        let mut empty = StubEmbedder(vec![]);
        assert!(matches!(
            empty.embed_query("hello"),
            Err(EmbedError::Model(_))
        ));

        let mut bad_dim = StubEmbedder(vec![vec![1.0, 2.0]]);
        assert!(matches!(
            bad_dim.embed_query("hello"),
            Err(EmbedError::InvalidDimension { actual: 2, .. })
        ));
    }

    #[test]
    fn download_missing_with_progress_is_noop_when_cache_is_complete() {
        let tmp = TempDir::new().unwrap();
        let rev = "testrev123";
        let repo_dir = tmp.path().join("models--Qdrant--all-MiniLM-L6-v2-onnx");
        let refs_dir = repo_dir.join("refs");
        let snapshot_dir = repo_dir.join("snapshots").join(rev);
        fs::create_dir_all(&refs_dir).unwrap();
        fs::create_dir_all(&snapshot_dir).unwrap();
        fs::write(refs_dir.join("main"), rev).unwrap();
        for file in MODEL_FILES {
            fs::write(snapshot_dir.join(file), b"stub").unwrap();
        }

        let mut calls = 0usize;
        LocalEmbedder::download_missing_with_progress(tmp.path(), |_, _| {
            calls += 1;
        })
        .unwrap();
        assert_eq!(calls, 0);
    }
}
