//! Durable SQLite schema and open/migrate helpers, shared by the desktop app
//! and the `brain` CLI so the writer and reader can never skew on schema or
//! SQLite version.
//!
//! Unlike Reflect Open's index (a disposable projection of markdown), this
//! database is durable user data. Only derived tables (content chunks, FTS,
//! vectors) are rebuildable; the product tables are the source of truth.

use std::ffi::{c_char, c_int};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, OnceLock};
use std::time::Duration;

use rusqlite::ffi::{sqlite3, sqlite3_api_routines};
use rusqlite::Connection;
use rusqlite_migration::{Migrations, M};

pub const BRAIN_DB_FILENAME: &str = "brain.sqlite";
pub const ASSETS_DIRNAME: &str = "assets";
pub const SUPPORT_DIRNAME: &str = ".local-brain";

/// Bumped whenever a migration is appended below. Asserted against the applied
/// `user_version` in tests so the constant can never drift from the list.
pub const LATEST_SCHEMA_VERSION: usize = 7;

/// Vector width of `chunk_vectors(embedding float[...])` in the latest schema.
/// Kept in sync with `brain_embed::VECTOR_DIM` via compile-time assertions.
pub const EMBEDDING_DIMS: usize = 256;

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
    ])
});

/// A schema/open/migrate failure, surfaced to the desktop app and CLI.
#[derive(Debug)]
pub enum SchemaError {
    Open(String),
    Pragma(String),
    Migration(String),
    VecRegistration(String),
}

impl std::fmt::Display for SchemaError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SchemaError::Open(message) => write!(f, "could not open the database: {message}"),
            SchemaError::Pragma(message) => {
                write!(f, "could not configure the database: {message}")
            }
            SchemaError::Migration(message) => {
                write!(f, "could not migrate the database: {message}")
            }
            SchemaError::VecRegistration(message) => {
                write!(f, "could not register the sqlite-vec extension: {message}")
            }
        }
    }
}

impl std::error::Error for SchemaError {}

/// Result of the one-time sqlite-vec registration; the error message is cached so
/// every caller surfaces it instead of racing on the auto-extension slot.
static VEC_INIT: OnceLock<Result<(), String>> = OnceLock::new();

/// The SQLite auto-extension entry-point signature. sqlite-vec and rusqlite each
/// link their own copy of the C types, so we transmute `sqlite3_vec_init` into
/// rusqlite's matching function-pointer type.
type AutoExtensionFn =
    unsafe extern "C" fn(*mut sqlite3, *mut *mut c_char, *const sqlite3_api_routines) -> c_int;

/// Register the sqlite-vec extension once per process so every connection opened
/// afterwards exposes the `vec0` virtual table and `vec_*` functions. Must run
/// before opening/migrating any connection that touches the `chunk_vectors`
/// table (migration 0003). Idempotent and process-global.
pub fn register_sqlite_vec() -> Result<(), SchemaError> {
    let result = VEC_INIT.get_or_init(|| {
        // SAFETY: registering a statically-linked SQLite extension entry point
        // before opening connections — the documented sqlite-vec pattern.
        let rc = unsafe {
            rusqlite::ffi::sqlite3_auto_extension(Some(std::mem::transmute::<
                *const (),
                AutoExtensionFn,
            >(
                sqlite_vec::sqlite3_vec_init as *const ()
            )))
        };
        if rc == rusqlite::ffi::SQLITE_OK {
            Ok(())
        } else {
            Err(format!("sqlite3_auto_extension returned code {rc}"))
        }
    });
    result.clone().map_err(SchemaError::VecRegistration)
}

/// Apply the connection settings the desktop app and CLI must share so they can
/// safely coexist on the same database file (WAL + a busy timeout).
fn configure(conn: &Connection) -> Result<(), SchemaError> {
    conn.busy_timeout(Duration::from_millis(5000))
        .map_err(|err| SchemaError::Pragma(err.to_string()))?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;\
         PRAGMA foreign_keys = ON;\
         PRAGMA synchronous = NORMAL;",
    )
    .map_err(|err| SchemaError::Pragma(err.to_string()))?;
    Ok(())
}

