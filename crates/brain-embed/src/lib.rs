//! Shared local embedding runtime, `sqlite-vec` persistence, and semantic KNN
//! search for Local Brain.
//!
//! Both the Tauri desktop app (`local-brain-desktop`) and the standalone
//! `brain` CLI depend on this crate so model identity, cache discovery,
//! `chunk_embeddings` / `chunk_vectors` storage semantics, and `vec0` search
//! stay in one place with zero Tauri coupling.

mod backfill;
mod cache;
mod download;
#[cfg(not(any(
    target_os = "android",
    all(target_os = "macos", target_arch = "x86_64")
)))]
mod llama;
mod model;
mod search;
mod status;
mod store;
#[cfg(any(
    target_os = "android",
    all(target_os = "macos", target_arch = "x86_64")
))]
mod unsupported;

pub use backfill::{embed_pending_chunks, embed_pending_chunks_with_progress, EmbedRunSummary};
pub use cache::{
    default_primary_cache_dir, effective_cache_dir, has_complete_model_cache, model_downloaded,
    model_filename, model_path, remove_other_models, resolve_cache_dir,
    resolve_cache_dir_with_fallbacks, resolve_default_cache_dir,
};
pub use download::{download_model, download_model_blocking, model_url};
#[cfg(not(any(
    target_os = "android",
    all(target_os = "macos", target_arch = "x86_64")
)))]
pub use llama::Model;
pub use model::{LocalEmbedder, TextEmbedder};
pub use search::{
    cosine_distance_f32_le, semantic_search_chunks, semantic_search_chunks_with_threshold,
    SemanticChunkHit, MAX_COSINE_DISTANCE, RRF_K,
};
pub use status::{embedding_status, ensure_chunk_hashes, has_embeddings, EmbeddingStatusSummary};
pub use store::{
    apply_chunks, clear_embeddings, delete_chunks, delete_record_embeddings, prune_orphans,
    vector_json, EmbeddedChunk,
};
#[cfg(any(
    target_os = "android",
    all(target_os = "macos", target_arch = "x86_64")
))]
pub use unsupported::Model;

/// Identifier recorded per vector in `chunk_embeddings.model_id`; changing the
/// model bumps this and forces an embedding rebuild.
pub const MODEL_ID: &str = "embeddinggemma-300m-q8_0-d256";

/// Embedding vector width produced by [`MODEL_ID`] (Matryoshka-truncated and
/// re-normalized) and enforced by `vec0`.
pub const VECTOR_DIM: usize = 256;

/// Pinned Hugging Face repository for EmbeddingGemma 300M Q8_0 GGUF.
pub const MODEL_REPO: &str = "ggml-org/embeddinggemma-300M-GGUF";

/// Pinned Hugging Face revision commit hash for [`MODEL_FILE`].
pub const MODEL_REVISION: &str = "0f741b5a6585bd53aeb15cd1372c56f2a0f65e12";

/// Pinned GGUF filename inside [`MODEL_REPO`].
pub const MODEL_FILE: &str = "embeddinggemma-300M-Q8_0.gguf";

/// Exact byte length of [`MODEL_FILE`] at [`MODEL_REVISION`].
pub const MODEL_SIZE: u64 = 333_590_944;

/// Expected lowercase SHA-256 hex digest of [`MODEL_FILE`] at [`MODEL_REVISION`].
pub const MODEL_SHA256: &str = "b5ce9d77a3fc4b3b39ccb5643c36777911cc4eb46a66962eadfa3f5f60490d63";

/// Context window in tokens. Longer inputs are truncated while keeping the
/// closing EOS token.
pub const MAX_TOKENS: u32 = 2048;

/// Asymmetric EmbeddingGemma prompt prefix for search queries.
pub const QUERY_PROMPT: &str = "task: search result | query: ";

/// Asymmetric EmbeddingGemma prompt prefix for indexed document chunks.
pub const DOCUMENT_PROMPT: &str = "title: none | text: ";

/// Default batch size for incremental embedding backfills.
pub const DEFAULT_BATCH_SIZE: usize = 64;

/// Whether this platform and CPU can run the local embedding model.
pub fn supported() -> bool {
    cfg!(not(any(
        target_os = "android",
        all(target_os = "macos", target_arch = "x86_64")
    ))) && cpu_supported()
}

