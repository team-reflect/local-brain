//! Model cache directory resolution and cleanup for the pinned GGUF file.
//!
//! Resolution order:
//! 1. `HF_HOME` environment variable when set and non-empty.
//! 2. Primary Local Brain models directory if it already has the complete
//!    pinned GGUF file (exact [`MODEL_SIZE`]).
//! 3. Known local fallback caches (such as an existing Reflect Desktop cache at
//!    `~/Library/Application Support/app.reflect.desktop/models`) when they
//!    already contain the complete pinned GGUF file, reused read-only without
//!    re-downloading ~334 MB.
//! 4. Otherwise, the primary Local Brain models directory so a fresh download
//!    lands under Local Brain's own directory.

use std::path::{Path, PathBuf};

use crate::{MODEL_FILE, MODEL_REVISION, MODEL_SIZE};

/// Canonical model filename inside a models directory: `{&revision[..12]}-{file}`.
///
/// Matches Reflect Open's filename format so Local Brain can reuse Reflect
/// Desktop's cached GGUF read-only when present.
pub(crate) fn model_filename() -> String {
    format!("{}-{}", &MODEL_REVISION[..12], MODEL_FILE)
}

/// Full path of the pinned model file inside `models_dir`.
pub(crate) fn model_path(models_dir: &Path) -> PathBuf {
    models_dir.join(model_filename())
}

/// Returns `true` when `models_dir` already holds the complete pinned GGUF file
/// with exact [`MODEL_SIZE`] bytes.
pub fn has_complete_model_cache(models_dir: &Path) -> bool {
    std::fs::metadata(model_path(models_dir))
        .is_ok_and(|meta| meta.is_file() && meta.len() == MODEL_SIZE)
}

/// Async version of [`has_complete_model_cache`].
pub(crate) async fn model_downloaded(models_dir: &Path) -> bool {
    tokio::fs::metadata(model_path(models_dir))
        .await
        .is_ok_and(|meta| meta.is_file() && meta.len() == MODEL_SIZE)
}

/// Pure cache-dir resolver without fallback probing: `HF_HOME` wins when set
/// and non-empty, otherwise `default` is returned.
pub fn resolve_cache_dir(hf_home: Option<String>, default: &Path) -> PathBuf {
    resolve_cache_dir_with_fallbacks(hf_home.as_deref(), default, &[])
}

/// Pure cache-dir resolver with fallback cache probing.
///
/// `hf_home` always takes precedence when non-empty. Otherwise `primary` is
/// returned if it already contains the complete pinned GGUF file; else the
/// first fallback containing the complete file is returned; else `primary` is
/// returned as the destination for a fresh download.
pub(crate) fn resolve_cache_dir_with_fallbacks(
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
pub(crate) fn default_primary_cache_dir() -> PathBuf {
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

/// Delete everything in `primary_models_dir` except `keep_path`: old MiniLM
/// caches and files of older model revisions.
///
/// Only runs when `keep_path.parent() == Some(primary_models_dir)` so shared
/// fallback directories (such as Reflect Desktop's models dir) and `HF_HOME`
/// directories are never modified. Failures only cost disk space.
pub fn remove_other_models(primary_models_dir: &Path, keep_path: &Path) {
    if keep_path.parent() != Some(primary_models_dir) {
        return;
    }
    let Ok(entries) = std::fs::read_dir(primary_models_dir) else {
        return;
    };
    for path in entries.flatten().map(|entry| entry.path()) {
        if path == keep_path {
            continue;
        }
        let removed = if path.is_dir() {
            std::fs::remove_dir_all(&path)
        } else {
            std::fs::remove_file(&path)
        };
        match removed {
            Ok(()) => tracing::info!(path = %path.display(), "removed an old model file"),
            Err(err) => tracing::warn!(?err, path = %path.display(), "old model file"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{self, File};
    use tempfile::TempDir;

    fn populate_complete_gguf(root: &Path) -> PathBuf {
        fs::create_dir_all(root).unwrap();
        let path = model_path(root);
        let file = File::create(&path).unwrap();
        file.set_len(MODEL_SIZE).unwrap();
        path
    }

    #[test]
    fn filename_matches_reflect_open_convention() {
        assert_eq!(
            model_filename(),
            "0f741b5a6585-embeddinggemma-300M-Q8_0.gguf"
        );
    }

    #[test]
    fn hf_home_overrides_primary_and_fallbacks() {
        let tmp = TempDir::new().unwrap();
        let primary = tmp.path().join("primary");
        let fallback = tmp.path().join("reflect");
        populate_complete_gguf(&fallback);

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
        populate_complete_gguf(&reflect);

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
        populate_complete_gguf(&primary);
        populate_complete_gguf(&reflect);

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
    fn ignores_incomplete_or_wrong_size_fallback_cache() {
        let tmp = TempDir::new().unwrap();
        let primary = tmp.path().join("local-brain/models");
        let partial = tmp.path().join("partial");
        fs::create_dir_all(&partial).unwrap();
        fs::write(model_path(&partial), b"truncated").unwrap();

        assert!(!has_complete_model_cache(&partial));
        let resolved =
            resolve_cache_dir_with_fallbacks(None, &primary, std::slice::from_ref(&partial));
        assert_eq!(resolved, primary);
    }

    #[test]
    fn remove_other_models_cleans_primary_only_and_never_touches_fallbacks() {
        let tmp = TempDir::new().unwrap();
        let primary = tmp.path().join("local-brain/models");
        let reflect = tmp.path().join("app.reflect.desktop/models");

        let primary_keep = populate_complete_gguf(&primary);
        let old_dir = primary.join("models--Qdrant--all-MiniLM-L6-v2-onnx");
        fs::create_dir_all(&old_dir).unwrap();
        fs::write(old_dir.join("model.onnx"), b"old").unwrap();
        let old_file = primary.join("older-model.gguf");
        fs::write(&old_file, b"old").unwrap();

        let reflect_keep = populate_complete_gguf(&reflect);
        let reflect_other = reflect.join("reflect-other-model.gguf");
        fs::write(&reflect_other, b"keep-me").unwrap();

        // When keep_path lives in Reflect's fallback dir, neither primary nor
        // Reflect's directory is modified.
        remove_other_models(&primary, &reflect_keep);
        assert!(old_dir.exists());
        assert!(old_file.exists());
        assert!(reflect_other.exists());

        // When keep_path lives in primary, old files/dirs in primary are
        // cleaned while keep_path (and Reflect's dir) remain untouched.
        remove_other_models(&primary, &primary_keep);
        assert!(primary_keep.exists());
        assert!(!old_dir.exists());
        assert!(!old_file.exists());
        assert!(reflect_other.exists());
    }
}
