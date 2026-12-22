//! Process-wide active SQLite connection state and identity guards.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use rusqlite::{Connection, TransactionBehavior};
use serde::Serialize;

use crate::error::{AppError, AppResult};

/// The currently open brain: its durable connection plus the path it was opened
/// from. Kept together so a brain switch swaps both atomically under one lock.
pub(super) struct Active {
    pub(super) conn: Connection,
    pub(super) paths: brain_schema::BrainPaths,
}

/// The process-wide active brain, serialized behind a mutex so the desktop's
/// command thread pool can share one writer safely. Switching brains (see
/// [`crate::brains`]) replaces the connection in place. Unguarded work follows
/// that active connection; identity-guarded work prepared earlier is rejected.
#[derive(Clone)]
pub struct DbState {
    inner: Arc<Mutex<DbInner>>,
}

/// Connection identity and startup status change together under the same lock.
/// Keep the generation even while closed so reopening never revives stale work.
#[derive(Default)]
pub(super) struct DbInner {
    pub(super) active: Option<Active>,
    pub(super) generation: u64,
    pub(super) startup_error: Option<String>,
}

impl DbInner {
    pub(super) fn active(&self) -> AppResult<&Active> {
        self.active.as_ref().ok_or_else(DbState::no_active)
    }

    pub(super) fn active_mut(&mut self) -> AppResult<&mut Active> {
        self.active.as_mut().ok_or_else(DbState::no_active)
    }

    pub(super) fn ensure_expected_identity(&self, path: &str, generation: u64) -> AppResult<()> {
        if self.active()?.paths.database_path.as_path() != Path::new(path)
            || self.generation != generation
        {
            return Err(AppError::stale(
                "the active brain changed while database work was in flight",
            ));
        }
        Ok(())
    }
}

/// Stable identity of one open database connection. The generation changes on
/// every swap/close, so switching away and back to the same path cannot make an
/// old asynchronous write appear current again.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveDatabaseIdentity {
    pub database_path: String,
    pub generation: u64,
}

/// Atomic view of the open brain's paths and schema version captured under one
/// `DbState::inner` lock acquisition.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActiveBrainSnapshot {
    pub paths: brain_schema::BrainPaths,
    pub schema_version: Option<i64>,
}

/// Atomic snapshot of the live database state (active brain + startup error)
/// read under a single lock acquisition so callers never pair one brain's path
/// with another brain's schema version across a concurrent switch.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActiveSnapshot {
    pub active: Option<ActiveBrainSnapshot>,
    pub startup_error: Option<String>,
}

impl DbState {
    pub fn new(conn: Connection, paths: brain_schema::BrainPaths) -> Self {
        Self {
            inner: Arc::new(Mutex::new(DbInner {
                active: Some(Active { conn, paths }),
                generation: 1,
                startup_error: None,
            })),
        }
    }

    pub fn empty() -> Self {
        Self {
            inner: Arc::new(Mutex::new(DbInner::default())),
        }
    }

    pub fn empty_with_startup_error(message: impl Into<String>) -> Self {
        Self {
            inner: Arc::new(Mutex::new(DbInner {
                startup_error: Some(message.into()),
                ..DbInner::default()
            })),
        }
    }

