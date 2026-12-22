//! The Tauri-owned SQLite bridge.
//!
//! Rust owns the single durable connection (WAL + busy timeout, configured by
//! `brain-schema`). The frontend's Kysely instance compiles SQL and sends it
//! here: reads via [`db_query`], single writes via [`db_execute`], and
//! multi-table writes via [`db_batch`], which wraps every statement in one
//! transaction so a partial failure rolls back. All commands return the shared
//! serializable [`AppError`](crate::error::AppError).

mod convert;
mod exec;
mod query;
mod state;

use serde_json::{Map, Value as JsonValue};
use tauri::State;

use crate::error::{AppError, AppResult};
use exec::{expected_identity, run_batch, run_execute};
use query::run_query;

pub use exec::DbStatement;
pub use state::{ActiveDatabaseIdentity, DbState};

/// Capture the exact active connection for an asynchronous guarded operation.
/// Waits for the database lock off the UI thread, since a contended write can
/// hold it for seconds.
#[tauri::command]
pub async fn active_database_identity(
    state: State<'_, DbState>,
) -> AppResult<ActiveDatabaseIdentity> {
    let db = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || db.active_database_identity())
        .await
        .map_err(|err| AppError::io(format!("database identity task panicked: {err}")))?
}

/// Run a read-only Kysely query. When the expected path and generation are
/// supplied as a pair, reject the query if that brain is no longer active.
#[tauri::command]
pub async fn db_query(
    state: State<'_, DbState>,
    sql: String,
    params: Vec<JsonValue>,
    expected_database_path: Option<String>,
    expected_generation: Option<u64>,
) -> AppResult<Vec<Map<String, JsonValue>>> {
    let expected = expected_identity(expected_database_path, expected_generation)?;
    let db = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.with_connection(expected.as_ref().map(|(p, g)| (p.as_str(), *g)), |conn| {
            run_query(conn, &sql, &params)
        })
    })
    .await
    .map_err(|err| AppError::io(format!("database query task panicked: {err}")))?
}

/// Run one write statement. An optional expected path + generation pair binds
/// the transaction to the captured brain and rejects stale work.
#[tauri::command]
pub async fn db_execute(
    state: State<'_, DbState>,
    sql: String,
    params: Vec<JsonValue>,
    expected_database_path: Option<String>,
    expected_generation: Option<u64>,
) -> AppResult<usize> {
    let expected = expected_identity(expected_database_path, expected_generation)?;
    let db = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.with_connection_mut(expected.as_ref().map(|(p, g)| (p.as_str(), *g)), |conn| {
            run_execute(conn, &sql, &params)
        })
    })
    .await
    .map_err(|err| AppError::io(format!("database execute task panicked: {err}")))?
}

