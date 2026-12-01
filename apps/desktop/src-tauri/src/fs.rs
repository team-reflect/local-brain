//! Safe file-read primitives for ingestion (Plan 04b).
//!
//! These commands let the user import readable text from disk without exposing
//! arbitrary filesystem access:
//!
//! - [`read_text_file`] reads ONE user-selected text/markdown file: it
//!   canonicalizes the path, enforces a size cap via bounded reads (no
//!   stat-then-read TOCTOU), and requires valid UTF-8, returning clear errors
//!   otherwise.
//! - [`read_text_folder`] scans a chosen directory for supported text-like
//!   files, skipping hidden/unsupported/oversized/binary/unreadable files and
//!   anything that resolves (via a symlink) outside the chosen root, bounding
//!   file count, total bytes, and recursion depth, and preventing symlink loops.
//!
//! The returned `content_hash` is SHA-256 over the file's raw UTF-8 bytes; it is
//! used to flag duplicate files *within a folder scan*. The authoritative
//! cross-record dedupe hash is computed at ingest time (Plan 04a) over the
//! *normalized* text, so a pasted note and an imported file still converge.

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use brain_schema::sha256_hex;
use serde::Serialize;

use crate::error::{AppError, AppResult};

/// Per-file import ceiling. Text/markdown notes are tiny; this guards against
/// accidentally slurping a huge file into SQLite as a "document".
const MAX_FILE_BYTES: u64 = 5 * 1024 * 1024;

/// Maximum number of imported files returned from one folder scan.
const MAX_SCAN_FILES: usize = 2_000;

/// Maximum total UTF-8 bytes returned across all files in one folder scan.
const MAX_SCAN_TOTAL_BYTES: u64 = 100 * 1024 * 1024;

/// Maximum subdirectory depth traversed during a folder scan (root is depth 0).
const MAX_SCAN_DEPTH: usize = 32;

/// A successfully read text file, ready to be ingested as a document/interaction.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileImport {
    /// The canonical absolute path read from.
    pub path: String,
    /// The file's UTF-8 contents (not yet normalized — ingest does that).
    pub contents: String,
    /// SHA-256 (hex) of the raw UTF-8 bytes; used for intra-scan dedupe.
    pub content_hash: String,
    pub byte_len: u64,
    /// `"text"` or `"markdown"`.
    pub kind: String,
}

/// A file the folder scan declined to import, with a machine-readable reason.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedFile {
    pub path: String,
    /// One of: hidden, unsupported, oversized, binary, unreadable, traversal, duplicate.
    pub reason: String,
}

/// The result of scanning a folder for importable text files.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderScan {
    pub root: String,
    pub files: Vec<FileImport>,
    pub skipped: Vec<SkippedFile>,
    pub imported_count: usize,
    pub skipped_count: usize,
}

enum SkipReason {
    Unsupported,
    Oversized,
    Binary,
    Unreadable,
}

impl SkipReason {
    fn as_str(&self) -> &'static str {
        match self {
            SkipReason::Unsupported => "unsupported",
            SkipReason::Oversized => "oversized",
            SkipReason::Binary => "binary",
            SkipReason::Unreadable => "unreadable",
        }
    }
}

/// Map a supported extension to its document kind; `None` means unsupported.
fn kind_for(path: &Path) -> Option<&'static str> {
    match path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .as_deref()
    {
        Some("md" | "markdown") => Some("markdown"),
        Some("txt" | "text") => Some("text"),
        _ => None,
    }
}