/// ggml's x86_64 kernels are built for AVX2, FMA and F16C (`.cargo/config.toml`).
/// Without them the first embed dies with SIGILL, which no error path can
/// catch, so check before loading.
#[cfg(target_arch = "x86_64")]
fn cpu_supported() -> bool {
    std::is_x86_feature_detected!("avx2")
        && std::is_x86_feature_detected!("fma")
        && std::is_x86_feature_detected!("f16c")
}

#[cfg(not(target_arch = "x86_64"))]
fn cpu_supported() -> bool {
    true
}

/// Keep the leading `dims` of `full` (Matryoshka truncation), scaled to a unit
/// vector.
#[cfg_attr(
    any(
        target_os = "android",
        all(target_os = "macos", target_arch = "x86_64")
    ),
    allow(dead_code)
)]
pub(crate) fn truncate_and_normalize(full: &[f32], dims: usize) -> Result<Vec<f32>, EmbedError> {
    let mut vector = full
        .get(..dims)
        .ok_or_else(|| {
            EmbedError::Model(format!(
                "the model returned {} dimensions, expected at least {dims}",
                full.len()
            ))
        })?
        .to_vec();
    if vector.iter().any(|value| !value.is_finite()) {
        return Err(EmbedError::Model(
            "the model returned a non-finite float value".to_string(),
        ));
    }
    let norm = vector
        .iter()
        .map(|&value| f64::from(value) * f64::from(value))
        .sum::<f64>()
        .sqrt();
    if norm > 0.0 {
        vector
            .iter_mut()
            .for_each(|value| *value = (f64::from(*value) / norm) as f32);
    }
    Ok(vector)
}

/// Format bytes as lowercase hex.
pub(crate) fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut hex = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        hex.push(HEX[(byte >> 4) as usize] as char);
        hex.push(HEX[(byte & 0x0f) as usize] as char);
    }
    hex
}

/// Errors surfaced by `brain-embed` operations.
#[derive(Debug)]
pub enum EmbedError {
    /// A vector's length did not match [`VECTOR_DIM`].
    InvalidDimension {
        chunk_id: String,
        actual: usize,
        expected: usize,
    },
    /// A source chunk disappeared or its `content_hash` changed while its
    /// embedding was being computed.
    Stale(String),
    /// Underlying SQLite failure.
    Sqlite(rusqlite::Error),
    /// Local embedding model load or inference failure.
    Model(String),
    /// Filesystem, download, or cache IO failure.
    Io(String),
    /// Platform or CPU does not support the local embedding runtime.
    Unsupported(String),
}

impl std::fmt::Display for EmbedError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            EmbedError::InvalidDimension {
                chunk_id,
                actual,
                expected,
            } => write!(
                f,
                "embedding for chunk {chunk_id} has {actual} dims, expected {expected}"
            ),
            EmbedError::Stale(message) => write!(f, "{message}"),
            EmbedError::Sqlite(err) => write!(f, "sqlite error: {err}"),
            EmbedError::Model(message) => write!(f, "{message}"),
            EmbedError::Io(message) => write!(f, "{message}"),
            EmbedError::Unsupported(message) => write!(f, "{message}"),
        }
    }
}

impl std::error::Error for EmbedError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            EmbedError::Sqlite(err) => Some(err),
            _ => None,
        }
    }
}

impl From<rusqlite::Error> for EmbedError {
    fn from(err: rusqlite::Error) -> Self {
        EmbedError::Sqlite(err)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const _: () = assert!(VECTOR_DIM == brain_schema::EMBEDDING_DIMS);

    #[test]
    fn keeps_the_leading_dimensions_as_a_unit_vector() {
        assert_eq!(
            truncate_and_normalize(&[3.0, 4.0, 9.0], 2).unwrap(),
            [0.6, 0.8]
        );
        assert!(truncate_and_normalize(&[1.0], 2).is_err());
        assert!(truncate_and_normalize(&[f32::NAN, 1.0], 2).is_err());
        assert!(truncate_and_normalize(&[f32::INFINITY, 1.0], 2).is_err());
        assert!(truncate_and_normalize(&[f32::NEG_INFINITY, 1.0], 2).is_err());
    }
}
