//! CLI binary lookup and the enriched `PATH` it searches.

use std::collections::HashSet;
use std::env;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::iter;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use super::{lock_recovering, non_empty_trimmed, CliAiProvider};
use crate::cli::user_shell_path;
use crate::error::{AppError, AppResult};

fn home_dir() -> Option<PathBuf> {
    env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty())
}

fn common_bin_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = vec![
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
    ];
    if let Some(home) = home {
        dirs.push(home.join(".local").join("bin"));
        dirs.push(home.join(".npm-global").join("bin"));
        dirs.push(home.join(".volta").join("bin"));
        dirs.push(home.join(".bun").join("bin"));
    }
    dirs
}

/// The last shell `PATH` probe that succeeded. Interactive shell startup can
/// take seconds, too long to repeat before every chat message.
static SHELL_PATH: Mutex<Option<OsString>> = Mutex::new(None);

fn refresh_shell_path() -> Option<OsString> {
    let path = user_shell_path();
    if path.is_some() {
        lock_recovering(&SHELL_PATH).clone_from(&path);
    }
    path
}

/// The enriched `PATH` from a fresh probe of the user's shell.
pub(super) fn probe_enriched_path() -> OsString {
    enriched_path_with_shell(refresh_shell_path().as_deref())
}

/// This process's `PATH`, then `shell_path`, then common install dirs.
fn enriched_path_with_shell(shell_path: Option<&OsStr>) -> OsString {
    build_enriched_path(
        env::var_os("PATH").as_deref(),
        shell_path,
        home_dir().as_deref(),
    )
}

/// Resolve the CLI to run and the `PATH` to run it with, probing the user's
/// shell again only when the remembered `PATH` does not have the CLI.
pub(super) fn resolve_run_binary(
    provider: CliAiProvider,
    custom_path: Option<&str>,
) -> AppResult<(PathBuf, OsString)> {
    let resolve = |shell_path: Option<&OsStr>| {
        let base_path = enriched_path_with_shell(shell_path);
        let resolved = resolve_binary(provider.binary_name(), custom_path, &base_path)?;
        let run_path = prepend_parent_dir(&base_path, &resolved);
        Ok((resolved, run_path))
    };
    let remembered = lock_recovering(&SHELL_PATH).clone();
    if let Some(shell_path) = remembered {
        if let Ok(found) = resolve(Some(&shell_path)) {
            return Ok(found);
        }
    }
    resolve(refresh_shell_path().as_deref())
}

fn build_enriched_path(
    process_path: Option<&OsStr>,
    shell_path: Option<&OsStr>,
    home: Option<&Path>,
) -> OsString {
    let dirs = process_path
        .into_iter()
        .chain(shell_path)
        .flat_map(env::split_paths)
        .chain(common_bin_dirs(home));
    join_unique_dirs(dirs)
        .unwrap_or_else(|_| process_path.map(OsStr::to_os_string).unwrap_or_default())
}

pub(super) fn prepend_parent_dir(base_path: &OsStr, binary: &Path) -> OsString {
    let Some(parent) = binary.parent().filter(|p| !p.as_os_str().is_empty()) else {
        return base_path.to_os_string();
    };
    let dirs = iter::once(parent.to_path_buf()).chain(env::split_paths(base_path));
    join_unique_dirs(dirs).unwrap_or_else(|_| base_path.to_os_string())
}

/// Join `dirs` as a `PATH`, dropping empty entries and later duplicates.
fn join_unique_dirs(dirs: impl Iterator<Item = PathBuf>) -> Result<OsString, env::JoinPathsError> {
    let mut seen = HashSet::new();
    env::join_paths(dirs.filter(|dir| !dir.as_os_str().is_empty() && seen.insert(dir.clone())))
}