/// Bring a connection up to the latest schema version (a no-op if current).
pub fn migrate(conn: &mut Connection) -> Result<(), SchemaError> {
    MIGRATIONS
        .to_latest(conn)
        .map_err(|err| SchemaError::Migration(err.to_string()))
}

/// Open (creating if needed) and migrate the durable brain database at `path`.
pub fn open_and_migrate(path: &Path) -> Result<Connection, SchemaError> {
    register_sqlite_vec()?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|err| SchemaError::Open(err.to_string()))?;
    }
    let mut conn = Connection::open(path).map_err(|err| SchemaError::Open(err.to_string()))?;
    configure(&conn)?;
    migrate(&mut conn)?;
    Ok(conn)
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
    if !meta_path.exists() {
        std::fs::write(
            &meta_path,
            "{\n  \"app\": \"local-brain\",\n  \"storageVersion\": 1\n}\n",
        )
        .map_err(|err| SchemaError::Open(err.to_string()))?;
    }
    Ok(paths)
}

/// Bootstrap a brain root and open/migrate its SQLite database.
pub fn open_brain_root(root: &Path) -> Result<(BrainPaths, Connection), SchemaError> {
    let paths = bootstrap_brain_root(root)?;
    let conn = open_and_migrate(&paths.database_path)?;
    Ok((paths, conn))
}

/// Open an in-memory database migrated to the latest schema. Test helper.
pub fn open_in_memory() -> Result<Connection, SchemaError> {
    register_sqlite_vec()?;
    let mut conn =
        Connection::open_in_memory().map_err(|err| SchemaError::Open(err.to_string()))?;
    conn.execute_batch("PRAGMA foreign_keys = ON;")
        .map_err(|err| SchemaError::Pragma(err.to_string()))?;
    migrate(&mut conn)?;
    Ok(conn)
}

/// Local Brain's per-user application data directory
/// (`<platform data dir>/local-brain`). The default brain database and the
/// desktop brain registry both live here. Returns `None` only when no platform
/// data directory resolves.
pub fn app_data_dir() -> Option<PathBuf> {
    Some(dirs::data_dir()?.join("local-brain"))
}

/// Explicit folder-based brain root from the environment.
pub fn resolve_brain_root() -> Option<PathBuf> {
    if let Some(env) = std::env::var_os("BRAIN_ROOT") {
        if !env.is_empty() {
            return Some(PathBuf::from(env));
        }
    }
    None
}

/// The explicit database path used by diagnostics and compatibility overrides:
/// `$BRAIN_ROOT/brain.sqlite`, then `$BRAIN_DB`. There is deliberately no
/// app-data fallback: a Local Brain is a folder, not a loose SQLite file.
pub fn resolve_db_path() -> Option<PathBuf> {
    if let Some(root) = resolve_brain_root() {
        return Some(BrainPaths::for_root(root).database_path);
    }
    if let Some(env) = std::env::var_os("BRAIN_DB") {
        if !env.is_empty() {
            return Some(PathBuf::from(env));
        }
    }
    None
}

