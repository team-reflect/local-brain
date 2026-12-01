//! CLI symlink classification, atomic install/uninstall, and PATH/version probing.

use std::env;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};

use super::{CliInstallState, CliStatus};
use crate::error::{AppError, AppResult};

pub(super) const CLI_BINARY: &str = "brain";

static SYMLINK_SWAP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone)]
pub(super) struct CliPaths {
    pub(super) supported: bool,
    pub(super) bundled_path: PathBuf,
    pub(super) install_dir: PathBuf,
    pub(super) install_target: PathBuf,
}

pub(super) fn runtime_paths() -> AppResult<CliPaths> {
    let exe = env::current_exe().map_err(|err| AppError::io(err.to_string()))?;
    let exe_dir = exe
        .parent()
        .ok_or_else(|| AppError::io("executable has no parent directory"))?;
    let supported = cfg!(target_os = "macos");
    let install_dir = match dirs::home_dir() {
        Some(home) => home.join(".local").join("bin"),
        None if supported => return Err(AppError::io("could not resolve user home directory")),
        None => PathBuf::from("~/.local/bin"),
    };
    Ok(CliPaths {
        supported,
        bundled_path: exe_dir.join(CLI_BINARY),
        install_target: install_dir.join(CLI_BINARY),
        install_dir,
    })
}

pub(super) fn install_for(paths: &CliPaths) -> AppResult<CliStatus> {
    if !paths.supported {
        return Ok(status_for(paths));
    }
    if !paths.bundled_path.is_file() {
        return Err(AppError::not_found(format!(
            "Bundled brain CLI is missing at {}",
            paths.bundled_path.display()
        )));
    }

    // Classify without running `status_for` (which probes PATH and `--version`)
    // so install only invokes external subprocesses once, for the final status.
    match classify_install(&paths.install_target, &paths.bundled_path, paths.supported) {
        CliInstallState::Missing | CliInstallState::Stale => {
            fs::create_dir_all(&paths.install_dir)?;
            atomic_replace_symlink(&paths.bundled_path, &paths.install_target)?;
        }
        CliInstallState::Current | CliInstallState::Unsupported => {}
        CliInstallState::Conflict => {
            return Err(AppError::io(format!(
                "Refusing to overwrite existing file at {}",
                paths.install_target.display()
            )));
        }
    }

    Ok(status_for(paths))
}

pub(super) fn uninstall_for(paths: &CliPaths) -> AppResult<CliStatus> {
    if !paths.supported {
        return Ok(status_for(paths));
    }

    match classify_install(&paths.install_target, &paths.bundled_path, paths.supported) {
        CliInstallState::Current | CliInstallState::Stale => {
            fs::remove_file(&paths.install_target)?;
        }
        CliInstallState::Conflict => {
            return Err(AppError::io(format!(
                "Refusing to remove unrelated file at {}",
                paths.install_target.display()
            )));
        }
        CliInstallState::Missing | CliInstallState::Unsupported => {}
    }

    Ok(status_for(paths))
}

pub(super) fn status_for(paths: &CliPaths) -> CliStatus {
    let installed_path = symlink_target(&paths.install_target).map(|target| display_path(&target));
    let install_state =
        classify_install(&paths.install_target, &paths.bundled_path, paths.supported);
    CliStatus {
        supported: paths.supported,
        bundled_path: display_path(&paths.bundled_path),
        bundled_version: version_for(&paths.bundled_path),
        install_target_path: display_path(&paths.install_target),
        install_target_dir: display_path(&paths.install_dir),
        target_dir_on_path: target_dir_on_path(&paths.install_dir),
        installed_version: match install_state {
            CliInstallState::Current | CliInstallState::Stale => version_for(&paths.install_target),
            CliInstallState::Unsupported | CliInstallState::Missing | CliInstallState::Conflict => {
                None
            }
        },
        installed_path,
        install_state,
    }
}

pub(super) fn classify_install(
    install_target: &Path,
    bundled_path: &Path,
    supported: bool,
) -> CliInstallState {
    if !supported {
        return CliInstallState::Unsupported;
    }

    let metadata = match fs::symlink_metadata(install_target) {
        Ok(metadata) => metadata,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return CliInstallState::Missing,
        Err(_) => return CliInstallState::Conflict,
    };

    if !metadata.file_type().is_symlink() {
        return CliInstallState::Conflict;
    }

    let target = match fs::read_link(install_target) {
        Ok(target) => target,
        Err(_) => return CliInstallState::Conflict,
    };
    let absolute_target = absolutize_symlink_target(install_target, &target);

    if same_path(&absolute_target, bundled_path) {
        return CliInstallState::Current;
    }

    if is_local_brain_sidecar(&absolute_target) {
        CliInstallState::Stale
    } else {
        CliInstallState::Conflict
    }
}

