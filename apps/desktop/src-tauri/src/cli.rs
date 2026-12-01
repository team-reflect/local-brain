use std::env;
use std::ffi::{OsStr, OsString};
use std::fs;
#[cfg(unix)]
use std::io::Read;
#[cfg(unix)]
use std::os::fd::AsRawFd;
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
#[cfg(unix)]
use std::process::Stdio;
use std::time::Duration;
#[cfg(unix)]
use std::time::Instant;

use serde::Serialize;

use crate::error::{AppError, AppResult};

const CLI_BINARY: &str = "brain";
const PATH_SENTINEL: &str = "__LOCAL_BRAIN_PATH__";
const SHELL_PROBE_TIMEOUT: Duration = Duration::from_millis(2500);
#[cfg(unix)]
const PROBE_EXIT_POLL_INTERVAL: Duration = Duration::from_millis(15);
#[cfg(unix)]
const PROBE_STDOUT_DRAIN_MIN: Duration = Duration::from_millis(100);
#[cfg(unix)]
const MAX_PROBE_STDOUT_BYTES: usize = 1024 * 1024;
#[cfg(unix)]
const POLLIN: i16 = 0x0001;
#[cfg(unix)]
const POLLERR: i16 = 0x0008;
#[cfg(unix)]
const POLLHUP: i16 = 0x0010;
#[cfg(unix)]
const POLLNVAL: i16 = 0x0020;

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
    run_cli_blocking(|| Ok(status_for(&runtime_paths()?))).await
}

/// Installs or repairs the `~/.local/bin/brain` symlink off the UI thread.
#[tauri::command]
pub async fn cli_install() -> AppResult<CliStatus> {
    run_cli_blocking(|| {
        let paths = runtime_paths()?;
        install_for(&paths)
    })
    .await
}

/// Removes the `~/.local/bin/brain` symlink off the UI thread.
#[tauri::command]
pub async fn cli_uninstall() -> AppResult<CliStatus> {
    run_cli_blocking(|| {
        let paths = runtime_paths()?;
        uninstall_for(&paths)
    })
    .await
}

async fn run_cli_blocking<F>(task: F) -> AppResult<CliStatus>
where
    F: FnOnce() -> AppResult<CliStatus> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|err| AppError::io(format!("CLI status task panicked: {err}")))?
}

fn install_for(paths: &CliPaths) -> AppResult<CliStatus> {
    if !paths.supported {
        return Ok(status_for(paths));
    }
    if !paths.bundled_path.is_file() {
        return Err(AppError::not_found(format!(
            "Bundled brain CLI is missing at {}",
            paths.bundled_path.display()
        )));
    }

    let status = status_for(paths);
    match status.install_state {
        CliInstallState::Missing => {
            fs::create_dir_all(&paths.install_dir)?;
            create_symlink(&paths.bundled_path, &paths.install_target)?;
        }
        CliInstallState::Current => {}
        CliInstallState::Stale => {
            fs::remove_file(&paths.install_target)?;
            create_symlink(&paths.bundled_path, &paths.install_target)?;
        }
        CliInstallState::Conflict => {
            return Err(AppError::io(format!(
                "Refusing to overwrite existing file at {}",
                paths.install_target.display()
            )));
        }
        CliInstallState::Unsupported => {}
    }

    Ok(status_for(paths))
}

