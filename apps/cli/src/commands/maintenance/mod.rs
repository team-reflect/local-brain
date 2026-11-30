//! Database health and maintenance commands:
//! - `brain maintenance health`
//! - `brain maintenance dedupe-notes`
//! - `brain maintenance stale-tasks`
//! - `brain maintenance clean-quotes`
//! - `brain maintenance index-tasks`
//! - `brain maintenance refresh-recency`
//! - `brain maintenance vacuum`

mod cleanup;
mod health;
mod tasks;

use std::path::{Path, PathBuf};

use rusqlite::Connection;

use crate::error::CliError;

pub use cleanup::{clean_quotes, dedupe_notes, refresh_recency, vacuum, DedupeNotesArgs};
pub use health::{health, health_summary_for_today, health_value};
pub use tasks::{index_tasks, stale_tasks, StaleTasksArgs};

/// Build a SQLite sidecar path (e.g. `brain.sqlite-wal` or `brain.sqlite-shm`)
/// without requiring valid UTF-8 in the base path.
pub(super) fn sidecar_path(path: &Path, suffix: &str) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

/// Measure durable on-disk bytes for a SQLite database (main file plus `-wal`
/// sidecar when present; excludes the transient `-shm` shared-memory index),
/// falling back to page metrics for in-memory connections.
pub(super) fn db_file_bytes(conn: &Connection, db_path: Option<&Path>) -> Result<u64, CliError> {
    if let Some(path) = db_path {
        if let Ok(meta) = std::fs::metadata(path) {
            let wal_bytes = std::fs::metadata(sidecar_path(path, "-wal"))
                .map(|m| m.len())
                .unwrap_or(0);
            return Ok(meta.len() + wal_bytes);
        }
    }
    let page_count: i64 = conn.query_row("PRAGMA page_count", [], |row| row.get(0))?;
    let page_size: i64 = conn.query_row("PRAGMA page_size", [], |row| row.get(0))?;
    Ok((page_count.max(0) as u64).saturating_mul(page_size.max(0) as u64))
}

pub(super) fn round1(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}