/// Read and validate one already-canonical regular file using a bounded read
/// (`File::open` + `.take(MAX_FILE_BYTES + 1)`) so there is no stat/read TOCTOU.
/// Returns a typed [`SkipReason`] so the folder scan can record it.
fn classify(canonical: &Path) -> Result<FileImport, SkipReason> {
    let Some(kind) = kind_for(canonical) else {
        return Err(SkipReason::Unsupported);
    };
    let file = File::open(canonical).map_err(|_| SkipReason::Unreadable)?;
    let mut bytes = Vec::new();
    file.take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| SkipReason::Unreadable)?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err(SkipReason::Oversized);
    }
    let byte_len = bytes.len() as u64;
    let contents = String::from_utf8(bytes).map_err(|_| SkipReason::Binary)?;
    let content_hash = sha256_hex(contents.as_bytes());
    Ok(FileImport {
        path: canonical.display().to_string(),
        content_hash,
        byte_len,
        kind: kind.to_string(),
        contents,
    })
}

/// Canonicalize a path, translating "not found" into a typed [`AppError`].
fn canonicalize(path: &str) -> AppResult<PathBuf> {
    Path::new(path).canonicalize().map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            AppError::not_found(format!("no such file or directory: {path}"))
        } else {
            AppError::io(format!("could not resolve path {path}: {err}"))
        }
    })
}

/// Read one user-selected text/markdown file into memory. Pure core of the
/// `read_text_file` command (no Tauri types) so it is unit-testable.
pub fn read_one(path: &str) -> AppResult<FileImport> {
    let canonical = canonicalize(path)?;
    if !canonical.is_file() {
        return Err(AppError::parse(format!("not a regular file: {path}")));
    }
    classify(&canonical).map_err(|reason| match reason {
        SkipReason::Oversized => AppError::parse(format!(
            "file exceeds the {MAX_FILE_BYTES}-byte import limit: {path}"
        )),
        SkipReason::Binary => AppError::parse(format!("file is not valid UTF-8 text: {path}")),
        SkipReason::Unsupported => AppError::parse(format!(
            "unsupported file type (expected .txt or .md): {path}"
        )),
        SkipReason::Unreadable => AppError::io(format!("could not read file: {path}")),
    })
}

/// Scan a folder (recursively) for importable text files. Pure core of the
/// `read_text_folder` command.
pub fn scan(root: &str) -> AppResult<FolderScan> {
    scan_with_limits(root, MAX_SCAN_FILES, MAX_SCAN_TOTAL_BYTES, MAX_SCAN_DEPTH)
}

