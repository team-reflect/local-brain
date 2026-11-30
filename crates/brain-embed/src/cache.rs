//! Model cache directory resolution for `fastembed` / `hf-hub`.
//!
//! Resolution order:
//! 1. `HF_HOME` environment variable when set and non-empty.
//! 2. Primary Local Brain models directory if it already has a complete cached
//!    copy of [`MODEL_REPO`].
//! 3. Known local fallback caches (such as an existing Reflect Desktop cache at
//!    `~/Library/Application Support/app.reflect.desktop/models`) when they
//!    already contain all [`MODEL_FILES`], reused directly without re-downloading
//!    ~90MB.
//! 4. Otherwise, the primary Local Brain models directory so a fresh download
//!    lands under Local Brain's own directory.

use std::path::{Path, PathBuf};

use hf_hub::Cache;

use crate::{MODEL_FILES, MODEL_REPO};

/// Returns `true` when `cache_dir` already holds a complete hf-hub snapshot of
/// every file in [`MODEL_FILES`] for [`MODEL_REPO`].
pub fn has_complete_model_cache(cache_dir: &Path) -> bool {
    let cached = Cache::new(cache_dir.to_path_buf()).model(MODEL_REPO.to_string());
    MODEL_FILES.iter().all(|file| cached.get(file).is_some())
}

/// Pure cache-dir resolver without fallback probing: `HF_HOME` wins when set
/// and non-empty, otherwise `default` is returned.
pub fn resolve_cache_dir(hf_home: Option<String>, default: &Path) -> PathBuf {
    resolve_cache_dir_with_fallbacks(hf_home.as_deref(), default, &[])
}

/// Pure cache-dir resolver with fallback cache probing.
///
/// `hf_home` always takes precedence when non-empty. Otherwise `primary` is
/// returned if it already contains the complete model cache; else the first
/// fallback containing the complete model cache is returned; else `primary` is
/// returned as the destination for a fresh download.
pub fn resolve_cache_dir_with_fallbacks(
    hf_home: Option<&str>,
    primary: &Path,
    fallbacks: &[PathBuf],
) -> PathBuf {
    if let Some(override_dir) = hf_home.map(str::trim).filter(|value| !value.is_empty()) {
        return PathBuf::from(override_dir);
    }
    if has_complete_model_cache(primary) {
        return primary.to_path_buf();
    }
    for fallback in fallbacks {
        if fallback != primary && has_complete_model_cache(fallback) {
            return fallback.clone();
        }
    }
    primary.to_path_buf()
}

/// Primary Local Brain model cache directory on this OS:
/// - macOS: `~/Library/Application Support/local-brain/models`
/// - other OSes: `<OS cache dir>/local-brain/models` (falling back to data dir
///   or temp dir if unset)
pub fn default_primary_cache_dir() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        if let Some(data_dir) = dirs::data_dir() {
            return data_dir.join("local-brain").join("models");
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        if let Some(cache_dir) = dirs::cache_dir().or_else(dirs::data_dir) {
            return cache_dir.join("local-brain").join("models");
        }
    }
    std::env::temp_dir().join("local-brain").join("models")
}

/// Known pre-populated model cache directories that can be reused read-only if
/// the primary directory does not yet contain the model.
fn known_fallback_cache_dirs() -> Vec<PathBuf> {
    let mut fallbacks = Vec::new();
    if let Some(data_dir) = dirs::data_dir() {
        fallbacks.push(data_dir.join("local-brain").join("models"));
        fallbacks.push(data_dir.join("app.reflect.desktop").join("models"));
    }
    fallbacks
}

/// Effective model cache directory for this process given a `primary` app
/// directory: honors `HF_HOME`, checks `primary`, checks known pre-populated
/// fallbacks (e.g. Reflect Desktop's model cache), and falls back to `primary`.
pub fn effective_cache_dir(primary: &Path) -> PathBuf {
    let hf_home = std::env::var("HF_HOME").ok();
    let fallbacks = known_fallback_cache_dirs();
    resolve_cache_dir_with_fallbacks(hf_home.as_deref(), primary, &fallbacks)
}

