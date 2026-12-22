//! Ordered SQLite schema migrations and schema version inspection.

use std::sync::LazyLock;

use rusqlite::Connection;
use rusqlite_migration::{Migrations, M};

use crate::error::{is_locked, SchemaError};

/// How often to wait out another process's migration lock (each wait lasts up
/// to the connection's busy timeout) before giving up.
const MAX_LOCK_RETRIES: usize = 3;

/// Bumped whenever a migration is appended below. Asserted against the applied
/// `user_version` in tests so the constant can never drift from the list.
pub const LATEST_SCHEMA_VERSION: usize = 10;

/// Vector width of `chunk_vectors(embedding float[...])` in the latest schema.
/// Kept in sync with `brain_embed::VECTOR_DIM` via compile-time assertions.
pub const EMBEDDING_DIMS: usize = 256;

/// Ordered schema migrations, embedded from `migrations/*.sql`.
static MIGRATIONS: LazyLock<Migrations<'static>> = LazyLock::new(|| {
    Migrations::new(vec![
        M::up(include_str!("../migrations/0001_core.sql")),
        M::up(include_str!("../migrations/0002_search.sql")),
        M::up(include_str!("../migrations/0003_suggestions.sql")),
        M::up(include_str!("../migrations/0004_seed.sql")),
        M::up(include_str!("../migrations/0005_event_details.sql")),
        M::up(include_str!("../migrations/0006_task_statuses.sql")),
        M::up(include_str!("../migrations/0007_embedding_gemma.sql")),
        M::up(include_str!("../migrations/0008_person_relationships.sql")),
        M::up(include_str!(
            "../migrations/0009_search_and_affiliation_sync.sql"
        )),
        M::up(include_str!(
            "../migrations/0010_relationship_strength_reads.sql"
        )),
    ])
});

/// Bring a connection up to the latest schema version (a no-op if current).
///
/// Safe when several processes open the same outdated brain at once. The
/// pending migrations are chosen before their transaction takes the write lock,
/// so the process that waited replays migrations the winner already committed,
/// fails, and rolls back. That is only a lost race if the stored version moved
/// forward meanwhile; any other failure is returned as is.
pub fn migrate(conn: &mut Connection) -> Result<(), SchemaError> {
    let migration_error = |message: String| SchemaError::Migration(message);
    let mut lock_retries = 0;
    loop {
        let before = schema_version(conn).map_err(|err| migration_error(err.to_string()))?;
        let Err(err) = MIGRATIONS.to_latest(conn) else {
            return Ok(());
        };
        let after = schema_version(conn).map_err(|err| migration_error(err.to_string()))?;
        if after > before {
            continue;
        }
        let locked = matches!(
            &err,
            rusqlite_migration::Error::RusqliteError { err, .. } if is_locked(err)
        );
        if !locked || lock_retries == MAX_LOCK_RETRIES {
            return Err(migration_error(err.to_string()));
        }
        lock_retries += 1;
    }
}

/// Migrate a connection to an explicit target schema version.
pub fn migrate_to_version(conn: &mut Connection, version: usize) -> Result<(), SchemaError> {
    MIGRATIONS
        .to_version(conn, version)
        .map_err(|err| SchemaError::Migration(err.to_string()))
}

/// Validate that all embedded migrations are syntactically and structurally
/// well-formed. Callers must ensure [`crate::register_sqlite_vec`] has run.
pub fn validate_migrations() -> Result<(), SchemaError> {
    MIGRATIONS
        .validate()
        .map_err(|err| SchemaError::Migration(err.to_string()))
}

/// The applied schema version (`PRAGMA user_version`), comparable against
/// [`LATEST_SCHEMA_VERSION`].
pub fn schema_version(conn: &Connection) -> rusqlite::Result<i64> {
    conn.query_row("PRAGMA user_version", [], |row| row.get(0))
}
