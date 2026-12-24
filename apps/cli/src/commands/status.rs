//! Environment and database inspection commands: `brain path`, `brain status`,
//! and `brain doctor`.

use serde_json::json;

use crate::db::{self, StoragePaths};
use crate::error::CliError;
use crate::output::{diag, print_json};

/// `brain path` — print the resolved database path (or JSON storage paths).
pub fn path(storage: &StoragePaths, json: bool) -> Result<(), CliError> {
    if json {
        print_json(&storage.to_json())
    } else {
        println!("{}", storage.database_path.display());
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
        let mut value = storage.to_json();
        value["exists"] = json!(exists);
        value["schemaVersion"] = json!(version);
        print_json(&value)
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
        let mut value = storage.to_json();
        value["dbExists"] = json!(exists);
        value["dbOk"] = json!(ok);
        value["schemaVersion"] = json!(schema_version);
        value["expectedSchemaVersion"] = json!(brain_schema::LATEST_SCHEMA_VERSION);
        print_json(&value)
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