/// Run a transaction-scoped write batch, optionally rejecting it unless the
/// expected path + generation still identifies the active brain.
#[tauri::command]
pub async fn db_batch(
    state: State<'_, DbState>,
    statements: Vec<DbStatement>,
    expected_database_path: Option<String>,
    expected_generation: Option<u64>,
) -> AppResult<Vec<usize>> {
    let expected = expected_identity(expected_database_path, expected_generation)?;
    let db = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        db.with_connection_mut(expected.as_ref().map(|(p, g)| (p.as_str(), *g)), |conn| {
            run_batch(conn, &statements)
        })
    })
    .await
    .map_err(|err| AppError::io(format!("database batch task panicked: {err}")))?
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use rusqlite::Connection;
    use serde_json::{json, Value as JsonValue};

    use super::*;

    fn db() -> Connection {
        brain_schema::open_in_memory().expect("in-memory database")
    }

    fn paths(root: PathBuf) -> brain_schema::BrainPaths {
        brain_schema::BrainPaths::for_root(root)
    }

    #[test]
    fn swap_switches_the_active_brain() {
        let dir = tempfile::tempdir().unwrap();
        let (first, conn) = brain_schema::open_brain_root(&dir.path().join("First")).unwrap();
        let state = DbState::new(conn, first.clone());

        // A row written to the first brain.
        state
            .with_connection_mut(None, |conn| insert_person(conn, "p1", "Ada"))
            .unwrap();
        assert_eq!(state.active_paths().unwrap(), first);

        // After switching, the second brain is empty and the path updates.
        let (second, conn) = brain_schema::open_brain_root(&dir.path().join("Second")).unwrap();
        state.swap_after(conn, second.clone(), || Ok(())).unwrap();
        assert_eq!(state.active_paths().unwrap(), second);
        let rows = state
            .with_connection(None, |conn| {
                run_query(conn, "SELECT count(*) AS n FROM people", &[])
            })
            .unwrap();
        assert_eq!(rows[0]["n"], json!(0), "the new brain has no rows");
    }

    #[test]
    fn active_snapshot_captures_paths_schema_version_and_startup_error_atomically() {
        let empty = DbState::empty_with_startup_error("boom");
        let snapshot = empty.active_snapshot().unwrap();
        assert!(snapshot.active.is_none());
        assert_eq!(snapshot.startup_error.as_deref(), Some("boom"));

        let dir = tempfile::tempdir().unwrap();
        let (root_paths, conn) = brain_schema::open_brain_root(&dir.path().join("Work")).unwrap();
        let live = DbState::new(conn, root_paths.clone());
        let snapshot = live.active_snapshot().unwrap();
        let active = snapshot.active.unwrap();
        assert_eq!(active.paths, root_paths);
        assert_eq!(
            active.schema_version,
            Some(brain_schema::LATEST_SCHEMA_VERSION as i64)
        );
        assert_eq!(snapshot.startup_error, None);
    }

    #[test]
    fn expected_connection_rejects_switches_and_same_path_reopens() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("brain");
        let paths = paths(root.clone());
        let state = DbState::new(db(), paths.clone());
        let first = state.active_database_identity().unwrap();

        state
            .with_expected_connection_mut(&first.database_path, first.generation, |conn| {
                insert_person(conn, "p1", "Ada")?;
                Ok(())
            })
            .unwrap();

        // Reopening even the same path gets a new generation. Path-only guards
        // would accept this ABA switch and let old async work mutate the new
        // connection.
        state.swap_after(db(), paths.clone(), || Ok(())).unwrap();
        let second = state.active_database_identity().unwrap();
        assert_eq!(second.database_path, first.database_path);
        assert_ne!(second.generation, first.generation);

        let stale =
            state.with_expected_connection_mut(&first.database_path, first.generation, |_conn| {
                Ok(())
            });
        assert!(matches!(stale, Err(AppError::Stale { .. })));

        // Closing also invalidates the identity, including after the same brain
        // is reopened. The generation belongs to the state, not the connection.
        state.clear_after(|| Ok(())).unwrap();
        assert!(matches!(
            state.with_expected_connection_mut(&second.database_path, second.generation, |_| {
                Ok(())
            }),
            Err(AppError::NoDatabase { .. })
        ));
        state.swap_after(db(), paths, || Ok(())).unwrap();
        assert!(matches!(
            state.with_expected_connection_mut(&second.database_path, second.generation, |_| {
                Ok(())
            }),
            Err(AppError::Stale { .. })
        ));
    }

    #[test]
    fn swap_clears_startup_error() {
        let state = DbState::empty_with_startup_error("could not open remembered brain");
        assert_eq!(
            state.startup_error().unwrap().as_deref(),
            Some("could not open remembered brain")
        );

        state
            .swap_after(db(), paths(PathBuf::from("/tmp/remembered")), || Ok(()))
            .unwrap();

        assert_eq!(state.startup_error().unwrap(), None);
    }

    #[test]
    fn clear_after_closes_active_brain_and_clears_startup_error() {
        let state = DbState::new(db(), paths(PathBuf::from("/tmp/active")));

        state.clear_after(|| Ok(())).unwrap();

        assert!(state.active_paths().is_err());
        assert_eq!(state.startup_error().unwrap(), None);
    }

    #[test]
    fn clear_after_keeps_active_brain_when_callback_fails() {
        let state = DbState::new(db(), paths(PathBuf::from("/tmp/active")));
        let identity = state.active_database_identity().unwrap();

        let result = state.clear_after(|| Err(AppError::io("registry write failed")));

        assert!(result.is_err());
        assert_eq!(
            state.active_root_path().unwrap(),
            PathBuf::from("/tmp/active")
        );
        assert_eq!(state.active_database_identity().unwrap(), identity);
    }

    #[test]
    fn failed_swap_preserves_startup_error_and_generation() {
        let state = DbState::empty_with_startup_error("could not open remembered brain");
        let result = state.swap_after(db(), paths(PathBuf::from("/tmp/new")), || {
            Err(AppError::io("registry write failed"))
        });

        assert!(result.is_err());
        assert!(state.active_paths().is_err());
        assert_eq!(state.lock().unwrap().generation, 0);
        assert_eq!(
            state.startup_error().unwrap().as_deref(),
            Some("could not open remembered brain")
        );
    }

    #[test]
    fn guarded_transaction_rolls_back_on_failure() {
        let state = DbState::new(db(), paths(PathBuf::from("/tmp/active")));
        let identity = state.active_database_identity().unwrap();
        let result: AppResult<()> = state.with_expected_connection_mut(
            &identity.database_path,
            identity.generation,
            |conn| {
                insert_person(conn, "p1", "Ada")?;
                Err(AppError::io("later write failed"))
            },
        );

        assert!(result.is_err());
        let rows = state
            .with_connection(None, |conn| run_query(conn, "SELECT id FROM people", &[]))
            .unwrap();
        assert!(rows.is_empty());
    }

    /// Embedding writes check chunk hashes before storing vectors.
    #[test]
    fn read_then_write_transactions_wait_for_a_concurrent_writer() {
        let dir = tempfile::tempdir().unwrap();
        let (paths, conn) = brain_schema::open_brain_root(dir.path()).unwrap();
        let state = DbState::new(conn, paths.clone());
        let identity = state.active_database_identity().unwrap();

        let other = Connection::open(&paths.database_path).unwrap();
        other.execute_batch("BEGIN IMMEDIATE").unwrap();
        let writer = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(100));
            other.execute_batch("COMMIT").unwrap();
        });

        let result = state.with_expected_connection_mut(
            &identity.database_path,
            identity.generation,
            |conn| {
                run_query(conn, "SELECT count(*) AS n FROM people", &[])?;
                insert_person(conn, "p1", "Ada")
            },
        );
        writer.join().unwrap();
        assert_eq!(result.unwrap(), 1);
    }

    fn insert_person(conn: &Connection, id: &str, name: &str) -> AppResult<usize> {
        run_execute(
            conn,
            "INSERT INTO people (id, full_name) VALUES (?1, ?2)",
            &[json!(id), json!(name)],
        )
    }

    #[test]
    fn execute_inserts_and_query_reads_back() {
        let conn = db();
        let affected = insert_person(&conn, "p1", "Ada Lovelace").unwrap();
        assert_eq!(affected, 1);

        let rows = run_query(
            &conn,
            "SELECT id, full_name, is_self FROM people WHERE id = ?1",
            &[json!("p1")],
        )
        .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["id"], json!("p1"));
        assert_eq!(rows[0]["full_name"], json!("Ada Lovelace"));
        // Booleans come back as the underlying integer (matches the Kysely types).
        assert_eq!(rows[0]["is_self"], json!(0));
    }

    #[test]
    fn query_rejects_write_statements_with_parse_error() {
        let conn = db();
        let result = run_query(
            &conn,
            "INSERT INTO people (id, full_name) VALUES ('x', 'Mallory')",
            &[],
        );
        assert!(
            matches!(result, Err(AppError::Parse { .. })),
            "db_query must refuse to mutate the database with a Parse error"
        );
    }

    #[test]
    fn null_and_missing_columns_serialize_as_json_null() {
        let conn = db();
        insert_person(&conn, "p1", "Grace Hopper").unwrap();
        let rows = run_query(
            &conn,
            "SELECT headline FROM people WHERE id = ?1",
            &[json!("p1")],
        )
        .unwrap();
        assert_eq!(rows[0]["headline"], JsonValue::Null);
    }

    #[test]
    fn json_params_round_trip_as_text() {
        let conn = db();
        run_execute(
            &conn,
            "INSERT INTO people (id, full_name, important_dates_json) VALUES (?1, ?2, ?3)",
            &[
                json!("p1"),
                json!("Alan Turing"),
                json!({ "birthday": "06-23" }),
            ],
        )
        .unwrap();
        let rows = run_query(
            &conn,
            "SELECT important_dates_json FROM people WHERE id = ?1",
            &[json!("p1")],
        )
        .unwrap();
        assert_eq!(
            rows[0]["important_dates_json"],
            json!("{\"birthday\":\"06-23\"}")
        );
    }

    #[test]
    fn batch_commits_every_statement_atomically() {
        let mut conn = db();
        let affected = run_batch(
            &mut conn,
            &[
                DbStatement {
                    sql: "INSERT INTO organizations (id, name) VALUES (?1, ?2)".into(),
                    params: vec![json!("o1"), json!("Acme")],
                },
                DbStatement {
                    sql: "INSERT INTO people (id, full_name, current_organization_id) VALUES (?1, ?2, ?3)".into(),
                    params: vec![json!("p1"), json!("Wile E."), json!("o1")],
                },
            ],
        )
        .unwrap();
        assert_eq!(affected, vec![1, 1]);

        let count = run_query(&conn, "SELECT count(*) AS n FROM people", &[]).unwrap();
        assert_eq!(count[0]["n"], json!(1));
    }

    #[test]
    fn batch_rolls_back_on_failure() {
        let mut conn = db();
        let result = run_batch(
            &mut conn,
            &[
                DbStatement {
                    sql: "INSERT INTO people (id, full_name) VALUES (?1, ?2)".into(),
                    params: vec![json!("p1"), json!("Real Person")],
                },
                // Foreign-key violation: organization 'ghost' does not exist.
                DbStatement {
                    sql: "INSERT INTO affiliations (id, person_id, organization_id) VALUES (?1, ?2, ?3)".into(),
                    params: vec![json!("a1"), json!("p1"), json!("ghost")],
                },
            ],
        );
        assert!(
            result.is_err(),
            "a failing statement must roll the batch back"
        );

        let rows = run_query(&conn, "SELECT count(*) AS n FROM people", &[]).unwrap();
        assert_eq!(rows[0]["n"], json!(0), "the first insert must not persist");
    }
}