    pub(super) fn lock(&self) -> AppResult<MutexGuard<'_, DbInner>> {
        self.inner
            .lock()
            .map_err(|_| AppError::io("the database lock was poisoned by an earlier panic"))
    }

    fn no_active() -> AppError {
        AppError::no_database("choose a Local Brain folder to open a database")
    }

    /// Capture the active brain's paths, schema version, and any startup error
    /// atomically under a single `DbState::inner` lock acquisition.
    pub fn active_snapshot(&self) -> AppResult<ActiveSnapshot> {
        let guard = self.lock()?;
        let active = guard.active.as_ref().map(|active| ActiveBrainSnapshot {
            paths: active.paths.clone(),
            schema_version: brain_schema::schema_version(&active.conn).ok(),
        });
        Ok(ActiveSnapshot {
            active,
            startup_error: guard.startup_error.clone(),
        })
    }

    /// The startup brain-load failure, if the remembered brain could not open.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn startup_error(&self) -> AppResult<Option<String>> {
        Ok(self.lock()?.startup_error.clone())
    }

    /// The paths of the currently open brain.
    pub fn active_paths(&self) -> AppResult<brain_schema::BrainPaths> {
        Ok(self.lock()?.active()?.paths.clone())
    }

    /// The database path of the currently open brain.
    pub fn active_database_path(&self) -> AppResult<PathBuf> {
        Ok(self.active_paths()?.database_path)
    }

    /// The path plus monotonic connection generation used to bind asynchronous
    /// derived-index work to the brain it was prepared against.
    pub fn active_database_identity(&self) -> AppResult<ActiveDatabaseIdentity> {
        let guard = self.lock()?;
        let active = guard.active()?;
        Ok(ActiveDatabaseIdentity {
            database_path: active.paths.database_path.display().to_string(),
            generation: guard.generation,
        })
    }

    /// The root path of the currently open brain.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn active_root_path(&self) -> AppResult<PathBuf> {
        Ok(self.active_paths()?.root_path)
    }

    /// Run `before_swap` while holding the active database lock, then replace
    /// the open connection. This lets callers that must coordinate another
    /// durable store fail before mutating that store when the DB lock itself is
    /// unavailable.
    pub fn swap_after<F>(
        &self,
        conn: Connection,
        paths: brain_schema::BrainPaths,
        before_swap: F,
    ) -> AppResult<()>
    where
        F: FnOnce() -> AppResult<()>,
    {
        let mut guard = self.lock()?;
        before_swap()?;
        guard.generation += 1;
        guard.active = Some(Active { conn, paths });
        guard.startup_error = None;
        Ok(())
    }

    /// Run `before_clear` while holding the active database lock, then close the
    /// open brain. This is the active-brain counterpart to [`swap_after`]: a
    /// caller can persist its registry update first, and a persistence failure
    /// leaves the live connection untouched.
    pub fn clear_after<F>(&self, before_clear: F) -> AppResult<()>
    where
        F: FnOnce() -> AppResult<()>,
    {
        let mut guard = self.lock()?;
        before_clear()?;
        guard.active = None;
        guard.generation += 1;
        guard.startup_error = None;
        Ok(())
    }

    /// Run a read-only closure against the active connection, optionally
    /// checking the expected `(database_path, generation)` identity under the
    /// same lock.
    pub fn with_connection<T>(
        &self,
        expected: Option<(&str, u64)>,
        f: impl FnOnce(&Connection) -> AppResult<T>,
    ) -> AppResult<T> {
        let guard = self.lock()?;
        if let Some((path, generation)) = expected {
            guard.ensure_expected_identity(path, generation)?;
        }
        f(&guard.active()?.conn)
    }

    /// Run a mutable closure against the active connection, optionally
    /// checking the expected `(database_path, generation)` identity under the
    /// same lock. Unifies guarded and unguarded write paths across `db_execute`,
    /// `db_batch`, and native embedding writes.
    pub fn with_connection_mut<T>(
        &self,
        expected: Option<(&str, u64)>,
        f: impl FnOnce(&mut Connection) -> AppResult<T>,
    ) -> AppResult<T> {
        let mut guard = self.lock()?;
        if let Some((path, generation)) = expected {
            guard.ensure_expected_identity(path, generation)?;
        }
        let active = guard.active_mut()?;
        f(&mut active.conn)
    }

    /// Run a transaction only if the active database still has the exact
    /// identity captured by the caller. The comparison and mutation share the
    /// same active-state lock, closing the check/write race with brain switches.
    pub fn with_expected_connection_mut<T>(
        &self,
        expected_database_path: &str,
        expected_generation: u64,
        f: impl FnOnce(&Connection) -> AppResult<T>,
    ) -> AppResult<T> {
        self.with_connection_mut(
            Some((expected_database_path, expected_generation)),
            |conn| {
                // Callers read before they write: a deferred transaction would
                // fail at once, ignoring the busy timeout, if the CLI is writing.
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let result = f(&tx)?;
                tx.commit()?;
                Ok(result)
            },
        )
    }

    #[cfg(test)]
    pub fn poison_for_test(&self) {
        let _ = std::panic::catch_unwind(|| {
            let _guard = self.inner.lock().unwrap();
            panic!("poison database lock for test");
        });
    }
}
