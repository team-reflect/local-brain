//! In-process ONNX embedding model loader (`fastembed::TextEmbedding`).

use std::path::{Path, PathBuf};

use fastembed::{EmbeddingModel, InitOptions, TextEmbedding};

use crate::cache::{has_complete_model_cache, resolve_default_cache_dir};
use crate::{EmbedError, MODEL_ID, VECTOR_DIM};

/// Trait abstracting batch text embedding so storage/pipeline logic can be unit
/// tested deterministically without loading an ONNX model.
pub trait TextEmbedder {
    /// Embed a slice of texts into [`VECTOR_DIM`]-dimensional vectors in the
    /// same order as the input.
    fn embed_batch(&mut self, texts: &[String]) -> Result<Vec<Vec<f32>>, EmbedError>;
}

/// Local in-process `all-MiniLM-L6-v2` embedder backed by `fastembed`.
pub struct LocalEmbedder {
    model: TextEmbedding,
    cache_dir: PathBuf,
}

impl LocalEmbedder {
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