fn scan_with_limits(
    root: &str,
    max_files: usize,
    max_total_bytes: u64,
    max_depth: usize,
) -> AppResult<FolderScan> {
    let root_canonical = canonicalize(root)?;
    if !root_canonical.is_dir() {
        return Err(AppError::parse(format!("not a directory: {root}")));
    }

    let mut files: Vec<FileImport> = Vec::new();
    let mut skipped: Vec<SkippedFile> = Vec::new();
    let mut seen_hashes: HashSet<String> = HashSet::new();
    let mut visited_dirs: HashSet<PathBuf> = HashSet::new();
    visited_dirs.insert(root_canonical.clone());
    let mut total_bytes: u64 = 0;
    let mut stack: Vec<(PathBuf, usize)> = vec![(root_canonical.clone(), 0)];

    let skip = |path: &Path, reason: &str, out: &mut Vec<SkippedFile>| {
        out.push(SkippedFile {
            path: path.display().to_string(),
            reason: reason.to_string(),
        });
    };

    while let Some((dir, depth)) = stack.pop() {
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(err) if depth == 0 => {
                return Err(AppError::io(format!(
                    "could not read directory {}: {err}",
                    dir.display()
                )));
            }
            Err(_) => {
                skip(&dir, "unreadable", &mut skipped);
                continue;
            }
        };

        for entry_result in entries {
            let Ok(entry) = entry_result else {
                skip(&dir, "unreadable", &mut skipped);
                continue;
            };
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();

            // Skip dotfiles and dot-directories outright.
            if name.starts_with('.') {
                skip(&path, "hidden", &mut skipped);
                continue;
            }

            let Ok(file_type) = entry.file_type() else {
                skip(&path, "unreadable", &mut skipped);
                continue;
            };

            let canonical = if file_type.is_symlink() {
                // `entry.file_type()` uses lstat, so symlinks must be handled
                // explicitly to classify outside-root targets as `"traversal"`,
                // broken/cyclic symlinks as `"unreadable"`, and valid in-root
                // targets by their resolved type.
                match path.canonicalize() {
                    Ok(canonical) => {
                        if !canonical.starts_with(&root_canonical) {
                            skip(&path, "traversal", &mut skipped);
                            continue;
                        }
                        canonical
                    }
                    Err(_) => {
                        skip(&path, "unreadable", &mut skipped);
                        continue;
                    }
                }
            } else if file_type.is_dir() || file_type.is_file() {
                match path.canonicalize() {
                    Ok(canonical) => {
                        if !canonical.starts_with(&root_canonical) {
                            skip(&path, "traversal", &mut skipped);
                            continue;
                        }
                        canonical
                    }
                    Err(_) => {
                        skip(&path, "unreadable", &mut skipped);
                        continue;
                    }
                }
            } else {
                skip(&path, "unsupported", &mut skipped);
                continue;
            };

            if canonical.is_dir() {
                if depth >= max_depth {
                    skip(&path, "oversized", &mut skipped);
                } else if !visited_dirs.insert(canonical.clone()) {
                    skip(&path, "duplicate", &mut skipped);
                } else {
                    stack.push((canonical, depth + 1));
                }
                continue;
            }

            if !canonical.is_file() {
                skip(&path, "unsupported", &mut skipped);
                continue;
            }

            if files.len() >= max_files {
                skip(&canonical, "oversized", &mut skipped);
                continue;
            }

            match classify(&canonical) {
                Ok(file) => {
                    if seen_hashes.contains(&file.content_hash) {
                        skip(&canonical, "duplicate", &mut skipped);
                    } else if total_bytes.saturating_add(file.byte_len) > max_total_bytes {
                        skip(&canonical, "oversized", &mut skipped);
                    } else {
                        total_bytes = total_bytes.saturating_add(file.byte_len);
                        seen_hashes.insert(file.content_hash.clone());
                        files.push(file);
                    }
                }
                Err(reason) => skip(&canonical, reason.as_str(), &mut skipped),
            }
        }
    }

    Ok(FolderScan {
        root: root_canonical.display().to_string(),
        imported_count: files.len(),
        skipped_count: skipped.len(),
        files,
        skipped,
    })
}

/// Read one user-selected text/markdown file.
#[tauri::command]
pub async fn read_text_file(path: String) -> AppResult<FileImport> {
    tauri::async_runtime::spawn_blocking(move || read_one(&path))
        .await
        .map_err(|err| AppError::io(format!("file read task panicked: {err}")))?
}

