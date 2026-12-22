use std::io::Write;
pub use std::path::Path;
pub use std::process::{Command, Output, Stdio};

pub use brain_schema::{sha256_hex, LATEST_SCHEMA_VERSION};
pub use rusqlite::Connection;
pub use serde_json::Value;
pub use tempfile::TempDir;

pub const BIN: &str = env!("CARGO_BIN_EXE_brain");

/// The built CLI, isolated from any brain selected in the caller's environment.
fn brain() -> Command {
    let mut command = Command::new(BIN);
    command.env_remove("BRAIN_DB").env_remove("BRAIN_ROOT");
    command
}

/// Assert the command succeeded and parse its stdout as JSON.
fn expect_json(out: Output, args: &[&str]) -> Value {
    assert!(
        out.status.success(),
        "command {args:?} failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    serde_json::from_slice(&out.stdout).unwrap_or_else(|e| {
        panic!(
            "stdout for {args:?} was not JSON ({e}): {}",
            String::from_utf8_lossy(&out.stdout)
        )
    })
}

pub fn run(db: &Path, args: &[&str]) -> Output {
    brain()
        .arg("--db")
        .arg(db)
        .args(args)
        .output()
        .expect("failed to run brain")
}

pub fn run_with_brain(root: &Path, args: &[&str]) -> Output {
    brain()
        .arg("--brain")
        .arg(root)
        .args(args)
        .output()
        .expect("failed to run brain")
}

pub fn run_with_brain_stdin(root: &Path, args: &[&str], stdin: &str) -> Output {
    let mut child = brain()
        .arg("--brain")
        .arg(root)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("failed to run brain");
    child
        .stdin
        .as_mut()
        .unwrap()
        .write_all(stdin.as_bytes())
        .expect("failed to write stdin");
    child.wait_with_output().expect("failed to wait for brain")
}

pub fn run_json(db: &Path, args: &[&str]) -> Value {
    expect_json(run(db, args), args)
}

pub fn run_brain_json(root: &Path, args: &[&str]) -> Value {
    expect_json(run_with_brain(root, args), args)
}

pub fn run_brain_json_stdin(root: &Path, args: &[&str], stdin: &str) -> Value {
    expect_json(run_with_brain_stdin(root, args, stdin), args)
}

pub fn db_path(dir: &TempDir) -> std::path::PathBuf {
    dir.path().join("brain.sqlite")
}

pub fn seeded_interaction(db: &Path, text: &str) -> Value {
    run_json(
        db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Source email",
            "--text",
            text,
        ],
    )
}
