//! CLI binary lookup and the enriched `PATH` it searches.
//!
//! The login shell probed here is non-interactive, unlike the one in
//! `crate::cli::shell_path`, so the two can report different `PATH`s.

use std::collections::HashSet;
use std::env;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::iter;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use super::non_empty_trimmed;
use super::process::run_command_with_timeout;
use crate::error::{AppError, AppResult};

const LOGIN_SHELL_TIMEOUT: Duration = Duration::from_secs(3);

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

fn login_shell_path() -> Option<OsString> {
    let shell = env::var_os("SHELL")
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| OsString::from("/bin/zsh"));
    let mut cmd = Command::new(shell);
    cmd.args(["-lc", "printf %s \"$PATH\""]);
    let output = run_command_with_timeout(&mut cmd, LOGIN_SHELL_TIMEOUT).ok()?;
    if !output.status.success() {
        return None;
    }
    let path = String::from_utf8(output.stdout).ok()?;
    let trimmed = path.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(OsString::from(trimmed))
    }
}

/// This process's `PATH`, then the login shell's, then common install dirs.
pub(super) fn runtime_enriched_path() -> OsString {
    build_enriched_path(
        env::var_os("PATH").as_deref(),
        login_shell_path().as_deref(),
        home_dir().as_deref(),
    )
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
