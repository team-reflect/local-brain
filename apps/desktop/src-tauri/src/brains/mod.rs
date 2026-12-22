//! The brain registry: Local Brain's top-level workspace picker model.
//!
//! Each brain is one user-selected folder containing `brain.sqlite`, `assets/`,
//! and `.local-brain/`. The cross-brain catalogue lives in its own dedicated
//! SQLite database at `<app data dir>/registry.sqlite`.
//!
//! Submodules:
//! - [`types`]: serializable [`BrainInfo`], color validation, path normalization
//! - [`registry`]: SQLite schema, CRUD, one-time cleanup, and resilient recovery
//! - [`state`]: lock-ordered [`BrainState`] coordinating `registry.sqlite` and
//!   the live [`DbState`] connection

mod registry;
mod state;
#[cfg(test)]
mod tests;
mod types;

use tauri::State;

use crate::db::DbState;
use crate::error::{AppError, AppResult};
use state::{create_brain_impl, edit_metadata, forget_brain_impl, open_brain_impl};
use types::{require_color, BrainMetadataEdit};

pub use state::BrainState;
pub(crate) use state::{list_brain_infos, open_startup_brain};
pub use types::BrainInfo;

/// List every known brain, newest-opened first.
#[tauri::command]
pub async fn list_brains(
    db: State<'_, DbState>,
    brains: State<'_, BrainState>,
) -> AppResult<Vec<BrainInfo>> {
    let db = db.inner().clone();
    let brains = brains.inner().clone();
    tauri::async_runtime::spawn_blocking(move || list_brain_infos(&db, &brains))
        .await
        .map_err(|err| AppError::io(format!("list brains task panicked: {err}")))?
}

/// The currently open brain.
#[tauri::command]
pub async fn active_brain(
    db: State<'_, DbState>,
    brains: State<'_, BrainState>,
) -> AppResult<Option<BrainInfo>> {
    let db = db.inner().clone();
    let brains = brains.inner().clone();
    tauri::async_runtime::spawn_blocking(move || brains.active_info(&db))
        .await
        .map_err(|err| AppError::io(format!("active brain task panicked: {err}")))?
}

/// Open an existing folder as a brain and make it active; an empty folder starts
/// a new brain. Errors leave the current brain untouched.
#[tauri::command]
pub async fn open_brain(
    db: State<'_, DbState>,
    brains: State<'_, BrainState>,
    root_path: String,
) -> AppResult<BrainInfo> {
    let db = db.inner().clone();
    let brains = brains.inner().clone();
    tauri::async_runtime::spawn_blocking(move || open_brain_impl(&db, &brains, &root_path))
        .await
        .map_err(|err| AppError::io(format!("open brain task panicked: {err}")))?
}

/// Create or bootstrap a brain root directory, then open it.
#[tauri::command]
pub async fn create_brain(
    db: State<'_, DbState>,
    brains: State<'_, BrainState>,
    root_path: String,
    name: Option<String>,
) -> AppResult<BrainInfo> {
    let db = db.inner().clone();
    let brains = brains.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        create_brain_impl(&db, &brains, &root_path, name.as_deref())
    })
    .await
    .map_err(|err| AppError::io(format!("create brain task panicked: {err}")))?
}

/// Rename a brain in the catalogue.
#[tauri::command]
pub async fn rename_brain(
    db: State<'_, DbState>,
    brains: State<'_, BrainState>,
    root_path: String,
    name: String,
) -> AppResult<BrainInfo> {
    let trimmed = name.trim().to_string();
    if trimmed.is_empty() {
        return Err(AppError::parse("a brain name cannot be empty"));
    }
    let db = db.inner().clone();
    let brains = brains.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        edit_metadata(&db, &brains, &root_path, BrainMetadataEdit::Name(&trimmed))
    })
    .await
    .map_err(|err| AppError::io(format!("rename brain task panicked: {err}")))?
}

/// Set a brain's identity color.
#[tauri::command]
pub async fn set_brain_color(
    db: State<'_, DbState>,
    brains: State<'_, BrainState>,
    root_path: String,
    color: String,
) -> AppResult<BrainInfo> {
    require_color(&color)?;
    let db = db.inner().clone();
    let brains = brains.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        edit_metadata(&db, &brains, &root_path, BrainMetadataEdit::Color(&color))
    })
    .await
    .map_err(|err| AppError::io(format!("set brain color task panicked: {err}")))?
}

/// Drop a brain from the catalogue (does not delete the database file). If the
/// forgotten brain is active, close it and leave the app with no active brain.
#[tauri::command]
pub async fn forget_brain(
    db: State<'_, DbState>,
    brains: State<'_, BrainState>,
    root_path: String,
) -> AppResult<Vec<BrainInfo>> {
    let db = db.inner().clone();
    let brains = brains.inner().clone();
    tauri::async_runtime::spawn_blocking(move || forget_brain_impl(&db, &brains, &root_path))
        .await
        .map_err(|err| AppError::io(format!("forget brain task panicked: {err}")))?
}

/// Reveal a brain's root folder in the OS file manager (best effort).
#[tauri::command]
pub async fn reveal_brain(root_path: String) -> AppResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        tauri_plugin_opener::reveal_item_in_dir(&root_path)
            .map_err(|err| AppError::io(format!("could not reveal {root_path}: {err}")))
    })
    .await
    .map_err(|err| AppError::io(format!("reveal brain task panicked: {err}")))?
}
