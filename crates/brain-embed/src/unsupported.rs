//! Stand-in for platforms without llama.cpp (Intel macOS, Android).
//! [`crate::supported`] is false there, so callers never load a model.

use std::path::Path;

use crate::EmbedError;

/// A model that never loads.
pub struct Model {}

impl Model {
    pub fn load(_path: &Path) -> Result<Self, EmbedError> {
        Err(unsupported())
    }

    pub fn embed_query(&mut self, _text: &str) -> Result<Vec<f32>, EmbedError> {
        Err(unsupported())
    }

    pub fn embed_document(&mut self, _text: &str) -> Result<Vec<f32>, EmbedError> {
        Err(unsupported())
    }
}

fn unsupported() -> EmbedError {
    EmbedError::Unsupported("the embedding runtime is not supported on this platform".into())
}
