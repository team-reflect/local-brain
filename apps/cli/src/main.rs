//! The `brain` CLI — the supported agent interface to a Local Brain database.
//!
//! It opens the SQLite file directly via the shared `brain-schema` crate (no
//! Tauri IPC), so it runs with the desktop app closed and always at the same
//! migration version. Conventions: **data on stdout, diagnostics on stderr**,
//! `--json` for stable camelCase machine output, and typed exit codes (see
//! `error::CliError`).

// First, because its `println!` applies to the modules after it.
#[macro_use]
mod output;

mod cli;
mod commands;
mod db;
mod error;
mod id;
mod text;

use std::process::ExitCode;

use clap::Parser;
use serde_json::json;

use output::diag;

fn main() -> ExitCode {
    // ggml registers every Metal buffer in a residency set and asserts at exit
    // that none is left, but the embedding model lives for the whole process.
    // Must run before any other thread starts.
    #[cfg(target_os = "macos")]
    std::env::set_var("GGML_METAL_NO_RESIDENCY", "1");

    let parsed = cli::Cli::parse();
    let json = parsed.json;
    match cli::run(parsed) {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            if json {
                let mut error = json!({
                    "kind": err.kind(),
                    "message": err.to_string(),
                    "exitCode": err.exit_code(),
                });
                if let Some(existing_record_id) = err.existing_record_id() {
                    error["existingRecordId"] = json!(existing_record_id);
                }
                if let Some(conflicting_fields) = err.conflicting_fields() {
                    error["conflictingFields"] = json!(conflicting_fields);
                }
                eprintln!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "ok": false,
                        "error": error,
                    }))
                    .unwrap_or_else(|_| err.to_string())
                );
            } else {
                diag(&err.to_string());
            }
            ExitCode::from(err.exit_code())
        }
    }
}
