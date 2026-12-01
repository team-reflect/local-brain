//! Canonical Local Brain directory layout, root bootstrapping, and environment
//! path resolution.

use std::ffi::OsStr;
use std::io::Write;
use std::path::{Path, PathBuf};

use crate::error::SchemaError;

pub const BRAIN_DB_FILENAME: &str = "brain.sqlite";
pub const ASSETS_DIRNAME: &str = "assets";
pub const SUPPORT_DIRNAME: &str = ".local-brain";

const META_JSON_CONTENT: &str = "{\n  \"app\": \"local-brain\",\n  \"storageVersion\": 1\n}\n";

/// The canonical filesystem layout for one Local Brain root directory.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BrainPaths {
    pub root_path: PathBuf,
    pub database_path: PathBuf,
    pub assets_path: PathBuf,
    pub support_path: PathBuf,
}

impl BrainPaths {
    pub fn for_root(root: impl Into<PathBuf>) -> Self {
        let root_path = root.into();
        Self {
            database_path: root_path.join(BRAIN_DB_FILENAME),
            assets_path: root_path.join(ASSETS_DIRNAME),
            support_path: root_path.join(SUPPORT_DIRNAME),
            root_path,
        }
    }
}

/// Create the directory layout for a folder-based brain and return canonical
/// paths. The database itself is opened/migrated separately so callers can
/// coordinate connection swaps.
pub fn bootstrap_brain_root(root: &Path) -> Result<BrainPaths, SchemaError> {
    if root.exists() && !root.is_dir() {
        return Err(SchemaError::Open(format!(
            "{} is a file; choose a folder for a Local Brain",
            root.display()
        )));
    }
    std::fs::create_dir_all(root).map_err(|err| SchemaError::Open(err.to_string()))?;
    let canonical_root = root
        .canonicalize()
        .map_err(|err| SchemaError::Open(err.to_string()))?;
    let paths = BrainPaths::for_root(canonical_root);
    std::fs::create_dir_all(&paths.assets_path)
        .map_err(|err| SchemaError::Open(err.to_string()))?;
    std::fs::create_dir_all(paths.support_path.join("inbox"))
        .map_err(|err| SchemaError::Open(err.to_string()))?;
    std::fs::create_dir_all(paths.support_path.join("rejected"))
        .map_err(|err| SchemaError::Open(err.to_string()))?;

    let meta_path = paths.support_path.join("meta.json");
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&meta_path)
    {
        Ok(mut file) => {
            file.write_all(META_JSON_CONTENT.as_bytes())
                .map_err(|err| SchemaError::Open(err.to_string()))?;
        }
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(err) => return Err(SchemaError::Open(err.to_string())),
    }
    Ok(paths)
}

/// Local Brain's per-user application data directory
/// (`<platform data dir>/local-brain`). The default brain database and the
/// desktop brain registry both live here. Returns `None` only when no platform
/// data directory resolves.
pub fn app_data_dir() -> Option<PathBuf> {
    Some(dirs::data_dir()?.join("local-brain"))
}

/// Pure helper resolving the folder-based brain root from an explicit
/// `BRAIN_ROOT` environment value.
pub fn resolve_brain_root_from_env(brain_root: Option<&OsStr>) -> Option<PathBuf> {
    brain_root
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// Explicit folder-based brain root from the environment (`$BRAIN_ROOT`).
pub fn resolve_brain_root() -> Option<PathBuf> {
    resolve_brain_root_from_env(std::env::var_os("BRAIN_ROOT").as_deref())
}

/// Pure helper resolving the explicit database path from `BRAIN_ROOT` and
/// `BRAIN_DB` environment values: `$BRAIN_ROOT/brain.sqlite`, then `$BRAIN_DB`.
pub fn resolve_db_path_from_env(
    brain_root: Option<&OsStr>,
    brain_db: Option<&OsStr>,
) -> Option<PathBuf> {
    if let Some(root) = resolve_brain_root_from_env(brain_root) {
        return Some(BrainPaths::for_root(root).database_path);
    }
    brain_db
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// The explicit database path used by diagnostics and compatibility overrides:
/// `$BRAIN_ROOT/brain.sqlite`, then `$BRAIN_DB`. There is deliberately no
/// app-data fallback: a Local Brain is a folder, not a loose SQLite file.
pub fn resolve_db_path() -> Option<PathBuf> {
    resolve_db_path_from_env(
        std::env::var_os("BRAIN_ROOT").as_deref(),
        std::env::var_os("BRAIN_DB").as_deref(),
    )
}
