//! SQLite persistence and resilient open/recovery for the cross-brain registry.

use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{
    params, Connection, ErrorCode, OptionalExtension, Transaction, TransactionBehavior,
};

use super::types::{
    derive_name, info_from_record, normalize_root, now_ms, BrainInfo, BrainRecord, DEFAULT_COLOR,
};
use crate::error::{AppError, AppResult};

pub(super) const LEGACY_CLEANUP_META_KEY: &str = "legacy_file_rows_cleaned";

/// Result of opening the on-disk registry resiliently.
pub(super) struct RegistryOpenOutcome {
    pub(super) conn: Connection,
    /// `true` when backed by the on-disk SQLite file; `false` for the
    /// last-resort in-memory fallback.
    pub(super) durable: bool,
    /// Startup diagnostic recorded if recovery or fallback occurred.
    pub(super) diagnostic: Option<String>,
}

enum RegistryOpenError {
    Corrupt(String),
    Other(String),
}

impl RegistryOpenError {
    fn into_app_error(self) -> AppError {
        match self {
            RegistryOpenError::Corrupt(msg) | RegistryOpenError::Other(msg) => AppError::io(msg),
        }
    }
}

fn classify_sqlite_error(err: rusqlite::Error) -> RegistryOpenError {
    match &err {
        rusqlite::Error::SqliteFailure(ffi_err, _)
            if matches!(
                ffi_err.code,
                ErrorCode::NotADatabase | ErrorCode::DatabaseCorrupt
            ) =>
        {
            RegistryOpenError::Corrupt(err.to_string())
        }
        _ => RegistryOpenError::Other(err.to_string()),
    }
}

/// Create the registry tables if missing. Run on every open; the first
/// statement also fails fast when `conn` points at a file that is not a valid
/// SQLite database, which drives the corrupt-file recovery in [`open_resilient`].
pub(super) fn ensure_schema(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;\
         PRAGMA synchronous = NORMAL;\
         CREATE TABLE IF NOT EXISTS brains (\
             path TEXT PRIMARY KEY,\
             name TEXT NOT NULL,\
             color TEXT NOT NULL DEFAULT 'indigo',\
             created_ms INTEGER NOT NULL DEFAULT 0,\
             last_opened_ms INTEGER NOT NULL DEFAULT 0\
         );\
         CREATE TABLE IF NOT EXISTS registry_meta (\
             key TEXT PRIMARY KEY,\
             value TEXT NOT NULL\
         );",
    )
}

fn meta_value(conn: &Connection, key: &str) -> rusqlite::Result<Option<String>> {
    conn.query_row(
        "SELECT value FROM registry_meta WHERE key = ?1",
        [key],
        |row| row.get::<_, String>(0),
    )
    .optional()
}

/// One-time pre-launch cleanup for old registry rows that pointed directly at
/// SQLite files. Guarded by a `registry_meta` flag and wrapped in a transaction
/// so normal launches do zero `Path::is_file()` syscalls. Only paths that
/// actually resolve to files are removed, so a valid folder whose name happens
/// to end in `.sqlite` stays registered.
fn remove_legacy_file_rows(conn: &Connection) -> rusqlite::Result<()> {
    if meta_value(conn, LEGACY_CLEANUP_META_KEY)?.as_deref() == Some("1") {
        return Ok(());
    }

    // Reads before it writes, so take the write lock up front: SQLite skips the
    // busy timeout when a read transaction upgrades.
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    let mut stmt = tx.prepare(
        "SELECT path, name, color, created_ms, last_opened_ms FROM brains \
         ORDER BY last_opened_ms DESC, name ASC",
    )?;
    let records = stmt
        .query_map([], row_to_record)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);

    let mut stale = Vec::new();
    for record in records {
        if Path::new(&record.root_path).is_file() {
            stale.push(record.root_path);
        }
    }

    let active = meta_value(&tx, "active_path")?.filter(|path| Path::new(path).is_file());
    for path in stale {
        tx.execute("DELETE FROM brains WHERE path = ?1", [path])?;
    }
    if active.is_some() {
        tx.execute("DELETE FROM registry_meta WHERE key = 'active_path'", [])?;
    }
    tx.execute(
        "INSERT INTO registry_meta (key, value) VALUES (?1, '1') \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [LEGACY_CLEANUP_META_KEY],
    )?;
    tx.commit()
}