/// Scan a user-selected folder for importable text/markdown files.
#[tauri::command]
pub async fn read_text_folder(path: String) -> AppResult<FolderScan> {
    tauri::async_runtime::spawn_blocking(move || scan(&path))
        .await
        .map_err(|err| AppError::io(format!("folder scan task panicked: {err}")))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{self, File};
    use std::io::Write;
    use tempfile::tempdir;

    fn write(dir: &Path, name: &str, contents: &[u8]) -> PathBuf {
        let path = dir.join(name);
        let mut file = File::create(&path).unwrap();
        file.write_all(contents).unwrap();
        path
    }

    #[test]
    fn reads_a_text_file_and_hashes_it() {
        let dir = tempdir().unwrap();
        let path = write(dir.path(), "note.md", b"# Title\n\nBody.");
        let import = read_one(path.to_str().unwrap()).unwrap();
        assert_eq!(import.kind, "markdown");
        assert_eq!(import.contents, "# Title\n\nBody.");
        assert_eq!(import.content_hash.len(), 64);
        assert_eq!(import.byte_len, 14);
    }

    #[test]
    fn rejects_unsupported_and_missing_and_binary() {
        let dir = tempdir().unwrap();
        let bin = write(dir.path(), "app.bin", &[0xff, 0xfe, 0x00, 0x01]);
        // Wrong extension is rejected before we even read.
        assert!(read_one(bin.to_str().unwrap()).is_err());

        // A .txt with invalid UTF-8 is rejected as not-text.
        let bad = write(dir.path(), "bad.txt", &[0xff, 0xfe, 0x00]);
        let err = read_one(bad.to_str().unwrap()).unwrap_err();
        assert!(matches!(err, AppError::Parse { .. }));

        let missing = dir.path().join("nope.txt");
        let err = read_one(missing.to_str().unwrap()).unwrap_err();
        assert!(matches!(err, AppError::NotFound { .. }));
    }

    #[test]
    fn rejects_oversized_file_via_bounded_read() {
        let dir = tempdir().unwrap();
        let big = vec![b'a'; (MAX_FILE_BYTES + 1) as usize];
        let path = write(dir.path(), "huge.txt", &big);
        let err = read_one(path.to_str().unwrap()).unwrap_err();
        assert!(matches!(err, AppError::Parse { .. }));
    }

    #[test]
    fn scans_a_folder_skipping_hidden_unsupported_and_duplicates() {
        let dir = tempdir().unwrap();
        write(dir.path(), "a.txt", b"alpha");
        write(dir.path(), "b.md", b"beta");
        write(dir.path(), "dup.txt", b"alpha"); // same content as a.txt
        write(dir.path(), ".secret", b"hidden");
        write(dir.path(), "image.png", b"not text");
        // A nested directory is walked recursively.
        let nested = dir.path().join("sub");
        fs::create_dir(&nested).unwrap();
        write(&nested, "c.txt", b"gamma");

        let scan = scan(dir.path().to_str().unwrap()).unwrap();
        assert_eq!(scan.imported_count, 3, "a.txt, b.md, sub/c.txt");
        let reasons: HashSet<&str> = scan.skipped.iter().map(|s| s.reason.as_str()).collect();
        assert!(reasons.contains("hidden"));
        assert!(reasons.contains("unsupported"));
        assert!(reasons.contains("duplicate"));
    }

    #[test]
    fn enforces_scan_file_byte_and_depth_caps() {
        let dir = tempdir().unwrap();
        write(dir.path(), "1.txt", b"123456");
        write(dir.path(), "2.txt", b"abcdef");
        write(dir.path(), "3.txt", b"ghijkl");
        let deep = dir.path().join("d1").join("d2");
        fs::create_dir_all(&deep).unwrap();
        write(&deep, "deep.txt", b"xyz");

        // File count cap = 2.
        let capped_files = scan_with_limits(dir.path().to_str().unwrap(), 2, 1024, 10).unwrap();
        assert_eq!(capped_files.imported_count, 2);
        assert!(capped_files.skipped.iter().any(|s| s.reason == "oversized"));

        // Total byte cap = 10 bytes (fits one 6-byte file + 3-byte deep file, skips others).
        let capped_bytes = scan_with_limits(dir.path().to_str().unwrap(), 100, 10, 10).unwrap();
        assert!(capped_bytes.files.iter().map(|f| f.byte_len).sum::<u64>() <= 10);
        assert!(capped_bytes.skipped.iter().any(|s| s.reason == "oversized"));

        // Depth cap = 1 (root is 0, d1 is 1, d2 is skipped).
        let capped_depth = scan_with_limits(dir.path().to_str().unwrap(), 100, 1024, 1).unwrap();
        assert!(capped_depth
            .files
            .iter()
            .all(|f| !f.path.ends_with("deep.txt")));
        assert!(capped_depth.skipped.iter().any(|s| s.reason == "oversized"));
    }

    #[cfg(unix)]
    #[test]
    fn classifies_symlinks_inside_root_outside_traversal_and_loops() {
        use std::os::unix::fs::symlink;

        let outside = tempdir().unwrap();
        let secret_file = write(outside.path(), "secret.txt", b"outside secret");
        let outside_dir = outside.path().join("extdir");
        fs::create_dir(&outside_dir).unwrap();
        write(&outside_dir, "nested.txt", b"outside nested");

        let root = tempdir().unwrap();
        let target_dir = root.path().join(".hidden_targets");
        fs::create_dir(&target_dir).unwrap();
        let in_root_target = write(&target_dir, "real.txt", b"valid in-root target");

        // Valid symlink to a file inside root (target sits in a hidden dir so
        // it is only reachable via the symlink, proving valid in-root symlinks
        // are imported cleanly).
        symlink(&in_root_target, root.path().join("in_root_link.txt")).unwrap();

        // Symlink to a file outside root -> "traversal".
        symlink(&secret_file, root.path().join("escape_file.txt")).unwrap();

        // Symlink to a directory outside root -> "traversal".
        symlink(&outside_dir, root.path().join("escape_dir")).unwrap();

        // Broken symlink -> "unreadable".
        symlink(
            root.path().join("does_not_exist.txt"),
            root.path().join("broken.txt"),
        )
        .unwrap();

        // Mutual symlink cycle -> "unreadable" (ELOOP).
        let cycle_a = root.path().join("cycle_a.txt");
        let cycle_b = root.path().join("cycle_b.txt");
        symlink(&cycle_b, &cycle_a).unwrap();
        symlink(&cycle_a, &cycle_b).unwrap();

        // Directory symlink loop pointing back to root -> must terminate cleanly.
        let sub = root.path().join("sub");
        fs::create_dir(&sub).unwrap();
        write(&sub, "ok.txt", b"inside sub");
        symlink(root.path(), sub.join("loop_to_root")).unwrap();

        let result = scan(root.path().to_str().unwrap()).unwrap();
        assert_eq!(result.imported_count, 2, "in_root_link.txt and sub/ok.txt");
        assert!(result
            .files
            .iter()
            .any(|f| f.contents == "valid in-root target"));
        assert!(result.files.iter().any(|f| f.contents == "inside sub"));

        let reason_for = |suffix: &str| {
            result
                .skipped
                .iter()
                .find(|s| s.path.ends_with(suffix))
                .map(|s| s.reason.as_str())
        };
        assert_eq!(reason_for("escape_file.txt"), Some("traversal"));
        assert_eq!(reason_for("escape_dir"), Some("traversal"));
        assert_eq!(reason_for("broken.txt"), Some("unreadable"));
        assert_eq!(reason_for("cycle_a.txt"), Some("unreadable"));
        assert_eq!(reason_for("loop_to_root"), Some("duplicate"));
    }

    #[cfg(unix)]
    #[test]
    fn unreadable_subdir_is_skipped_without_aborting_scan() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempdir().unwrap();
        write(dir.path(), "good.txt", b"readable content");
        let locked = dir.path().join("locked_sub");
        fs::create_dir(&locked).unwrap();
        write(&locked, "hidden_inside.txt", b"nope");

        let mut perms = fs::metadata(&locked).unwrap().permissions();
        perms.set_mode(0o000);
        fs::set_permissions(&locked, perms).unwrap();

        let result = scan(dir.path().to_str().unwrap());

        // Always restore permissions so tempdir cleanup succeeds.
        let mut restore = fs::metadata(&locked).unwrap().permissions();
        restore.set_mode(0o755);
        fs::set_permissions(&locked, restore).unwrap();

        let result = result.expect("an unreadable subdirectory must not abort the folder scan");
        assert!(result
            .files
            .iter()
            .any(|f| f.contents == "readable content"));
        // When running as non-root, locked_sub is recorded as unreadable.
        if !result.files.iter().any(|f| f.contents == "nope") {
            assert!(
                result
                    .skipped
                    .iter()
                    .any(|s| s.path.ends_with("locked_sub") && s.reason == "unreadable"),
                "expected locked_sub to be skipped as unreadable, got: {:?}",
                result.skipped
            );
        }
    }
}
