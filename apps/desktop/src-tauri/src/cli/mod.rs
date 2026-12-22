//! Bundled `brain` CLI sidecar installer commands.
//!
//! Submodules:
//! - [`install`]: symlink classification, atomic symlink swap, and version probing
//! - [`shell_path`]: interactive login shell `PATH` detection with timeout and
//!   process-group cleanup

mod install;
mod shell_path;

use serde::Serialize;

use crate::error::{AppError, AppResult};
use install::{install_for, runtime_paths, status_for, uninstall_for};

pub(crate) use shell_path::user_shell_path;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CliInstallState {
    Unsupported,
    Missing,
    Current,
    Stale,
    Conflict,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliStatus {
    pub supported: bool,
    pub bundled_path: String,
    pub bundled_version: Option<String>,
    pub install_target_path: String,
    pub install_target_dir: String,
    pub target_dir_on_path: bool,
    pub installed_path: Option<String>,
    pub installed_version: Option<String>,
    pub install_state: CliInstallState,
}

/// Inspects the bundled `brain` CLI install state and whether its target
/// directory is on the user's `PATH`. Runs off the UI thread because probing
/// the user's interactive login shell can invoke slow rc files.
#[tauri::command]
pub async fn cli_status() -> AppResult<CliStatus> {
    tauri::async_runtime::spawn_blocking(|| Ok(status_for(&runtime_paths()?)))
        .await
        .map_err(|err| AppError::io(format!("cli status task panicked: {err}")))?
}

/// Installs or repairs the `~/.local/bin/brain` symlink off the UI thread.
#[tauri::command]
pub async fn cli_install() -> AppResult<CliStatus> {
    tauri::async_runtime::spawn_blocking(|| {
        let paths = runtime_paths()?;
        install_for(&paths)
    })
    .await
    .map_err(|err| AppError::io(format!("cli install task panicked: {err}")))?
}

/// Removes the `~/.local/bin/brain` symlink off the UI thread.
#[tauri::command]
pub async fn cli_uninstall() -> AppResult<CliStatus> {
    tauri::async_runtime::spawn_blocking(|| {
        let paths = runtime_paths()?;
        uninstall_for(&paths)
    })
    .await
    .map_err(|err| AppError::io(format!("cli uninstall task panicked: {err}")))?
}

#[cfg(test)]
mod tests {
    use std::env;
    use std::fs;
    use std::path::Path;

    use tempfile::TempDir;

    use super::install::{
        classify_install, create_symlink, install_for, status_for, uninstall_for, CliPaths,
        CLI_BINARY,
    };
    use super::shell_path::path_list_contains_dir;
    use super::CliInstallState;

    fn paths_for(root: &Path) -> CliPaths {
        let bundle = root.join("Local Brain.app").join("Contents").join("MacOS");
        let install_dir = root.join("home").join(".local").join("bin");
        fs::create_dir_all(&bundle).unwrap();
        fs::write(bundle.join(CLI_BINARY), "#!/bin/sh\n").unwrap();
        CliPaths {
            supported: true,
            bundled_path: bundle.join(CLI_BINARY),
            install_target: install_dir.join(CLI_BINARY),
            install_dir,
        }
    }

    #[test]
    fn classifies_missing_install() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());

        assert_eq!(
            classify_install(&paths.install_target, &paths.bundled_path, true),
            CliInstallState::Missing
        );
    }

    #[test]
    fn classifies_current_symlink() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        fs::create_dir_all(&paths.install_dir).unwrap();
        create_symlink(&paths.bundled_path, &paths.install_target).unwrap();

        assert_eq!(
            classify_install(&paths.install_target, &paths.bundled_path, true),
            CliInstallState::Current
        );
    }

    #[test]
    fn classifies_stale_local_brain_sidecar_symlink() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        let old_bundle = temp
            .path()
            .join("Old")
            .join("Local Brain.app")
            .join("Contents")
            .join("MacOS");
        fs::create_dir_all(&old_bundle).unwrap();
        fs::write(old_bundle.join(CLI_BINARY), "#!/bin/sh\n").unwrap();
        fs::create_dir_all(&paths.install_dir).unwrap();
        create_symlink(&old_bundle.join(CLI_BINARY), &paths.install_target).unwrap();

        assert_eq!(
            classify_install(&paths.install_target, &paths.bundled_path, true),
            CliInstallState::Stale
        );
    }

    #[test]
    fn classifies_regular_file_as_conflict() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        fs::create_dir_all(&paths.install_dir).unwrap();
        fs::write(&paths.install_target, "#!/bin/sh\n").unwrap();

        assert_eq!(
            classify_install(&paths.install_target, &paths.bundled_path, true),
            CliInstallState::Conflict
        );
    }

    #[test]
    fn classifies_unrelated_symlink_as_conflict() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        let other = temp.path().join("other-brain");
        fs::write(&other, "#!/bin/sh\n").unwrap();
        fs::create_dir_all(&paths.install_dir).unwrap();
        create_symlink(&other, &paths.install_target).unwrap();

        assert_eq!(
            classify_install(&paths.install_target, &paths.bundled_path, true),
            CliInstallState::Conflict
        );
    }

    #[test]
    #[cfg(unix)]
    fn status_does_not_execute_conflicting_symlink() {
        use std::os::unix::fs::PermissionsExt;

        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        let marker = temp.path().join("executed");
        let other = temp.path().join("other-brain");
        fs::write(
            &other,
            format!("#!/bin/sh\ntouch '{}'\necho other\n", marker.display()),
        )
        .unwrap();
        let mut permissions = fs::metadata(&other).unwrap().permissions();
        permissions.set_mode(0o755);
        fs::set_permissions(&other, permissions).unwrap();
        fs::create_dir_all(&paths.install_dir).unwrap();
        create_symlink(&other, &paths.install_target).unwrap();

        let status = status_for(&paths);

        assert_eq!(status.install_state, CliInstallState::Conflict);
        assert_eq!(status.installed_version, None);
        assert!(!marker.exists());
    }

    #[test]
    fn reports_unsupported_without_inspecting_install() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());

        assert_eq!(
            classify_install(&paths.install_target, &paths.bundled_path, false),
            CliInstallState::Unsupported
        );
    }

    #[test]
    fn detects_when_target_dir_is_not_on_path() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        let other_path = env::join_paths([temp.path().join("bin")]).unwrap();

        assert!(!path_list_contains_dir(&paths.install_dir, &other_path));
    }

    #[test]
    fn installs_missing_symlink() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());

        let status = install_for(&paths).unwrap();

        assert_eq!(status.install_state, CliInstallState::Current);
        assert_eq!(
            fs::read_link(&paths.install_target).unwrap(),
            paths.bundled_path
        );
    }

    #[test]
    fn repairs_stale_local_brain_symlink_atomically_without_leaving_temps() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        let old_bundle = temp
            .path()
            .join("Old")
            .join("Local Brain.app")
            .join("Contents")
            .join("MacOS");
        fs::create_dir_all(&old_bundle).unwrap();
        fs::write(old_bundle.join(CLI_BINARY), "#!/bin/sh\n").unwrap();
        fs::create_dir_all(&paths.install_dir).unwrap();
        create_symlink(&old_bundle.join(CLI_BINARY), &paths.install_target).unwrap();

        let status = install_for(&paths).unwrap();

        assert_eq!(status.install_state, CliInstallState::Current);
        assert_eq!(
            fs::read_link(&paths.install_target).unwrap(),
            paths.bundled_path
        );
        let entries: Vec<_> = fs::read_dir(&paths.install_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .collect();
        assert_eq!(
            entries.len(),
            1,
            "atomic symlink swap must not leave temporary sibling symlinks behind"
        );
    }

    #[test]
    fn refuses_to_install_over_conflict() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        fs::create_dir_all(&paths.install_dir).unwrap();
        fs::write(&paths.install_target, "#!/bin/sh\n").unwrap();

        assert!(install_for(&paths).is_err());
    }

    #[test]
    fn uninstalls_current_symlink() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        fs::create_dir_all(&paths.install_dir).unwrap();
        create_symlink(&paths.bundled_path, &paths.install_target).unwrap();

        let status = uninstall_for(&paths).unwrap();

        assert_eq!(status.install_state, CliInstallState::Missing);
        assert!(!paths.install_target.exists());
    }
}