const SQLITE_HEADER_MAGIC: &[u8; 16] = b"SQLite format 3\0";

/// Pre-check an existing non-empty registry file's 16-byte SQLite header before
/// handing it to `rusqlite::Connection::open`.
///
/// Detecting non-SQLite corruption here avoids `sqlite3_close` unlinking
/// sibling `-wal`/`-shm` files on error, so `quarantine_corrupt_registry` can
/// preserve the full corrupt file set together.
fn precheck_sqlite_header(path: &Path) -> Result<(), RegistryOpenError> {
    let mut file = match File::open(path) {
        Ok(file) => file,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(RegistryOpenError::Other(err.to_string())),
    };
    let mut header = [0u8; 16];
    let mut read_total = 0;
    while read_total < header.len() {
        match file.read(&mut header[read_total..]) {
            Ok(0) => break,
            Ok(n) => read_total += n,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(RegistryOpenError::Other(err.to_string())),
        }
    }
    if read_total == 0 {
        // Empty 0-byte file can be initialized cleanly by SQLite.
        return Ok(());
    }
    if read_total < header.len() || &header != SQLITE_HEADER_MAGIC {
        return Err(RegistryOpenError::Corrupt(
            "file is not a database".to_string(),
        ));
    }
    Ok(())
}

fn open_registry_raw(path: &Path) -> Result<Connection, RegistryOpenError> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|err| RegistryOpenError::Other(err.to_string()))?;
        }
    }
    precheck_sqlite_header(path)?;
    let conn = Connection::open(path).map_err(classify_sqlite_error)?;
    conn.busy_timeout(Duration::from_millis(5000))
        .map_err(classify_sqlite_error)?;
    ensure_schema(&conn).map_err(classify_sqlite_error)?;
    remove_legacy_file_rows(&conn).map_err(classify_sqlite_error)?;
    Ok(conn)
}

/// Open (creating if needed) the registry database at `path` with the shared
/// WAL + busy-timeout settings, and ensure its schema.
#[cfg_attr(not(test), allow(dead_code))]
pub(super) fn open_registry(path: &Path) -> AppResult<Connection> {
    open_registry_raw(path).map_err(RegistryOpenError::into_app_error)
}

/// An always-usable in-memory registry — the last-resort fallback so the app can
/// still start (with an empty catalogue) even if no on-disk registry can open.
pub(super) fn open_memory_registry() -> Connection {
    let conn = Connection::open_in_memory().expect("an in-memory SQLite database must open");
    ensure_schema(&conn).expect("the in-memory registry schema must apply");
    conn
}

fn path_with_suffix(base: &Path, suffix: &str) -> PathBuf {
    let mut os = OsString::from(base.as_os_str());
    os.push(suffix);
    PathBuf::from(os)
}

/// Choose a unique quarantine suffix so we never overwrite an earlier corrupt
/// backup (including its `-wal` and `-shm` sidecars).
fn unique_quarantine_tag(path: &Path) -> String {
    let ts = now_ms();
    for attempt in 0u64..10_000 {
        let tag = if attempt == 0 {
            format!(".corrupt-{ts}")
        } else {
            format!(".corrupt-{ts}-{attempt}")
        };
        let main = path_with_suffix(path, &tag);
        let wal = path_with_suffix(&main, "-wal");
        let shm = path_with_suffix(&main, "-shm");
        if !main.exists() && !wal.exists() && !shm.exists() {
            return tag;
        }
    }
    format!(".corrupt-{ts}-{}", std::process::id())
}

