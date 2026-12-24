//! Pure data types, path normalization, and color validation for the brain
//! registry.

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

use crate::error::{AppError, AppResult};

/// The identity colors a brain can take, mirrored by the `brainColorSchema`
/// zod enum in `@local-brain/core`. `indigo` is the default (the app accent).
pub(super) const BRAIN_COLORS: [&str; 9] = [
    "indigo", "blue", "teal", "green", "amber", "orange", "red", "pink", "purple",
];

pub(super) const DEFAULT_COLOR: &str = "indigo";

/// One brain as the frontend sees it (camelCase to match the zod schema).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BrainInfo {
    /// Absolute, canonical path of the brain root folder.
    pub root_path: String,
    /// Absolute, canonical path of the brain's SQLite file.
    pub database_path: String,
    /// Absolute, canonical path of the brain's assets folder.
    pub assets_path: String,
    /// User-facing display name.
    pub name: String,
    /// Identity color id (one of [`BRAIN_COLORS`]).
    pub color: String,
    pub created_ms: u64,
    pub last_opened_ms: u64,
    /// Whether this is the currently open brain.
    pub is_active: bool,
    /// Applied schema version — only resolved for the active brain (else null).
    pub schema_version: Option<i64>,
}

/// One catalogued brain (a row of the registry `brains` table).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct BrainRecord {
    pub(super) root_path: String,
    pub(super) name: String,
    pub(super) color: String,
    pub(super) created_ms: u64,
    pub(super) last_opened_ms: u64,
}

/// Typed single-field metadata edit applied to a catalogued brain row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum BrainMetadataEdit<'a> {
    Name(&'a str),
    Color(&'a str),
}

/// Milliseconds since the Unix epoch (0 if the clock is before the epoch).
pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

/// A friendly default name from a brain root path: the root folder name.
pub(super) fn derive_name(root: &Path) -> String {
    root.file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or("Brain")
        .to_string()
}

/// Canonicalize when the root exists, else fall back to the input string so
/// metadata-only operations (rename, color, forget) still match a record.
pub(super) fn normalize_root(path: &str) -> String {
    Path::new(path)
        .canonicalize()
        .map(|canonical| canonical.display().to_string())
        .unwrap_or_else(|_| path.to_string())
}

pub(super) fn paths_for_root(root: &str) -> brain_schema::BrainPaths {
    brain_schema::BrainPaths::for_root(PathBuf::from(root))
}

pub(super) fn info_from_record(
    record: BrainRecord,
    live_root: &str,
    active_schema_version: Option<i64>,
) -> BrainInfo {
    let is_active = !live_root.is_empty() && record.root_path == live_root;
    let paths = paths_for_root(&record.root_path);
    BrainInfo {
        root_path: record.root_path,
        database_path: paths.database_path.display().to_string(),
        assets_path: paths.assets_path.display().to_string(),
        name: record.name,
        color: record.color,
        created_ms: record.created_ms,
        last_opened_ms: record.last_opened_ms,
        is_active,
        schema_version: if is_active {
            active_schema_version
        } else {
            None
        },
    }
}

/// Default [`BrainInfo`] for an open brain that has no registry row.
pub(super) fn uncatalogued_active_info(
    paths: &brain_schema::BrainPaths,
    schema_version: Option<i64>,
) -> BrainInfo {
    BrainInfo {
        root_path: paths.root_path.display().to_string(),
        database_path: paths.database_path.display().to_string(),
        assets_path: paths.assets_path.display().to_string(),
        name: derive_name(&paths.root_path),
        color: DEFAULT_COLOR.to_string(),
        created_ms: 0,
        last_opened_ms: 0,
        is_active: true,
        schema_version,
    }
}

pub(super) fn require_color(color: &str) -> AppResult<()> {
    if BRAIN_COLORS.contains(&color) {
        Ok(())
    } else {
        Err(AppError::parse(format!("unknown brain color: {color}")))
    }
}