fn uninstall_for(paths: &CliPaths) -> AppResult<CliStatus> {
    if !paths.supported {
        return Ok(status_for(paths));
    }

    let status = status_for(paths);
    match status.install_state {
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

#[derive(Debug, Clone)]
struct CliPaths {
    supported: bool,
    bundled_path: PathBuf,
    install_dir: PathBuf,
    install_target: PathBuf,
}

fn runtime_paths() -> AppResult<CliPaths> {
    let exe = env::current_exe().map_err(|err| AppError::io(err.to_string()))?;
    let exe_dir = exe
        .parent()
        .ok_or_else(|| AppError::io("executable has no parent directory"))?;
    let supported = cfg!(target_os = "macos");
    let install_dir = match home_dir() {
        Ok(home) => home.join(".local").join("bin"),
        Err(err) if supported => return Err(err),
        Err(_) => PathBuf::from("~/.local/bin"),
    };
    Ok(CliPaths {
        supported,
        bundled_path: exe_dir.join(CLI_BINARY),
        install_target: install_dir.join(CLI_BINARY),
        install_dir,
    })
}

fn home_dir() -> AppResult<PathBuf> {
    env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty())
        .ok_or_else(|| AppError::io("HOME is not set"))
}

fn status_for(paths: &CliPaths) -> CliStatus {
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

fn classify_install(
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ShellProbeMode {
    InteractiveLogin,
    Login,
    Interactive,
}

impl ShellProbeMode {
    fn flags(self) -> &'static [&'static str] {
        match self {
            Self::InteractiveLogin => &["-i", "-l", "-c"],
            Self::Login => &["-l", "-c"],
            Self::Interactive => &["-i", "-c"],
        }
    }
}

struct ShellProbeEnv<'a> {
    home: &'a Path,
    path: &'a OsStr,
}

fn target_dir_on_path(dir: &Path) -> bool {
    process_path_contains_dir(dir) || shell_path_contains_dir(dir)
}

fn process_path_contains_dir(dir: &Path) -> bool {
    let Some(path) = env::var_os("PATH") else {
        return false;
    };
    path_list_contains_dir(dir, &path)
}

fn shell_path_contains_dir(dir: &Path) -> bool {
    let shell = default_user_shell();
    shell_path_contains_dir_for_shell(dir, &shell, SHELL_PROBE_TIMEOUT, None)
}

fn default_user_shell() -> OsString {
    env::var_os("SHELL")
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| OsString::from("/bin/zsh"))
}

fn shell_path_contains_dir_for_shell(
    dir: &Path,
    shell: &OsStr,
    timeout: Duration,
    probe_env: Option<&ShellProbeEnv<'_>>,
) -> bool {
    // Packaged macOS apps launched from Finder/Dock inherit a minimal PATH.
    // Probe an interactive login shell first so both login profiles (~/.zprofile)
    // and interactive rc files (~/.zshrc, where PATH exports commonly live) load.
    let interactive_login =
        probe_shell_path(shell, ShellProbeMode::InteractiveLogin, timeout, probe_env);
    if let Some(ref path) = interactive_login {
        if path_list_contains_dir(dir, path) {
            return true;
        }
    } else if let Some(path) = probe_shell_path(shell, ShellProbeMode::Login, timeout, probe_env) {
        // Fall back to a non-interactive login shell if interactive startup fails
        // or times out.
        if path_list_contains_dir(dir, &path) {
            return true;
        }
    }

    // Unlike zsh, bash skips ~/.bashrc in login shells unless ~/.bash_profile
    // explicitly sources it, so also check a non-login interactive bash shell.
    if is_bash_shell(shell) {
        if let Some(path) = probe_shell_path(shell, ShellProbeMode::Interactive, timeout, probe_env)
        {
            return path_list_contains_dir(dir, &path);
        }
    }

    false
}

fn shell_name(shell: &OsStr) -> Option<String> {
    Path::new(shell)
        .file_name()
        .and_then(|name| name.to_str())
        .map(|name| name.to_ascii_lowercase())
}

fn is_fish_shell(shell: &OsStr) -> bool {
    shell_name(shell).as_deref() == Some("fish")
}

fn is_bash_shell(shell: &OsStr) -> bool {
    shell_name(shell).as_deref() == Some("bash")
}

fn shell_probe_script(shell: &OsStr) -> &'static str {
    if is_fish_shell(shell) {
        r#"printf "__LOCAL_BRAIN_PATH__%s__LOCAL_BRAIN_PATH__" (string join : $PATH)"#
    } else {
        r#"printf "__LOCAL_BRAIN_PATH__%s__LOCAL_BRAIN_PATH__" "$PATH""#
    }
}