fn expand_tilde(raw: &str, home: Option<&Path>) -> PathBuf {
    if let Some(rest) = raw.strip_prefix("~/") {
        if let Some(home) = home {
            return home.join(rest);
        }
    }
    PathBuf::from(raw)
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(metadata) = fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn absolutize_executable_path(path: PathBuf) -> PathBuf {
    if path.is_absolute() {
        path
    } else if let Ok(cwd) = env::current_dir() {
        cwd.join(path)
    } else {
        path
    }
}

pub(super) fn resolve_binary(
    binary_name: &str,
    custom_path: Option<&str>,
    enriched_path: &OsStr,
) -> AppResult<PathBuf> {
    if let Some(custom) = non_empty_trimmed(custom_path) {
        let candidate = expand_tilde(custom, home_dir().as_deref());
        if is_executable_file(&candidate) {
            return Ok(absolutize_executable_path(candidate));
        }
        return Err(AppError::not_found(format!(
            "Configured `{binary_name}` binary not found or not executable: {}",
            candidate.display()
        )));
    }

    for dir in env::split_paths(enriched_path) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = dir.join(binary_name);
        if is_executable_file(&candidate) {
            return Ok(absolutize_executable_path(candidate));
        }
    }

    Err(AppError::not_found(format!(
        "Could not find `{binary_name}` CLI on PATH. Install it or configure a custom path in Settings."
    )))
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    use tempfile::TempDir;

    use super::*;

    #[cfg(unix)]
    fn write_executable(path: &Path) {
        use std::os::unix::fs::PermissionsExt;

        fs::write(path, "#!/bin/sh\nexit 0\n").unwrap();
        let mut perms = fs::metadata(path).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(path, perms).unwrap();
    }

    #[test]
    fn absolutize_executable_path_converts_relative_paths() {
        let relative = PathBuf::from("./bin/claude");
        let resolved = absolutize_executable_path(relative);
        assert!(resolved.is_absolute());
        assert!(resolved.ends_with("bin/claude"));
    }

    #[test]
    #[cfg(unix)]
    fn resolves_custom_path_and_does_not_fallback_when_invalid() {
        let temp = TempDir::new().unwrap();
        let path_dir = temp.path().join("path-bin");
        fs::create_dir_all(&path_dir).unwrap();
        let path_claude = path_dir.join("claude");
        write_executable(&path_claude);

        let custom_claude = temp.path().join("custom-claude");
        write_executable(&custom_claude);

        let search_path = env::join_paths([&path_dir]).unwrap();

        let resolved = resolve_binary(
            "claude",
            Some(custom_claude.to_str().unwrap()),
            &search_path,
        )
        .unwrap();
        assert_eq!(resolved, custom_claude);

        // Missing custom path must fail instead of falling back to PATH.
        let missing = temp.path().join("does-not-exist");
        let err = resolve_binary("claude", Some(missing.to_str().unwrap()), &search_path);
        assert!(matches!(err, Err(AppError::NotFound { .. })));

        // Non-executable custom file must also fail.
        let non_exec = temp.path().join("not-exec");
        fs::write(&non_exec, "plain text").unwrap();
        let err = resolve_binary("claude", Some(non_exec.to_str().unwrap()), &search_path);
        assert!(matches!(err, Err(AppError::NotFound { .. })));
    }

    #[test]
    #[cfg(unix)]
    fn resolves_binary_from_enriched_path() {
        let temp = TempDir::new().unwrap();
        let first_dir = temp.path().join("first");
        let second_dir = temp.path().join("second");
        fs::create_dir_all(&first_dir).unwrap();
        fs::create_dir_all(&second_dir).unwrap();

        let codex_bin = second_dir.join("codex");
        write_executable(&codex_bin);

        let enriched = build_enriched_path(
            Some(&env::join_paths([&first_dir]).unwrap()),
            Some(&env::join_paths([&second_dir, &first_dir]).unwrap()),
            Some(temp.path()),
        );

        let dirs: Vec<PathBuf> = env::split_paths(&enriched).collect();
        assert_eq!(dirs[0], first_dir);
        assert_eq!(dirs[1], second_dir);
        assert!(dirs.contains(&PathBuf::from("/opt/homebrew/bin")));
        assert!(dirs.contains(&temp.path().join(".local").join("bin")));

        let resolved = resolve_binary("codex", None, &enriched).unwrap();
        assert_eq!(resolved, codex_bin);
    }
}
