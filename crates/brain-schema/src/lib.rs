//! Durable SQLite schema, open/migrate helpers, and shared filesystem/manifest
//! primitives for Local Brain.
//!
//! Shared by the desktop app and the `brain` CLI so the writer and reader can
//! never skew on schema, SQLite version, or `brains.json` manifest format.
//!
//! Unlike Reflect Open's index (a disposable projection of markdown), this
//! database is durable user data. Only derived tables (content chunks, FTS,
//! vectors) are rebuildable; the product tables are the source of truth.

mod connection;
mod error;
mod fs_util;
mod manifest;
mod migrations;
mod paths;

pub use connection::{open_and_migrate, open_brain_root, open_in_memory, register_sqlite_vec};
pub use error::SchemaError;
pub use fs_util::{
    atomic_write_bytes, sha256_hex, sha256_hex_reader, validate_contained_relative_path,
};
pub use manifest::{
    brains_manifest_path, brains_manifest_path_for_home, read_brains_manifest,
    write_brains_manifest_atomic, BrainsManifest, BrainsManifestEntry, BRAINS_MANIFEST_VERSION,
};
pub use migrations::{
    migrate, migrate_to_version, schema_version, validate_migrations, EMBEDDING_DIMS,
    LATEST_SCHEMA_VERSION,
};
pub use paths::{
    app_data_dir, bootstrap_brain_root, resolve_brain_root, resolve_brain_root_from_env,
    resolve_db_path, resolve_db_path_from_env, BrainPaths, ASSETS_DIRNAME, BRAIN_DB_FILENAME,
    SUPPORT_DIRNAME,
};
