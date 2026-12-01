//! Environment and database inspection commands: `brain path`, `brain status`,
//! and `brain doctor`.

use serde_json::json;

use crate::db::{self, StoragePaths};
use crate::error::CliError;
use crate::output::{diag, print_json};

/// `brain path` — print the resolved database path (or JSON storage paths).
pub fn path(storage: &StoragePaths, json: bool) -> Result<(), CliError> {
    let db_path = &storage.database_path;
    if json {
        print_json(&json!({
            "brainRoot": storage.root_path.as_ref().map(|path| path.display().to_string()),
            "dbPath": db_path.display().to_string(),
            "assetsPath": storage.assets_path.as_ref().map(|path| path.display().to_string()),
        }))
    } else {
        println!("{}", db_path.display());
        Ok(())
    }
}

/// `brain status` — print the resolved database path and schema version.
pub fn status(storage: &StoragePaths, json: bool) -> Result<(), CliError> {
    let db_path = &storage.database_path;
    let exists = db_path.is_file();
    let conn = db::open(db_path)?;
    let version = db::schema_version(&conn)?;
    if json {
        print_json(&json!({
            "brainRoot": storage.root_path.as_ref().map(|path| path.display().to_string()),
            "dbPath": db_path.display().to_string(),
            "assetsPath": storage.assets_path.as_ref().map(|path| path.display().to_string()),
            "exists": exists,
            "schemaVersion": version,
        }))
    } else {
        diag(&format!("database: {}", db_path.display()));
        println!("ok schema v{version}");
        Ok(())
    }
}

/// `brain doctor` — environment and database health.
pub fn doctor(storage: &StoragePaths, json: bool) -> Result<(), CliError> {
    let db_path = &storage.database_path;
    let exists = db_path.is_file();
    let (schema_version, ok) = match db::open(db_path) {
        Ok(conn) => (db::schema_version(&conn).unwrap_or(-1), true),
        Err(_) => (-1, false),
    };
    if json {
        print_json(&json!({
            "brainRoot": storage.root_path.as_ref().map(|path| path.display().to_string()),
            "dbPath": db_path.display().to_string(),
            "assetsPath": storage.assets_path.as_ref().map(|path| path.display().to_string()),
            "dbExists": exists,
            "dbOk": ok,
            "schemaVersion": schema_version,
            "expectedSchemaVersion": brain_schema::LATEST_SCHEMA_VERSION,
        }))
    } else {
        diag(&format!(
            "database: {} ({})",
            db_path.display(),
            if exists { "exists" } else { "absent" }
        ));
        println!(
            "schema: v{schema_version} (expected v{})",
            brain_schema::LATEST_SCHEMA_VERSION
        );
        Ok(())
    }
}