#[cfg(unix)]
fn probe_shell_path(
    shell: &OsStr,
    mode: ShellProbeMode,
    timeout: Duration,
    probe_env: Option<&ShellProbeEnv<'_>>,
) -> Option<OsString> {
    let mut command = Command::new(shell);
    command
        .args(mode.flags())
        .arg(shell_probe_script(shell))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    if let Some(env_override) = probe_env {
        command
            .env_clear()
            .env("HOME", env_override.home)
            .env("PATH", env_override.path);
    }
    command.env("TERM", "dumb");

    extern "C" {
        fn setsid() -> i32;
    }
    // SAFETY: `setsid` is POSIX async-signal-safe and runs in the forked
    // child before `exec`. Creating a new session gives the probe its own
    // process group (`pgid == pid`) for timeout cleanup while detaching
    // from any controlling terminal so `zsh -i` never stops on SIGTTOU.
    unsafe {
        command.pre_exec(|| {
            if setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }

    let mut child = command.spawn().ok()?;
    let pid = child.id();
    let mut stdout = child.stdout.take()?;

    // Drain stdout on the calling thread via POSIX `poll()` instead of a
    // detached reader thread so:
    // 1. stdout stays open until the shell exits (an EXIT trap that prints
    //    after our sentinel will not receive SIGPIPE), and
    // 2. every return path immediately releases the pipe without leaking a
    //    blocked reader thread even if a background job leaves the process group.
    let deadline = Instant::now() + timeout;
    let mut buffer = Vec::new();
    let mut chunk = [0_u8; 4096];
    let mut stdout_eof = false;

    loop {
        if !stdout_eof {
            drain_available_stdout(
                &mut stdout,
                &mut buffer,
                &mut chunk,
                &mut stdout_eof,
                deadline,
            );
        }

        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    terminate_process_group(pid);
                    return None;
                }
                let drain_deadline = Instant::now() + PROBE_STDOUT_DRAIN_MIN;
                loop {
                    let text = String::from_utf8_lossy(&buffer);
                    if let Some(extracted) = extract_sentinel_path(&text) {
                        return Some(OsString::from(extracted));
                    }
                    if stdout_eof {
                        return None;
                    }
                    let remaining = drain_deadline.saturating_duration_since(Instant::now());
                    if remaining.is_zero() {
                        return None;
                    }
                    if poll_stdout(&stdout, remaining) != 0 {
                        drain_available_stdout(
                            &mut stdout,
                            &mut buffer,
                            &mut chunk,
                            &mut stdout_eof,
                            drain_deadline,
                        );
                    }
                }
            }
            Ok(None) => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    // Leader is still unreaped here, so its PID/PGID remains
                    // reserved and signaling `-pgid` cleans up any rc helpers.
                    terminate_process_group(pid);
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                let wait = remaining.min(PROBE_EXIT_POLL_INTERVAL);
                if stdout_eof {
                    std::thread::sleep(wait);
                } else {
                    let _ = poll_stdout(&stdout, wait);
                }
            }
            Err(_) => {
                terminate_process_group(pid);
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

#[cfg(not(unix))]
fn probe_shell_path(
    _shell: &OsStr,
    _mode: ShellProbeMode,
    _timeout: Duration,
    _probe_env: Option<&ShellProbeEnv<'_>>,
) -> Option<OsString> {
    None
}

#[cfg(unix)]
fn poll_stdout(stdout: &std::process::ChildStdout, timeout: Duration) -> i16 {
    #[cfg(target_os = "macos")]
    type Nfds = u32;
    #[cfg(not(target_os = "macos"))]
    type Nfds = usize;

    #[repr(C)]
    struct PollFd {
        fd: i32,
        events: i16,
        revents: i16,
    }

    extern "C" {
        fn poll(fds: *mut PollFd, nfds: Nfds, timeout: i32) -> i32;
    }

    let timeout_ms = i32::try_from(timeout.as_millis()).unwrap_or(i32::MAX);
    let mut pfd = PollFd {
        fd: stdout.as_raw_fd(),
        events: POLLIN,
        revents: 0,
    };
    // SAFETY: `pfd` points to a valid single-element `PollFd` for the duration
    // of the POSIX `poll` call and `stdout` owns the open file descriptor.
    let rc = unsafe { poll(&mut pfd, 1, timeout_ms) };
    if rc > 0 {
        pfd.revents
    } else {
        0
    }
}

#[cfg(unix)]
fn drain_available_stdout(
    stdout: &mut std::process::ChildStdout,
    buffer: &mut Vec<u8>,
    chunk: &mut [u8; 4096],
    stdout_eof: &mut bool,
    deadline: Instant,
) {
    while Instant::now() < deadline {
        let revents = poll_stdout(stdout, Duration::ZERO);
        if revents == 0 {
            break;
        }
        if revents & (POLLERR | POLLNVAL) != 0 && revents & POLLIN == 0 {
            *stdout_eof = true;
            break;
        }
        if revents & (POLLIN | POLLHUP) == 0 {
            break;
        }
        match stdout.read(chunk) {
            Ok(0) => {
                *stdout_eof = true;
                break;
            }
            Ok(count) => {
                let remaining_cap = MAX_PROBE_STDOUT_BYTES.saturating_sub(buffer.len());
                let to_copy = count.min(remaining_cap);
                buffer.extend_from_slice(&chunk[..to_copy]);
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => {
                *stdout_eof = true;
                break;
            }
        }
    }
}

/// Extracts the `$PATH` payload bracketed by `PATH_SENTINEL` markers so
/// interactive shell banners/MOTDs printed to stdout cannot corrupt parsing.
fn extract_sentinel_path(stdout: &str) -> Option<String> {
    let start = stdout.find(PATH_SENTINEL)? + PATH_SENTINEL.len();
    let rest = &stdout[start..];
    let end = rest.find(PATH_SENTINEL)?;
    let extracted = rest[..end].trim();
    if extracted.is_empty() {
        None
    } else {
        Some(extracted.to_owned())
    }
}

#[cfg(unix)]
fn terminate_process_group(pid: u32) {
    if pid == 0 {
        return;
    }
    let pgid = format!("-{pid}");
    let _ = Command::new("/bin/kill")
        .args(["-KILL", "--", &pgid])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

fn path_list_contains_dir(dir: &Path, path: &OsStr) -> bool {
    env::split_paths(path).any(|entry| same_path(&entry, dir))
}

fn version_for(binary: &Path) -> Option<String> {
    let output = Command::new(binary).arg("--version").output().ok()?;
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

#[cfg(unix)]
fn create_symlink(source: &Path, target: &Path) -> AppResult<()> {
    std::os::unix::fs::symlink(source, target)?;
    Ok(())
}

#[cfg(not(unix))]
fn create_symlink(_source: &Path, _target: &Path) -> AppResult<()> {
    Err(AppError::io("symlink install is only supported on Unix"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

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
    fn extracts_path_between_sentinels_ignoring_shell_noise() {
        let noisy = format!(
            "Last login: Mon Dec 1\nWelcome!\n{PATH_SENTINEL}/Users/alex/.local/bin:/usr/bin{PATH_SENTINEL}\nbye\n"
        );
        assert_eq!(
            extract_sentinel_path(&noisy).as_deref(),
            Some("/Users/alex/.local/bin:/usr/bin")
        );
        assert_eq!(extract_sentinel_path("/usr/bin:/bin"), None);
        assert_eq!(
            extract_sentinel_path(&format!("{PATH_SENTINEL}/usr/bin")),
            None
        );
        assert_eq!(
            extract_sentinel_path(&format!("{PATH_SENTINEL}   {PATH_SENTINEL}")),
            None
        );
    }

    #[test]
    fn selects_shell_specific_probe_scripts() {
        assert!(shell_probe_script(OsStr::new("/bin/zsh")).contains(r#""$PATH""#));
        assert!(shell_probe_script(OsStr::new("/bin/bash")).contains(r#""$PATH""#));
        assert!(shell_probe_script(OsStr::new("/opt/homebrew/bin/fish"))
            .contains("(string join : $PATH)"));
    }

    #[test]
    #[cfg(unix)]
    fn detects_target_dir_exported_only_in_zshrc_from_minimal_path() {
        let zsh = Path::new("/bin/zsh");
        if !zsh.is_file() {
            return;
        }

        let temp = TempDir::new().unwrap();
        let home = temp.path().join("home");
        let install_dir = home.join(".local").join("bin");
        fs::create_dir_all(&install_dir).unwrap();
        fs::write(
            home.join(".zshrc"),
            "echo 'noisy startup banner'\nexport PATH=\"$HOME/.local/bin:$PATH\"\n",
        )
        .unwrap();

        let probe_env = ShellProbeEnv {
            home: &home,
            path: OsStr::new("/usr/bin:/bin:/usr/sbin:/sbin"),
        };

        assert!(shell_path_contains_dir_for_shell(
            &install_dir,
            zsh.as_os_str(),
            SHELL_PROBE_TIMEOUT,
            Some(&probe_env),
        ));
        assert!(!shell_path_contains_dir_for_shell(
            &home.join("not-on-path"),
            zsh.as_os_str(),
            SHELL_PROBE_TIMEOUT,
            Some(&probe_env),
        ));
    }

    #[test]
    #[cfg(unix)]
    fn detects_target_dir_exported_only_in_bashrc_for_bash() {
        let bash = Path::new("/bin/bash");
        if !bash.is_file() {
            return;
        }

        let temp = TempDir::new().unwrap();
        let home = temp.path().join("home");
        let install_dir = home.join(".local").join("bin");
        fs::create_dir_all(&install_dir).unwrap();
        fs::write(home.join(".bash_profile"), "# does not source .bashrc\n").unwrap();
        fs::write(
            home.join(".bashrc"),
            "export PATH=\"$HOME/.local/bin:$PATH\"\n",
        )
        .unwrap();

        let probe_env = ShellProbeEnv {
            home: &home,
            path: OsStr::new("/usr/bin:/bin:/usr/sbin:/sbin"),
        };

        assert!(shell_path_contains_dir_for_shell(
            &install_dir,
            bash.as_os_str(),
            SHELL_PROBE_TIMEOUT,
            Some(&probe_env),
        ));
    }

    #[test]
    #[cfg(unix)]
    fn falls_back_to_login_shell_when_interactive_rc_fails() {
        let zsh = Path::new("/bin/zsh");
        if !zsh.is_file() {
            return;
        }

        let temp = TempDir::new().unwrap();
        let home = temp.path().join("home");
        let install_dir = home.join(".local").join("bin");
        fs::create_dir_all(&install_dir).unwrap();
        fs::write(
            home.join(".zprofile"),
            "export PATH=\"$HOME/.local/bin:$PATH\"\n",
        )
        .unwrap();
        fs::write(home.join(".zshrc"), "exit 1\n").unwrap();

        let probe_env = ShellProbeEnv {
            home: &home,
            path: OsStr::new("/usr/bin:/bin:/usr/sbin:/sbin"),
        };

        assert_eq!(
            probe_shell_path(
                zsh.as_os_str(),
                ShellProbeMode::InteractiveLogin,
                SHELL_PROBE_TIMEOUT,
                Some(&probe_env),
            ),
            None
        );
        assert!(shell_path_contains_dir_for_shell(
            &install_dir,
            zsh.as_os_str(),
            SHELL_PROBE_TIMEOUT,
            Some(&probe_env),
        ));
    }

    #[cfg(unix)]
    struct PidCleanupGuard(u32);

    #[cfg(unix)]
    impl Drop for PidCleanupGuard {
        fn drop(&mut self) {
            if self.0 > 0 {
                let _ = Command::new("/bin/kill")
                    .args(["-KILL", &self.0.to_string()])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
            }
        }
    }

    #[cfg(unix)]
    fn process_exists(pid: u32) -> bool {
        Command::new("/bin/kill")
            .args(["-0", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    }

    #[cfg(unix)]
    fn wait_for_process_exit(pid: u32, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while process_exists(pid) {
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        true
    }

    #[cfg(unix)]
    fn available_interactive_shell() -> Option<&'static Path> {
        [Path::new("/bin/zsh"), Path::new("/bin/bash")]
            .into_iter()
            .find(|path| path.is_file())
    }

    #[cfg(unix)]
    fn write_shell_rc(home: &Path, script: &str) {
        fs::write(home.join(".zshrc"), script).unwrap();
        fs::write(home.join(".bash_profile"), script).unwrap();
        fs::write(home.join(".bashrc"), script).unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn preserves_path_when_exit_trap_writes_after_sentinel() {
        let Some(shell) = available_interactive_shell() else {
            return;
        };

        let temp = TempDir::new().unwrap();
        let home = temp.path().join("home");
        let install_dir = home.join(".local").join("bin");
        fs::create_dir_all(&install_dir).unwrap();
        write_shell_rc(
            &home,
            "export PATH=\"$HOME/.local/bin:$PATH\"\ntrap 'sleep 0.05; echo bye' EXIT\n",
        );

        let probe_env = ShellProbeEnv {
            home: &home,
            path: OsStr::new("/usr/bin:/bin:/usr/sbin:/sbin"),
        };

        assert!(shell_path_contains_dir_for_shell(
            &install_dir,
            shell.as_os_str(),
            SHELL_PROBE_TIMEOUT,
            Some(&probe_env),
        ));
    }

    #[test]
    #[cfg(unix)]
    fn terminates_background_descendant_when_shell_exits_with_error() {
        let Some(shell) = available_interactive_shell() else {
            return;
        };

        let temp = TempDir::new().unwrap();
        let home = temp.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let pid_file = temp.path().join("helper.pid");
        let rc = format!(
            "sleep 30 &\necho \"$!\" > '{}'\nexit 1\n",
            pid_file.display()
        );
        write_shell_rc(&home, &rc);

        let probe_env = ShellProbeEnv {
            home: &home,
            path: OsStr::new("/usr/bin:/bin:/usr/sbin:/sbin"),
        };

        let result = probe_shell_path(
            shell.as_os_str(),
            ShellProbeMode::InteractiveLogin,
            SHELL_PROBE_TIMEOUT,
            Some(&probe_env),
        );
        assert_eq!(result, None);

        let helper_pid: u32 = fs::read_to_string(&pid_file)
            .expect("helper pid file should be written")
            .trim()
            .parse()
            .expect("numeric helper pid");
        let _cleanup = PidCleanupGuard(helper_pid);

        assert!(
            wait_for_process_exit(helper_pid, Duration::from_millis(500)),
            "background descendant {helper_pid} should terminate after failed shell exit"
        );
    }

    #[test]
    #[cfg(unix)]
    fn times_out_when_interactive_shell_hangs() {
        let Some(shell) = available_interactive_shell() else {
            return;
        };

        let temp = TempDir::new().unwrap();
        let home = temp.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let pid_file = temp.path().join("sleep.pid");
        let rc = format!("sleep 30 &\necho \"$!\" > '{}'\nwait\n", pid_file.display());
        write_shell_rc(&home, &rc);

        let probe_env = ShellProbeEnv {
            home: &home,
            path: OsStr::new("/usr/bin:/bin:/usr/sbin:/sbin"),
        };

        let start = Instant::now();
        let result = probe_shell_path(
            shell.as_os_str(),
            ShellProbeMode::InteractiveLogin,
            Duration::from_millis(250),
            Some(&probe_env),
        );

        assert_eq!(result, None);
        assert!(
            start.elapsed() < Duration::from_secs(2),
            "hanging shell probe should abort near timeout, took {:?}",
            start.elapsed()
        );

        let sleep_pid: u32 = fs::read_to_string(&pid_file)
            .expect("sleep pid file should be written before timeout")
            .trim()
            .parse()
            .expect("numeric sleep pid");
        let _cleanup = PidCleanupGuard(sleep_pid);

        assert!(
            wait_for_process_exit(sleep_pid, Duration::from_millis(500)),
            "sleep descendant {sleep_pid} should terminate after probe timeout"
        );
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
    fn repairs_stale_local_brain_symlink() {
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