fn rename_if_present(src: &Path, dst: &Path) -> io::Result<()> {
    match fs::rename(src, dst) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

/// Move a corrupt registry database and its `-wal` / `-shm` sidecar files aside
/// under a unique timestamped suffix so a freshly opened registry never replays
/// stale WAL frames or clobbers a prior backup.
fn quarantine_corrupt_registry(path: &Path) -> io::Result<PathBuf> {
    let tag = unique_quarantine_tag(path);
    let backup_main = path_with_suffix(path, &tag);
    let src_wal = path_with_suffix(path, "-wal");
    let src_shm = path_with_suffix(path, "-shm");
    let dst_wal = path_with_suffix(&backup_main, "-wal");
    let dst_shm = path_with_suffix(&backup_main, "-shm");

    rename_if_present(path, &backup_main)?;
    rename_if_present(&src_wal, &dst_wal)?;
    rename_if_present(&src_shm, &dst_shm)?;
    Ok(backup_main)
}

/// Open the registry resiliently:
///
/// - A corrupt or non-SQLite file (and its `-wal`/`-shm` sidecars) is moved
///   aside with a unique timestamped suffix and recreated empty, recording and
///   logging a startup diagnostic.
/// - A transient or permission/IO error (such as `SQLITE_BUSY` or an unwritable
///   directory) does **not** discard or rename the user's existing registry; it
///   falls back to a non-durable in-memory catalogue and logs a diagnostic.
pub(super) fn open_resilient(path: &Path) -> RegistryOpenOutcome {
    match open_registry_raw(path) {
        Ok(conn) => RegistryOpenOutcome {
            conn,
            durable: true,
            diagnostic: None,
        },
        Err(RegistryOpenError::Corrupt(reason)) => {
            let backup_note = match quarantine_corrupt_registry(path) {
                Ok(backup) => format!("moved corrupt registry aside to {}", backup.display()),
                Err(err) => format!("failed to quarantine corrupt registry: {err}"),
            };
            match open_registry_raw(path) {
                Ok(conn) => {
                    let diagnostic = format!(
                        "Brain registry at {} was corrupt ({reason}); {backup_note} and recreated an empty registry. Your brain folders were not changed; open them again to add them back to the list.",
                        path.display()
                    );
                    eprintln!("{diagnostic}");
                    RegistryOpenOutcome {
                        conn,
                        durable: true,
                        diagnostic: Some(diagnostic),
                    }
                }
                Err(retry_err) => {
                    let diagnostic = format!(
                        "Brain registry at {} was corrupt ({reason}); {backup_note}, and recreating it failed ({}); running temporary in-memory registry.",
                        path.display(),
                        retry_err.into_app_error()
                    );
                    eprintln!("{diagnostic}");
                    RegistryOpenOutcome {
                        conn: open_memory_registry(),
                        durable: false,
                        diagnostic: Some(diagnostic),
                    }
                }
            }
        }
        Err(RegistryOpenError::Other(reason)) => {
            let diagnostic = format!(
                "Could not open brain registry at {} ({reason}); preserved existing file on disk and started a temporary in-memory registry.",
                path.display()
            );
            eprintln!("{diagnostic}");
            RegistryOpenOutcome {
                conn: open_memory_registry(),
                durable: false,
                diagnostic: Some(diagnostic),
            }
        }
    }
}

/// The active brain path recorded in `registry_meta`, if any.
pub(super) fn active_path(conn: &Connection) -> AppResult<Option<String>> {
    meta_value(conn, "active_path").map_err(AppError::from)
}

/// Record `path` as the active brain.
pub(super) fn set_active_path(conn: &Connection, path: &str) -> AppResult<()> {
    conn.execute(
        "INSERT INTO registry_meta (key, value) VALUES ('active_path', ?1)\
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [path],
    )?;
    Ok(())
}

/// One brain record by path.
pub(super) fn find(conn: &Connection, path: &str) -> AppResult<Option<BrainRecord>> {
    conn.query_row(
        "SELECT path, name, color, created_ms, last_opened_ms FROM brains WHERE path = ?1",
        [path],
        row_to_record,
    )
    .optional()
    .map_err(AppError::from)
}

/// Every catalogued brain, newest-opened first.
pub(super) fn all_records(conn: &Connection) -> AppResult<Vec<BrainRecord>> {
    let mut stmt = conn.prepare(
        "SELECT path, name, color, created_ms, last_opened_ms FROM brains \
         ORDER BY last_opened_ms DESC, name ASC",
    )?;
    let rows = stmt.query_map([], row_to_record)?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(AppError::from)
}

fn row_to_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<BrainRecord> {
    Ok(BrainRecord {
        root_path: row.get(0)?,
        name: row.get(1)?,
        color: row.get(2)?,
        created_ms: u64::try_from(row.get::<_, i64>(3)?).unwrap_or(0),
        last_opened_ms: u64::try_from(row.get::<_, i64>(4)?).unwrap_or(0),
    })
}

/// Insert (or refresh) the record for `path` and mark it active in one SQLite
/// transaction so the catalogue and `active_path` pointer can never disagree.
pub(super) fn mark_opened(conn: &Connection, root_path: &str, name: Option<&str>) -> AppResult<()> {
    let key = normalize_root(root_path);
    let now = i64::try_from(now_ms()).unwrap_or(i64::MAX);
    let provided = name
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string);
    let name_provided = provided.is_some();
    let name_value = provided.unwrap_or_else(|| derive_name(Path::new(&key)));
    // One transaction over both writes: callers hold the registry mutex, so
    // there is no concurrent transaction on this connection.
    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO brains (path, name, color, created_ms, last_opened_ms)
         VALUES (?1, ?2, ?3, ?4, ?4)
         ON CONFLICT(path) DO UPDATE SET
             last_opened_ms = excluded.last_opened_ms,
             name = CASE WHEN ?5 THEN excluded.name ELSE brains.name END",
        params![key, name_value, DEFAULT_COLOR, now, name_provided],
    )?;
    set_active_path(&tx, &key)?;
    tx.commit().map_err(AppError::from)
}

