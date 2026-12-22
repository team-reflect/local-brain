//! SQLite connection setup, `sqlite-vec` extension registration, and open
//! helpers shared by the desktop app and CLI.

use std::ffi::{c_char, c_int};
use std::path::Path;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use rusqlite::ffi::{sqlite3, sqlite3_api_routines};
use rusqlite::{Connection, TransactionBehavior};

use crate::error::{is_locked, SchemaError};
use crate::migrations::migrate;
use crate::paths::{bootstrap_brain_root, BrainPaths};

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

const BUSY_TIMEOUT: Duration = Duration::from_millis(5000);

/// Apply the connection settings the desktop app and CLI must share so they can
/// safely coexist on the same database file: WAL, a busy timeout, and
/// transactions that take the write lock up front. SQLite skips the busy
/// timeout when a transaction that has already read upgrades to writing, so a
/// deferred read-then-write transaction fails at once while another process
/// writes.
fn configure(conn: &mut Connection) -> Result<(), SchemaError> {
    conn.set_transaction_behavior(TransactionBehavior::Immediate);
    conn.busy_timeout(BUSY_TIMEOUT)
        .map_err(|err| SchemaError::Pragma(err.to_string()))?;
    enable_wal(conn).map_err(|err| SchemaError::Pragma(err.to_string()))?;
    conn.execute_batch(
        "PRAGMA foreign_keys = ON;\
         PRAGMA synchronous = NORMAL;",
    )
    .map_err(|err| SchemaError::Pragma(err.to_string()))?;
    Ok(())
}

/// Switch to WAL. Converting a brand-new database needs an exclusive lock that
/// SQLite does not wait for, so wait here while another process converts it.
fn enable_wal(conn: &Connection) -> rusqlite::Result<()> {
    let deadline = Instant::now() + BUSY_TIMEOUT;
    loop {
        match conn.execute_batch("PRAGMA journal_mode = WAL;") {
            Err(err) if is_locked(&err) && Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10));
            }
            result => return result,
        }
    }
}

/// Open (creating if needed) and migrate the durable brain database at `path`.
pub fn open_and_migrate(path: &Path) -> Result<Connection, SchemaError> {
    register_sqlite_vec()?;
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|err| SchemaError::Open(err.to_string()))?;
        }
    }
    let mut conn = Connection::open(path).map_err(|err| SchemaError::Open(err.to_string()))?;
    configure(&mut conn)?;
    migrate(&mut conn)?;
    Ok(conn)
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
