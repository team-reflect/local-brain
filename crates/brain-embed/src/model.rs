//! High-level asymmetric embedding interface over [`crate::Model`].

use std::path::{Path, PathBuf};

use crate::cache::{default_primary_cache_dir, effective_cache_dir, remove_other_models};
use crate::download::download_model_blocking;
use crate::{supported, EmbedError, Model, MODEL_ID, VECTOR_DIM};

/// Trait abstracting asymmetric document/query embedding so storage and
/// retrieval pipelines can be unit tested deterministically without loading
/// a real GGUF model.
pub trait TextEmbedder {
    /// Embed a single indexed document chunk into a [`VECTOR_DIM`]-dimensional
    /// unit vector.
    fn embed_document(&mut self, text: &str) -> Result<Vec<f32>, EmbedError>;

    /// Embed a single search query into a [`VECTOR_DIM`]-dimensional unit
    /// vector.
    fn embed_query(&mut self, text: &str) -> Result<Vec<f32>, EmbedError>;

    /// Embed a slice of document chunks in order.
    fn embed_documents(&mut self, texts: &[String]) -> Result<Vec<Vec<f32>>, EmbedError> {
        texts.iter().map(|text| self.embed_document(text)).collect()
    }
}

fn validate_output_vector(label: &str, vector: &[f32]) -> Result<(), EmbedError> {
    if vector.len() != VECTOR_DIM {
        return Err(EmbedError::InvalidDimension {
            chunk_id: label.to_string(),
            actual: vector.len(),
            expected: VECTOR_DIM,
        });
    }
    if vector.iter().any(|value| !value.is_finite()) {
        return Err(EmbedError::Model(format!(
            "embedding model returned non-finite float for {label}"
        )));
    }
    Ok(())
}

/// Local in-process EmbeddingGemma 300M Q8_0 embedder backed by `llama-cpp-2`.
pub struct LocalEmbedder {
    model: Model,
    model_path: PathBuf,
    cache_dir: PathBuf,
}

impl LocalEmbedder {
    /// Load the embedding model using [`effective_cache_dir`] over
    /// [`default_primary_cache_dir`], downloading on demand if absent.
    pub fn load_default() -> Result<Self, EmbedError> {
        Self::load_default_with_progress(|_| {})
    }

    /// Like [`Self::load_default`], reporting cumulative bytes on disk during
    /// an on-demand download.
    pub fn load_default_with_progress(progress: impl FnMut(u64)) -> Result<Self, EmbedError> {
        if !supported() {
            return Err(EmbedError::Unsupported(
                "local embeddings are not supported on this platform or CPU".into(),
            ));
        }
        let primary = default_primary_cache_dir();
        let hf_home_overridden = std::env::var("HF_HOME")
            .ok()
            .is_some_and(|value| !value.trim().is_empty());
        let cache_dir = effective_cache_dir(&primary);
        let path = download_model_blocking(&cache_dir, progress)?;
        let embedder = Self::load_from_file(&path)?;
        if !hf_home_overridden {
            remove_other_models(&primary, &path);
        }
        Ok(embedder)
    }

    /// Load the embedding model from an explicit models directory, downloading
    /// the pinned GGUF file if absent.
    pub fn load_with_cache_dir(cache_dir: &Path) -> Result<Self, EmbedError> {
        Self::load_with_cache_dir_and_progress(cache_dir, |_| {})
    }

    /// Like [`Self::load_with_cache_dir`], with a download progress callback.
    pub fn load_with_cache_dir_and_progress(
        cache_dir: &Path,
        progress: impl FnMut(u64),
    ) -> Result<Self, EmbedError> {
        if !supported() {
            return Err(EmbedError::Unsupported(
                "local embeddings are not supported on this platform or CPU".into(),
            ));
        }
        let path = download_model_blocking(cache_dir, progress)?;
        Self::load_from_file(&path)
    }

    /// Load an already-present GGUF file directly without triggering a download.
    pub fn load_from_file(path: &Path) -> Result<Self, EmbedError> {
        if !supported() {
            return Err(EmbedError::Unsupported(
                "local embeddings are not supported on this platform or CPU".into(),
            ));
        }
        let model = Model::load(path)?;
        let cache_dir = path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(default_primary_cache_dir);
        Ok(Self {
            model,
            model_path: path.to_path_buf(),
            cache_dir,
        })
    }

    /// The resolved models directory this model was loaded from.
    pub fn cache_dir(&self) -> &Path {
        &self.cache_dir
    }

    /// The exact GGUF file path this model was loaded from.
    pub fn model_path(&self) -> &Path {
        &self.model_path
    }

    /// The canonical model identifier recorded in `chunk_embeddings.model_id`.
    pub fn model_id(&self) -> &'static str {
        MODEL_ID
    }

    /// Embed a single indexed document chunk into a [`VECTOR_DIM`]-dimensional
    /// unit vector using the document prompt.
    pub fn embed_document(&mut self, text: &str) -> Result<Vec<f32>, EmbedError> {
        let vector = self.model.embed_document(text)?;
        validate_output_vector("document", &vector)?;
        Ok(vector)
    }

    /// Embed a single search query into a [`VECTOR_DIM`]-dimensional unit
    /// vector using the query prompt.
    pub fn embed_query(&mut self, query: &str) -> Result<Vec<f32>, EmbedError> {
        let vector = self.model.embed_query(query)?;
        validate_output_vector("query", &vector)?;
        Ok(vector)
    }
}

impl TextEmbedder for LocalEmbedder {
    fn embed_document(&mut self, text: &str) -> Result<Vec<f32>, EmbedError> {
        LocalEmbedder::embed_document(self, text)
    }

    fn embed_query(&mut self, text: &str) -> Result<Vec<f32>, EmbedError> {
        LocalEmbedder::embed_query(self, text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct StubEmbedder;

    impl TextEmbedder for StubEmbedder {
        fn embed_document(&mut self, text: &str) -> Result<Vec<f32>, EmbedError> {
            let mut vec = vec![0.0f32; VECTOR_DIM];
            vec[0] = text.len() as f32;
            Ok(vec)
        }

        fn embed_query(&mut self, text: &str) -> Result<Vec<f32>, EmbedError> {
            let mut vec = vec![0.0f32; VECTOR_DIM];
            vec[1] = text.len() as f32;
            Ok(vec)
        }
    }

    #[test]
    fn default_embed_documents_maps_in_order() {
        let mut embedder = StubEmbedder;
        let vectors = embedder
            .embed_documents(&["a".to_string(), "bcd".to_string()])
            .unwrap();
        assert_eq!(vectors.len(), 2);
        assert_eq!(vectors[0][0], 1.0);
        assert_eq!(vectors[1][0], 3.0);
    }

    #[test]
    fn validate_output_vector_rejects_wrong_dim_and_non_finite_values() {
        assert!(validate_output_vector("document", &vec![0.5f32; VECTOR_DIM]).is_ok());

        let bad_dim = validate_output_vector("query", &[1.0, 2.0]);
        assert!(matches!(
            bad_dim,
            Err(EmbedError::InvalidDimension { actual: 2, .. })
        ));

        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let mut vec = vec![0.0f32; VECTOR_DIM];
            vec[0] = bad;
            assert!(matches!(
                validate_output_vector("document", &vec),
                Err(EmbedError::Model(_))
            ));
        }
    }
}