/// The applied schema version (`PRAGMA user_version`), comparable against
/// [`LATEST_SCHEMA_VERSION`].
pub fn schema_version(conn: &Connection) -> rusqlite::Result<i64> {
    conn.query_row("PRAGMA user_version", [], |row| row.get(0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Mutex, OnceLock};

    fn env_lock() -> &'static Mutex<()> {
        static ENV_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
        ENV_LOCK.get_or_init(|| Mutex::new(()))
    }

    fn restore_env(key: &str, value: Option<std::ffi::OsString>) {
        if let Some(value) = value {
            std::env::set_var(key, value);
        } else {
            std::env::remove_var(key);
        }
    }

    #[test]
    fn migrations_are_well_formed() {
        // 0003 creates a vec0 virtual table, so the extension must be registered
        // before the migration set can replay during validation.
        register_sqlite_vec().unwrap();
        assert!(MIGRATIONS.validate().is_ok());
    }

    #[test]
    fn chunk_embeddings_tables_exist() {
        let conn = open_in_memory().unwrap();
        for table in ["chunk_embeddings", "chunk_vectors"] {
            let count: i64 = conn
                .query_row(
                    "SELECT count(*) FROM sqlite_master WHERE name = ?1",
                    [table],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(count, 1, "missing embeddings table: {table}");
        }
    }

    #[test]
    fn vec0_knn_orders_by_cosine_distance() {
        let conn = open_in_memory().unwrap();
        // A tiny 256-dim space: one basis vector and its near/far neighbours.
        let mut unit = vec![0.0f32; EMBEDDING_DIMS];
        unit[0] = 1.0;
        let mut near = vec![0.0f32; EMBEDDING_DIMS];
        near[0] = 0.9;
        near[1] = 0.1;
        let mut far = vec![0.0f32; EMBEDDING_DIMS];
        far[1] = 1.0; // orthogonal to the query

        let to_json = |v: &[f32]| {
            let parts: Vec<String> = v.iter().map(|x| x.to_string()).collect();
            format!("[{}]", parts.join(","))
        };

        for (rowid, vec) in [(1i64, &unit), (2, &near), (3, &far)] {
            conn.execute(
                "INSERT INTO chunk_vectors(rowid, embedding) VALUES (?1, ?2)",
                rusqlite::params![rowid, to_json(vec)],
            )
            .unwrap();
        }

        // Query closest to `unit`: expect unit (0 distance) then near then far.
        let ordered: Vec<i64> = conn
            .prepare(
                "SELECT rowid FROM chunk_vectors \
                 WHERE embedding MATCH ?1 AND k = 3 ORDER BY distance",
            )
            .unwrap()
            .query_map(rusqlite::params![to_json(&unit)], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(
            ordered,
            vec![1, 2, 3],
            "cosine KNN should rank by closeness"
        );
    }

    #[test]
    fn migrates_empty_database() {
        let conn = open_in_memory().unwrap();
        let value: String = conn
            .query_row(
                "SELECT value FROM schema_meta WHERE key = 'app'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(value, "local-brain");
    }

    #[test]
    fn latest_version_matches_migrations() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrate(&mut conn).unwrap();
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, LATEST_SCHEMA_VERSION as i64);
    }

    #[test]
    fn migrate_is_idempotent() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrate(&mut conn).unwrap();
        migrate(&mut conn).unwrap();
        let count: i64 = conn
            .query_row("SELECT count(*) FROM schema_meta", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 1);
    }

    #[test]
    fn task_status_migration_normalizes_legacy_ui_values() {
        register_sqlite_vec().unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        MIGRATIONS.to_version(&mut conn, 5).unwrap();
        for (id, status) in [
            ("t1", "scheduled"),
            ("t2", "canceled"),
            ("t3", "in progress"),
            ("t4", "waiting"),
        ] {
            conn.execute(
                "INSERT INTO tasks (id, title, status, updated_at) VALUES (?1, ?1, ?2, '2025-01-01T00:00:00.000Z')",
                rusqlite::params![id, status],
            )
            .unwrap();
        }

        MIGRATIONS.to_latest(&mut conn).unwrap();

        let statuses: Vec<(String, String)> = conn
            .prepare("SELECT id, status FROM tasks WHERE id LIKE 't%' ORDER BY id")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(
            statuses,
            vec![
                ("t1".into(), "open".into()),
                ("t2".into(), "cancelled".into()),
                ("t3".into(), "in_progress".into()),
                ("t4".into(), "waiting".into()),
            ]
        );
        let changed_timestamps: i64 = conn
            .query_row(
                "SELECT count(*) FROM tasks WHERE id LIKE 't%' AND updated_at != '2025-01-01T00:00:00.000Z'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            changed_timestamps, 0,
            "status normalization must not create artificial recent activity"
        );
    }

    #[test]
    fn embedding_gemma_migration_clears_old_vectors_and_preserves_durable_chunks() {
        register_sqlite_vec().unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        MIGRATIONS.to_version(&mut conn, 6).unwrap();

        conn.execute(
            "INSERT INTO documents (id, title, body_text) VALUES ('d1', 'Spec', 'Durable content')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash)
             VALUES ('c1', 'document', 'd1', 0, 'Durable content', 'hash-1')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chunk_embeddings (chunk_id, content_hash, model_id)
             VALUES ('c1', 'hash-1', 'all-MiniLM-L6-v2')",
            [],
        )
        .unwrap();
        let old_id = conn.last_insert_rowid();
        let old_vec_json = format!("[{}]", vec!["0.0"; 384].join(","));
        conn.execute(
            "INSERT INTO chunk_vectors (rowid, embedding) VALUES (?1, ?2)",
            rusqlite::params![old_id, old_vec_json],
        )
        .unwrap();

        MIGRATIONS.to_latest(&mut conn).unwrap();

        assert_eq!(schema_version(&conn).unwrap(), LATEST_SCHEMA_VERSION as i64);
        let chunk_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM content_chunks WHERE id = 'c1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            chunk_count, 1,
            "durable content_chunks must survive migration"
        );

        let emb_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM chunk_embeddings", [], |r| r.get(0))
            .unwrap();
        assert_eq!(emb_count, 0, "old chunk_embeddings must be cleared");

        let vec_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM chunk_vectors", [], |r| r.get(0))
            .unwrap();
        assert_eq!(vec_count, 0, "old chunk_vectors must be cleared");

        // The recreated vec0 table accepts 256-dim vectors and rejects 384-dim vectors.
        let new_vec_json = format!("[{}]", vec!["0.0"; EMBEDDING_DIMS].join(","));
        conn.execute(
            "INSERT INTO chunk_vectors (rowid, embedding) VALUES (1, ?1)",
            rusqlite::params![new_vec_json],
        )
        .unwrap();
        let stale_dim_insert = conn.execute(
            "INSERT INTO chunk_vectors (rowid, embedding) VALUES (2, ?1)",
            rusqlite::params![old_vec_json],
        );
        assert!(
            stale_dim_insert.is_err(),
            "recreated chunk_vectors must reject legacy 384-dim vectors"
        );
    }

    #[test]
    fn affiliations_enforce_a_single_current_employer() {
        let conn = open_in_memory().unwrap();
        conn.execute(
            "INSERT INTO people (id, full_name) VALUES ('p1', 'Ada')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO organizations (id, name) VALUES ('o1', 'A')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO organizations (id, name) VALUES ('o2', 'B')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO affiliations (id, person_id, organization_id, is_current) VALUES ('a1','p1','o1',1)",
            [],
        )
        .unwrap();
        // A second *current* affiliation for the same person violates the index.
        let second = conn.execute(
            "INSERT INTO affiliations (id, person_id, organization_id, is_current) VALUES ('a2','p1','o2',1)",
            [],
        );
        assert!(
            second.is_err(),
            "a second current affiliation must violate the unique index"
        );
        // A non-current second affiliation is allowed.
        conn.execute(
            "INSERT INTO affiliations (id, person_id, organization_id, is_current) VALUES ('a3','p1','o2',0)",
            [],
        )
        .unwrap();
    }

    #[test]
    fn open_and_migrate_creates_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("brain.sqlite");
        let _conn = open_and_migrate(&path).unwrap();
        assert!(path.exists());
    }

    #[test]
    fn bootstrap_brain_root_creates_standard_layout() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("Personal Brain");
        let paths = bootstrap_brain_root(&root).unwrap();

        assert_eq!(paths.root_path, root.canonicalize().unwrap());
        assert_eq!(paths.database_path, paths.root_path.join("brain.sqlite"));
        assert!(paths.assets_path.is_dir());
        assert!(paths.support_path.join("inbox").is_dir());
        assert!(paths.support_path.join("rejected").is_dir());
        assert!(paths.support_path.join("meta.json").is_file());

        let _conn = open_and_migrate(&paths.database_path).unwrap();
        assert!(paths.database_path.is_file());
    }

    #[test]
    fn resolve_db_path_prefers_brain_root_over_brain_db() {
        let _guard = env_lock().lock().unwrap();
        let old_root = std::env::var_os("BRAIN_ROOT");
        let old_db = std::env::var_os("BRAIN_DB");
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("Personal Brain");
        let exact_db = dir.path().join("override.sqlite");

        std::env::set_var("BRAIN_ROOT", &root);
        std::env::set_var("BRAIN_DB", &exact_db);
        let resolved = resolve_db_path();

        restore_env("BRAIN_ROOT", old_root);
        restore_env("BRAIN_DB", old_db);

        assert_eq!(resolved, Some(root.join("brain.sqlite")));
    }

    /// Every durable product table named in docs/launch-schema.md exists.
    #[test]
    fn durable_tables_exist() {
        let conn = open_in_memory().unwrap();
        let durable = [
            "people",
            "organizations",
            "affiliations",
            "projects",
            "tasks",
            "interactions",
            "documents",
            "content_chunks",
            "memories",
            "memory_links",
            "evidence_refs",
            "tags",
            "taggings",
            "settings",
            "sources",
            "external_identities",
            "person_emails",
            "person_phones",
            "assets",
            "asset_links",
            "asset_texts",
            "asset_search",
            "record_provenance",
            "organization_profiles",
            "interaction_transcripts",
            "ai_notes",
            "extracted_facts",
            "chat_conversations",
            "chat_messages",
            "suggestions",
            "suggestion_links",
            "interaction_event_details",
            "interaction_event_bookings",
            "interaction_event_lodging_stays",
            "interaction_event_flight_segments",
        ];
        for table in durable {
            let count: i64 = conn
                .query_row(
                    "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
                    [table],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(count, 1, "missing durable table: {table}");
        }
    }

    #[test]
    fn seeded_sources_exist() {
        let conn = open_in_memory().unwrap();
        for slug in [
            "manual",
            "agent",
            "gmail",
            "google_people",
            "google_calendar",
            "google_meet",
            "zoom",
            "granola",
            "file",
            "reflect_notes",
            "public_web",
            "ai_extraction",
        ] {
            let count: i64 = conn
                .query_row(
                    "SELECT count(*) FROM sources WHERE slug = ?1",
                    [slug],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(count, 1, "missing seeded source: {slug}");
        }
    }

    #[test]
    fn relationship_strength_is_a_select_only_view() {
        let conn = open_in_memory().unwrap();
        let people_column_count: i64 = conn
            .query_row(
                "SELECT count(*) FROM pragma_table_info('people') WHERE name = 'relationship_strength'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            people_column_count, 0,
            "relationship strength must not be writable people state"
        );

        let view_count: i64 = conn
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE type = 'view' AND name = 'relationship_strengths'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(view_count, 1, "missing relationship_strengths view");

        conn.execute(
            "INSERT INTO people (id, full_name) VALUES ('p1', 'Ada Lovelace')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO tasks (id, title) VALUES ('t1', 'Follow up')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO task_people (id, task_id, person_id) VALUES ('tp1', 't1', 'p1')",
            [],
        )
        .unwrap();

        let strength: i64 = conn
            .query_row(
                "SELECT relationship_strength FROM relationship_strengths WHERE person_id = 'p1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(strength, 1);

        conn.execute(
            "UPDATE people SET archived_at = '2026-06-01T00:00:00.000Z' WHERE id = 'p1'",
            [],
        )
        .unwrap();
        let archived_strength: i64 = conn
            .query_row(
                "SELECT relationship_strength FROM relationship_strengths WHERE person_id = 'p1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(archived_strength, 1);

        let update = conn.execute(
            "UPDATE relationship_strengths SET relationship_strength = 5 WHERE person_id = 'p1'",
            [],
        );
        assert!(
            update.is_err(),
            "relationship_strengths must stay select-only"
        );
    }

    #[test]
    fn foreign_keys_are_enforced() {
        let conn = open_in_memory().unwrap();
        let result = conn.execute(
            "INSERT INTO affiliations (id, person_id, organization_id) VALUES ('a1', 'nope', 'nope')",
            [],
        );
        assert!(result.is_err(), "expected a foreign-key violation");
    }

    #[test]
    fn event_detail_tables_cascade_from_interaction() {
        let conn = open_in_memory().unwrap();
        conn.execute(
            "INSERT INTO interactions (id, kind, title) VALUES ('i1', 'event', 'Trip')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO interaction_event_details (interaction_id, subtype)
             VALUES ('i1', 'flight')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO interaction_event_bookings (interaction_id, booking_type)
             VALUES ('i1', 'flight')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO interaction_event_lodging_stays (interaction_id, property_name)
             VALUES ('i1', 'Four Seasons')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO interaction_event_flight_segments
             (interaction_id, segment_index, origin_code, destination_code)
             VALUES ('i1', 0, 'LHR', 'AUS')",
            [],
        )
        .unwrap();

        conn.execute("DELETE FROM interactions WHERE id = 'i1'", [])
            .unwrap();
        for table in [
            "interaction_event_details",
            "interaction_event_bookings",
            "interaction_event_lodging_stays",
            "interaction_event_flight_segments",
        ] {
            let count: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(count, 0, "{table} should cascade with interaction delete");
        }
    }

    #[test]
    fn event_detail_one_row_constraints_hold() {
        let conn = open_in_memory().unwrap();
        conn.execute(
            "INSERT INTO interactions (id, kind, title) VALUES ('i1', 'event', 'Stay')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO interaction_event_details (interaction_id, subtype)
             VALUES ('i1', 'lodging')",
            [],
        )
        .unwrap();
        let duplicate_detail = conn.execute(
            "INSERT INTO interaction_event_details (interaction_id, subtype)
             VALUES ('i1', 'generic')",
            [],
        );
        assert!(
            duplicate_detail.is_err(),
            "details are one row per interaction"
        );

        conn.execute(
            "INSERT INTO interaction_event_bookings (interaction_id, booking_type)
             VALUES ('i1', 'lodging')",
            [],
        )
        .unwrap();
        let duplicate_booking = conn.execute(
            "INSERT INTO interaction_event_bookings (interaction_id, booking_type)
             VALUES ('i1', 'lodging')",
            [],
        );
        assert!(
            duplicate_booking.is_err(),
            "bookings are one row per interaction"
        );

        conn.execute(
            "INSERT INTO interaction_event_lodging_stays (interaction_id, property_name)
             VALUES ('i1', 'FORESTIS')",
            [],
        )
        .unwrap();
        let duplicate_lodging = conn.execute(
            "INSERT INTO interaction_event_lodging_stays (interaction_id, property_name)
             VALUES ('i1', 'FORESTIS')",
            [],
        );
        assert!(
            duplicate_lodging.is_err(),
            "lodging stays are one row per interaction"
        );
    }

    #[test]
    fn flight_segment_uniqueness_and_subtype_checks_hold() {
        let conn = open_in_memory().unwrap();
        conn.execute(
            "INSERT INTO interactions (id, kind, title) VALUES ('i1', 'event', 'Flight')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO interaction_event_flight_segments
             (interaction_id, segment_index, origin_code, destination_code)
             VALUES ('i1', 0, 'LHR', 'AUS')",
            [],
        )
        .unwrap();
        let duplicate_segment = conn.execute(
            "INSERT INTO interaction_event_flight_segments
             (interaction_id, segment_index, origin_code, destination_code)
             VALUES ('i1', 0, 'AUS', 'LAX')",
            [],
        );
        assert!(
            duplicate_segment.is_err(),
            "segment_index is unique per interaction"
        );

        let invalid_subtype = conn.execute(
            "INSERT INTO interaction_event_details (interaction_id, subtype)
             VALUES ('i1', 'concert')",
            [],
        );
        assert!(
            invalid_subtype.is_err(),
            "event subtype is intentionally constrained"
        );
    }

    #[test]
    fn at_most_one_self_person() {
        let conn = open_in_memory().unwrap();
        conn.execute(
            "INSERT INTO people (id, full_name, is_self) VALUES ('p1', 'Me', 1)",
            [],
        )
        .unwrap();
        let second = conn.execute(
            "INSERT INTO people (id, full_name, is_self) VALUES ('p2', 'Also Me', 1)",
            [],
        );
        assert!(
            second.is_err(),
            "expected the self-row unique index to fire"
        );
    }

    #[test]
    fn fts_indexes_document_body_text() {
        let conn = open_in_memory().unwrap();
        conn.execute(
            "INSERT INTO documents (id, title, body_text) VALUES ('d1', 'Roadmap', 'quarterly planning notes')",
            [],
        )
        .unwrap();
        let id: String = conn
            .query_row(
                "SELECT d.id FROM documents_fts f JOIN documents d ON d.rowid = f.rowid \
                 WHERE documents_fts MATCH 'planning'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(id, "d1");
    }

    #[test]
    fn fts_indexes_interaction_and_document_summary() {
        let conn = open_in_memory().unwrap();
        // A transcript whose distinctive term lives ONLY in the summary, not the
        // raw body — it must still be findable (migration 0013).
        conn.execute(
            "INSERT INTO interactions (id, title, body_text, summary)
             VALUES ('i1', 'Kickoff', 'umm yeah so anyway', 'Decided to ship the Northwind pilot in Q3')",
            [],
        )
        .unwrap();
        let interaction: String = conn
            .query_row(
                "SELECT i.id FROM interactions_fts f JOIN interactions i ON i.rowid = f.rowid \
                 WHERE interactions_fts MATCH 'northwind'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(interaction, "i1", "interaction summary is searchable");

        // The same for documents, and an UPDATE to the summary must re-index.
        conn.execute(
            "INSERT INTO documents (id, title, body_text) VALUES ('d1', 'Note', 'placeholder')",
            [],
        )
        .unwrap();
        conn.execute(
            "UPDATE documents SET summary = 'budget approved for the kitchen remodel' WHERE id = 'd1'",
            [],
        )
        .unwrap();
        let document: String = conn
            .query_row(
                "SELECT d.id FROM documents_fts f JOIN documents d ON d.rowid = f.rowid \
                 WHERE documents_fts MATCH 'remodel'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            document, "d1",
            "document summary is searchable after update"
        );
    }

    #[test]
    fn asset_search_indexes_metadata_links_and_text() {
        let conn = open_in_memory().unwrap();
        conn.execute(
            "INSERT INTO interactions (id, title, body_text) VALUES ('i1', 'Inbox import', 'email body')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO assets (
                id, kind, mime_type, byte_size, storage_path, content_hash,
                original_filename, original_url
            ) VALUES (
                'a1', 'pdf', 'application/pdf', 42, 'assets/receipt.pdf', 'sha256:asset',
                'Receipt-2446-0056.pdf', 'https://mail.example/message'
            )",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO asset_links (id, asset_id, record_type, record_id, caption)
             VALUES ('al1', 'a1', 'interaction', 'i1', 'signed invoice attachment')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO asset_texts (asset_id, text, text_source, content_hash)
             VALUES ('a1', 'durable imported receipt text', 'importer', 'sha256:text')",
            [],
        )
        .unwrap();

        for term in ["\"Receipt-2446-0056\"", "signed", "Inbox", "durable"] {
            let id: String = conn
                .query_row(
                    "SELECT s.asset_id
                     FROM assets_fts f
                     JOIN asset_search s ON s.rowid = f.rowid
                     WHERE assets_fts MATCH ?1",
                    [term],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(id, "a1", "asset search should find term: {term}");
        }

        conn.execute(
            "UPDATE asset_links SET caption = 'wire transfer confirmation' WHERE id = 'al1'",
            [],
        )
        .unwrap();
        let updated_link_id: String = conn
            .query_row(
                "SELECT s.asset_id
                 FROM assets_fts f
                 JOIN asset_search s ON s.rowid = f.rowid
                 WHERE assets_fts MATCH 'wire'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(updated_link_id, "a1");

        conn.execute("DELETE FROM assets_fts", []).unwrap();
        conn.execute("INSERT INTO assets_fts(assets_fts) VALUES ('rebuild')", [])
            .unwrap();
        let rebuilt_id: String = conn
            .query_row(
                "SELECT s.asset_id
                 FROM assets_fts f
                 JOIN asset_search s ON s.rowid = f.rowid
                 WHERE assets_fts MATCH 'imported'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(rebuilt_id, "a1");
    }
}