/// Effective default model cache directory for standalone CLI / library use.
pub fn resolve_default_cache_dir() -> PathBuf {
    effective_cache_dir(&default_primary_cache_dir())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    fn populate_fake_hf_cache(root: &Path) {
        let rev = "testrev123";
        let repo_dir = root.join("models--Qdrant--all-MiniLM-L6-v2-onnx");
        let refs_dir = repo_dir.join("refs");
        let snapshot_dir = repo_dir.join("snapshots").join(rev);
        fs::create_dir_all(&refs_dir).unwrap();
        fs::create_dir_all(&snapshot_dir).unwrap();
        fs::write(refs_dir.join("main"), rev).unwrap();
        for file in MODEL_FILES {
            fs::write(snapshot_dir.join(file), b"stub").unwrap();
        }
    }

    #[test]
    fn hf_home_overrides_primary_and_fallbacks() {
        let tmp = TempDir::new().unwrap();
        let primary = tmp.path().join("primary");
        let fallback = tmp.path().join("reflect");
        populate_fake_hf_cache(&fallback);

        let resolved = resolve_cache_dir_with_fallbacks(
            Some("/custom/hf"),
            &primary,
            std::slice::from_ref(&fallback),
        );
        assert_eq!(resolved, PathBuf::from("/custom/hf"));
    }

    #[test]
    fn reuses_fallback_when_primary_missing_model() {
        let tmp = TempDir::new().unwrap();
        let primary = tmp.path().join("local-brain/models");
        let reflect = tmp.path().join("app.reflect.desktop/models");
        populate_fake_hf_cache(&reflect);

        assert!(!has_complete_model_cache(&primary));
        assert!(has_complete_model_cache(&reflect));

        let resolved =
            resolve_cache_dir_with_fallbacks(None, &primary, std::slice::from_ref(&reflect));
        assert_eq!(resolved, reflect);
    }

    #[test]
    fn prefers_primary_when_both_primary_and_fallback_have_model() {
        let tmp = TempDir::new().unwrap();
        let primary = tmp.path().join("local-brain/models");
        let reflect = tmp.path().join("app.reflect.desktop/models");
        populate_fake_hf_cache(&primary);
        populate_fake_hf_cache(&reflect);

        let resolved =
            resolve_cache_dir_with_fallbacks(None, &primary, std::slice::from_ref(&reflect));
        assert_eq!(resolved, primary);
    }

    #[test]
    fn defaults_to_primary_when_no_cache_is_populated() {
        let tmp = TempDir::new().unwrap();
        let primary = tmp.path().join("local-brain/models");
        let reflect = tmp.path().join("app.reflect.desktop/models");

        let resolved =
            resolve_cache_dir_with_fallbacks(Some("   "), &primary, std::slice::from_ref(&reflect));
        assert_eq!(resolved, primary);
    }

    #[test]
    fn ignores_incomplete_fallback_cache() {
        let tmp = TempDir::new().unwrap();
        let primary = tmp.path().join("local-brain/models");
        let partial = tmp.path().join("partial");
        let snapshot_dir = partial
            .join("models--Qdrant--all-MiniLM-L6-v2-onnx")
            .join("snapshots")
            .join("abc");
        fs::create_dir_all(&snapshot_dir).unwrap();
        fs::create_dir_all(
            partial
                .join("models--Qdrant--all-MiniLM-L6-v2-onnx")
                .join("refs"),
        )
        .unwrap();
        fs::write(
            partial
                .join("models--Qdrant--all-MiniLM-L6-v2-onnx")
                .join("refs/main"),
            "abc",
        )
        .unwrap();
        // Missing tokenizer/config files -> incomplete.
        fs::write(snapshot_dir.join("model.onnx"), b"stub").unwrap();

        assert!(!has_complete_model_cache(&partial));
        let resolved =
            resolve_cache_dir_with_fallbacks(None, &primary, std::slice::from_ref(&partial));
        assert_eq!(resolved, primary);
    }
}