fn absolutize_symlink_target(link: &Path, target: &Path) -> PathBuf {
    if target.is_absolute() {
        return target.to_path_buf();
    }
    link.parent().unwrap_or_else(|| Path::new(".")).join(target)
}

fn same_path(first: &Path, second: &Path) -> bool {
    if first == second {
        return true;
    }
    match (first.canonicalize(), second.canonicalize()) {
        (Ok(first), Ok(second)) => first == second,
        _ => false,
    }
}

fn is_local_brain_sidecar(path: &Path) -> bool {
    if path.file_name().and_then(|name| name.to_str()) != Some(CLI_BINARY) {
        return false;
    }
    let Some(macos_dir) = path.parent() else {
        return false;
    };
    if macos_dir.file_name().and_then(|name| name.to_str()) != Some("MacOS") {
        return false;
    }
    let Some(contents_dir) = macos_dir.parent() else {
        return false;
    };
    if contents_dir.file_name().and_then(|name| name.to_str()) != Some("Contents") {
        return false;
    }
    contents_dir
        .parent()
        .and_then(|app_dir| app_dir.file_name())
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.starts_with("Local Brain") && name.ends_with(".app"))
}

fn symlink_target(path: &Path) -> Option<PathBuf> {
    let metadata = fs::symlink_metadata(path).ok()?;
    if !metadata.file_type().is_symlink() {
        return None;
    }
    fs::read_link(path).ok()
}

fn target_dir_on_path(dir: &Path) -> bool {
    process_path_contains_dir(dir) || shell_path_contains_dir(dir).unwrap_or(false)
}

fn process_path_contains_dir(dir: &Path) -> bool {
    let Some(path) = env::var_os("PATH") else {
        return false;
    };
    path_list_contains_dir(dir, &path)
}

fn shell_path_contains_dir(dir: &Path) -> Option<bool> {
    let path = login_shell_path()?;
    Some(path_list_contains_dir(dir, &path))
}

fn login_shell_path() -> Option<OsString> {
    let shell = env::var_os("SHELL")
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| OsString::from("/bin/zsh"));
    let output = Command::new(shell)
        .args(["-lc", "printf %s \"$PATH\""])
        .stdin(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    Some(OsString::from(String::from_utf8(output.stdout).ok()?))
}

pub(super) fn path_list_contains_dir(dir: &Path, path: &std::ffi::OsStr) -> bool {
    env::split_paths(path).any(|entry| same_path(&entry, dir))
}

fn version_for(binary: &Path) -> Option<String> {
    let output = Command::new(binary)
        .arg("--version")
        .stdin(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8(output.stdout).ok()?;
    let version = stdout.trim();
    if version.is_empty() {
        None
    } else {
        Some(version.to_string())
    }
}

fn display_path(path: &Path) -> String {
    path.display().to_string()
}

/// Atomically create or replace `target` symlink pointing to `source` by
/// creating a unique sibling temp symlink and renaming it over `target`.
fn atomic_replace_symlink(source: &Path, target: &Path) -> AppResult<()> {
    let parent = target
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let pid = std::process::id();
    let temp = loop {
        let seq = SYMLINK_SWAP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let candidate = parent.join(format!(".{CLI_BINARY}.tmp.{pid}.{seq}"));
        match create_symlink_io(source, &candidate) {
            Ok(()) => break candidate,
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err.into()),
        }
    };

    if let Err(err) = fs::rename(&temp, target) {
        let _ = fs::remove_file(&temp);
        return Err(err.into());
    }
    Ok(())
}

#[cfg(unix)]
fn create_symlink_io(source: &Path, target: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(source, target)
}

#[cfg(not(unix))]
fn create_symlink_io(_source: &Path, _target: &Path) -> std::io::Result<()> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "symlink install is only supported on Unix",
    ))
}

#[cfg(test)]
pub(super) fn create_symlink(source: &Path, target: &Path) -> AppResult<()> {
    create_symlink_io(source, target).map_err(AppError::from)
}
