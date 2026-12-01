//! Shared local embedding runtime, `sqlite-vec` persistence, and semantic KNN
//! search for Local Brain.
//!
//! Both the Tauri desktop app (`local-brain-desktop`) and the standalone
//! `brain` CLI depend on this crate so model identity, cache discovery,
//! `chunk_embeddings` / `chunk_vectors` storage semantics, and `vec0` search
//! stay in one place with zero Tauri coupling.

mod backfill;
mod cache;
mod model;
mod search;
mod status;
mod store;

pub use backfill::{embed_pending_chunks, embed_pending_chunks_with_progress, EmbedRunSummary};
pub use cache::{
    default_primary_cache_dir, effective_cache_dir, has_complete_model_cache, resolve_cache_dir,
    resolve_cache_dir_with_fallbacks, resolve_default_cache_dir,
};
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

/// Identifier recorded per vector in `chunk_embeddings.model_id`; changing the
/// model bumps this and forces an embedding rebuild.
pub const MODEL_ID: &str = "all-MiniLM-L6-v2";

/// Embedding vector width produced by [`MODEL_ID`] and enforced by `vec0`.
pub const VECTOR_DIM: usize = 384;

/// Hugging Face repository fastembed resolves for `AllMiniLML6V2`.
pub const MODEL_REPO: &str = "Qdrant/all-MiniLM-L6-v2-onnx";

/// Model files expected in the hf-hub cache for [`MODEL_REPO`].
pub const MODEL_FILES: [&str; 5] = [
    "model.onnx",
    "tokenizer.json",
    "config.json",
    "special_tokens_map.json",
    "tokenizer_config.json",
];

/// Default batch size for incremental embedding backfills.
pub const DEFAULT_BATCH_SIZE: usize = 64;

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
    /// ONNX / fastembed model load or inference failure.
    Model(String),
    /// Filesystem / cache IO failure.
    Io(String),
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
