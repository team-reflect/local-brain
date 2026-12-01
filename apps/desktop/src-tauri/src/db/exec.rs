//! Write path and identity-guard parsing for the IPC bridge.

use rusqlite::Connection;
use serde::Deserialize;
use serde_json::Value as JsonValue;

use super::query::bind;
use crate::error::{AppError, AppResult};

/// One statement in a [`super::db_batch`] request: compiled SQL plus its JSON
/// params.
#[derive(Debug, Deserialize)]
pub struct DbStatement {
    pub(super) sql: String,
    #[serde(default)]
    pub(super) params: Vec<JsonValue>,
}

/// Validate that `expected_database_path` and `expected_generation` are either
/// both omitted or both provided together.
pub(super) fn expected_identity(
    expected_database_path: Option<String>,
    expected_generation: Option<u64>,
) -> AppResult<Option<(String, u64)>> {
    match (expected_database_path, expected_generation) {
        (None, None) => Ok(None),
        (Some(path), Some(generation)) => Ok(Some((path, generation))),
        _ => Err(AppError::parse(
            "expectedDatabasePath and expectedGeneration must be provided together",
        )),
    }
}

/// Execute a single write statement and return the number of affected rows.
pub(super) fn run_execute(conn: &Connection, sql: &str, params: &[JsonValue]) -> AppResult<usize> {
    let bound = bind(params)?;
    Ok(conn.execute(sql, rusqlite::params_from_iter(bound))?)
}

/// Execute a sequence of write statements in one transaction. Any error rolls
/// the whole batch back. Returns the affected-row count per statement.
pub(super) fn run_batch(
    conn: &mut Connection,
    statements: &[DbStatement],
) -> AppResult<Vec<usize>> {
    let tx = conn.transaction()?;
    let mut affected = Vec::with_capacity(statements.len());
    for statement in statements {
        let bound = bind(&statement.params)?;
        affected.push(tx.execute(&statement.sql, rusqlite::params_from_iter(bound))?);
    }
    tx.commit()?;
    Ok(affected)
}
