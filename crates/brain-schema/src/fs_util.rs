//! Shared pure filesystem and hashing primitives used across the desktop app,
//! CLI, and embedding crate.

use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};

use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;

/// Format bytes as lowercase hex without per-byte intermediate string
/// allocations.
fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut hex = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        hex.push(HEX[(byte >> 4) as usize] as char);
        hex.push(HEX[(byte & 0x0f) as usize] as char);
    }
    hex
}

/// Compute the lowercase hex SHA-256 digest of `bytes`.
pub fn sha256_hex(bytes: &[u8]) -> String {
    hex_encode(&Sha256::digest(bytes))
}

/// Compute the lowercase hex SHA-256 digest of everything left in `reader`,
/// reading 1 MiB at a time so large files never load into memory. Any read
/// error is returned as is, including `Interrupted`.
pub fn sha256_hex_reader(mut reader: impl Read) -> io::Result<String> {
    let mut hasher = Sha256::new();
    let mut buffer = vec![0; 1 << 20];
    loop {
        let read = reader.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex_encode(&hasher.finalize()))
}

/// Atomically write `bytes` to `path` by writing into a unique sibling
/// temporary file and persisting (renaming) it into place.
///
/// Creates any missing parent directories when `path` has a non-empty parent.
pub fn atomic_write_bytes(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => {
            std::fs::create_dir_all(parent)?;
            parent
        }
        _ => Path::new("."),
    };

    let mut temp = NamedTempFile::new_in(parent)?;
    temp.write_all(bytes)?;
    temp.flush()?;
    temp.persist(path).map_err(|err| err.error)?;
    Ok(())
}

/// Validate that `relative` stays strictly within `root` and return the
/// normalized path under `root`.
///
/// Rejects empty paths, absolute or prefix paths, `..` traversal components,
/// and symlinks (existing or dangling) that resolve outside `root`.
pub fn validate_contained_relative_path(root: &Path, relative: &Path) -> io::Result<PathBuf> {
    let mut clean_rel = PathBuf::new();
    for component in relative.components() {
        match component {
            Component::Normal(part) => clean_rel.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    format!(
                        "path '{}' must be a contained relative path without traversal",
                        relative.display()
                    ),
                ));
            }
        }
    }

    if clean_rel.as_os_str().is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "relative path must not be empty",
        ));
    }

    let joined = root.join(&clean_rel);

    if root.exists() {
        let canonical_root = root.canonicalize()?;

        // Check every existing path prefix from `joined` up toward `root` for
        // symlink escapes, including dangling symlinks at the target itself.
        let mut cursor = joined.as_path();
        loop {
            match std::fs::symlink_metadata(cursor) {
                Ok(meta) => {
                    if meta.file_type().is_symlink() {
                        let canonical = cursor.canonicalize().map_err(|_| {
                            io::Error::new(
                                io::ErrorKind::PermissionDenied,
                                format!(
                                    "symlink '{}' cannot be resolved inside root",
                                    relative.display()
                                ),
                            )
                        })?;
                        if !canonical.starts_with(&canonical_root) {
                            return Err(io::Error::new(
                                io::ErrorKind::PermissionDenied,
                                format!(
                                    "path '{}' escapes root '{}'",
                                    relative.display(),
                                    root.display()
                                ),
                            ));
                        }
                    } else {
                        let canonical = cursor.canonicalize()?;
                        if !canonical.starts_with(&canonical_root) {
                            return Err(io::Error::new(
                                io::ErrorKind::PermissionDenied,
                                format!(
                                    "path '{}' escapes root '{}'",
                                    relative.display(),
                                    root.display()
                                ),
                            ));
                        }
                    }
                    break;
                }
                Err(err) if err.kind() == io::ErrorKind::NotFound => {
                    let Some(parent) = cursor.parent() else {
                        break;
                    };
                    if parent == root {
                        break;
                    }
                    cursor = parent;
                }
                Err(err) => return Err(err),
            }
        }
    }

    Ok(joined)
}