/// Ensure a catalogue row exists for the live active brain so a metadata edit
/// (rename / color) can target it even when the active brain was synthesized.
pub(super) fn ensure_catalogued(conn: &Connection, key: &str) -> AppResult<()> {
    let now = i64::try_from(now_ms()).unwrap_or(i64::MAX);
    let name = derive_name(Path::new(key));
    conn.execute(
        "INSERT INTO brains (path, name, color, created_ms, last_opened_ms)
         VALUES (?1, ?2, ?3, ?4, ?4)
         ON CONFLICT(path) DO NOTHING",
        params![key, name, DEFAULT_COLOR, now],
    )?;
    Ok(())
}

/// Catalogued brains as [`BrainInfo`], newest-opened first, active flag set.
pub(super) fn infos(
    conn: &Connection,
    live_active: Option<&Path>,
    active_schema_version: Option<i64>,
) -> AppResult<Vec<BrainInfo>> {
    let active = live_active
        .map(|path| path.display().to_string())
        .unwrap_or_default();
    let records = all_records(conn)?;
    Ok(records
        .into_iter()
        .map(|record| info_from_record(record, &active, active_schema_version))
        .collect())
}

pub(super) fn delete_brain_record(
    conn: &Connection,
    key: &str,
    root_path: &str,
    replacement_active_path: Option<&str>,
    allow_missing: bool,
    clear_recorded_active: bool,
) -> AppResult<()> {
    let tx = conn.unchecked_transaction()?;
    let affected = tx.execute("DELETE FROM brains WHERE path = ?1", [&key])?;
    if affected == 0 && !allow_missing {
        return Err(AppError::not_found(format!(
            "no brain registered at {root_path}"
        )));
    }
    if clear_recorded_active {
        tx.execute("DELETE FROM registry_meta WHERE key = 'active_path'", [])?;
    } else if active_path(&tx)?.as_deref() == Some(key) {
        match replacement_active_path {
            Some(live) => set_active_path(&tx, live)?,
            None => {
                tx.execute("DELETE FROM registry_meta WHERE key = 'active_path'", [])?;
            }
        }
    }
    tx.commit().map_err(AppError::from)
}
