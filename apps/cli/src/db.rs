//! Database resolution and opening for the CLI. The CLI opens the SQLite file
//! directly (no Tauri IPC) via the shared `brain-schema` crate, so it runs with
//! the desktop app closed and always at the same migration version. WAL + a busy
//! timeout (set by `open_and_migrate`) let it tolerate a concurrent desktop
//! writer.

use std::path::{Path, PathBuf};

use rusqlite::functions::FunctionFlags;
use rusqlite::{Connection, TransactionBehavior};

use crate::commands::add::text::normalize_phone;
use crate::error::CliError;

#[derive(Debug, Clone)]
pub struct StoragePaths {
    pub root_path: Option<PathBuf>,
    pub database_path: PathBuf,
    pub assets_path: Option<PathBuf>,
}

/// Resolve storage paths: `--db` wins as an exact-file override, then `--brain`
/// / `$BRAIN_ROOT` derive the standard folder layout, then the advanced
/// `$BRAIN_DB` exact-file override remains available for dev and diagnostics.
pub fn resolve_storage(
    brain_flag: Option<&Path>,
    db_flag: Option<&Path>,
) -> Result<StoragePaths, CliError> {
    if let Some(path) = db_flag {
        return Ok(StoragePaths {
            root_path: None,
            database_path: path.to_path_buf(),
            assets_path: None,
        });
    }

    if let Some(root) = brain_flag
        .map(Path::to_path_buf)
        .or_else(brain_schema::resolve_brain_root)
    {
        let paths = brain_schema::bootstrap_brain_root(&root)?;
        return Ok(StoragePaths {
            root_path: Some(paths.root_path),
            database_path: paths.database_path,
            assets_path: Some(paths.assets_path),
        });
    }

    let database_path = brain_schema::resolve_db_path().ok_or_else(|| {
        CliError::NoDatabase(
            "no brain selected; pass --brain <dir>, set BRAIN_ROOT, pass --db <path>, or set BRAIN_DB"
                .to_string(),
        )
    })?;
    Ok(StoragePaths {
        root_path: None,
        database_path,
        assets_path: None,
    })
}

/// Resolve storage for `brain mcp`: tries `--db` -> `--brain` / `$BRAIN_ROOT` ->
/// `$BRAIN_DB`, then falls back to `~/.agents/skills/brain/brains.json` (preferring
/// the entry with `"isActive": true`, otherwise the first entry).
pub fn resolve_storage_with_manifest_fallback(
    brain_flag: Option<&Path>,
    db_flag: Option<&Path>,
) -> Result<StoragePaths, CliError> {
    match resolve_storage(brain_flag, db_flag) {
        Ok(paths) => Ok(paths),
        Err(CliError::NoDatabase(_)) => {
            if let Some(root) = resolve_active_brain_from_manifest() {
                let paths = brain_schema::bootstrap_brain_root(&root)?;
                return Ok(StoragePaths {
                    root_path: Some(paths.root_path),
                    database_path: paths.database_path,
                    assets_path: Some(paths.assets_path),
                });
            }
            Err(CliError::NoDatabase(
                "no brain selected; pass --brain <dir>, set BRAIN_ROOT, or configure ~/.agents/skills/brain/brains.json"
                    .to_string(),
            ))
        }
        Err(err) => Err(err),
    }
}

fn resolve_active_brain_from_manifest() -> Option<PathBuf> {
    let manifest_path = std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty())
        .map(|home| brain_schema::brains_manifest_path_for_home(&home))
        .or_else(brain_schema::brains_manifest_path)?;
    brain_schema::read_brains_manifest(&manifest_path)
        .ok()?
        .active_root_path()
}

/// Open + migrate the database at `path`. Creates the file/parent dir if needed.
pub fn open(path: &Path) -> Result<Connection, CliError> {
    let mut conn = brain_schema::open_and_migrate(path)?;
    register_sql_functions(&conn)?;
    // Most writes look a record up before changing it. A deferred transaction
    // would take a read snapshot first, and SQLite refuses to upgrade that to a
    // write without consulting the busy timeout, so one brief desktop write
    // failed the command with "database is locked".
    conn.set_transaction_behavior(TransactionBehavior::Immediate);
    Ok(conn)
}

/// Register CLI-side SQL helper functions on the connection. `normalize_phone`
/// mirrors the Rust [`normalize_phone`] exactly, so ownership/dedup checks can
/// normalize the denormalized `people.primary_phone` column (which has no stored
/// normalized form) without drifting from the handle table's `normalized_phone`.
///
/// `lower` replaces SQLite's ASCII-only version so a column folds the same way
/// as a needle lowercased in Rust: "Élodie" must match "élodie". No index,
/// trigger, or generated column in the schema uses `lower`.
fn register_sql_functions(conn: &Connection) -> Result<(), CliError> {
    conn.create_scalar_function(
        "normalize_phone",
        1,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        |ctx| {
            let raw = ctx.get::<Option<String>>(0)?;
            Ok(normalize_phone(raw.as_deref()))
        },
    )?;
    conn.create_scalar_function(
        "lower",
        1,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        |ctx| {
            let raw = ctx.get::<Option<String>>(0)?;
            Ok(raw.map(|value| value.to_lowercase()))
        },
    )?;
    Ok(())
}

/// Open a database that must already exist (read commands). Errors clearly when
/// there is no brain database rather than silently creating an empty one.
pub fn open_existing(path: &Path) -> Result<Connection, CliError> {
    if !path.is_file() {
        return Err(CliError::NoDatabase(format!(
            "no brain database at {} (run `brain add …` or open the app to create one)",
            path.display()
        )));
    }
    open(path)
}

/// The live schema version (`PRAGMA user_version`), via the shared helper.
pub fn schema_version(conn: &Connection) -> Result<i64, CliError> {
    Ok(brain_schema::schema_version(conn)?)
}
