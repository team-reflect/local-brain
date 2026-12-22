//! Interactive login shell `PATH` detection for checking whether `~/.local/bin`
//! is reachable from the user's shell, and for finding the `claude`/`codex`
//! CLIs, even when the packaged macOS app was launched from Finder/Dock with a
//! minimal process `PATH`.

use std::env;
use std::ffi::{OsStr, OsString};
#[cfg(unix)]
use std::io::Read;
#[cfg(unix)]
use std::os::fd::AsRawFd;
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::path::Path;
#[cfg(unix)]
use std::process::{Command, Stdio};
use std::time::Duration;
#[cfg(unix)]
use std::time::Instant;

use super::install::same_path;
#[cfg(unix)]
use crate::process_group::kill_process_group;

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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ShellProbeMode {
    InteractiveLogin,
    Login,
    Interactive,
}

impl ShellProbeMode {
    #[cfg(unix)]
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

pub(super) fn target_dir_on_path(dir: &Path) -> bool {
    process_path_contains_dir(dir) || shell_path_contains_dir(dir)
}

pub(super) fn path_list_contains_dir(dir: &Path, path: &OsStr) -> bool {
    env::split_paths(path).any(|entry| same_path(&entry, dir))
}

fn process_path_contains_dir(dir: &Path) -> bool {
    let Some(path) = env::var_os("PATH") else {
        return false;
    };
    path_list_contains_dir(dir, &path)
}

fn shell_path_contains_dir(dir: &Path) -> bool {
    user_shell_path().is_some_and(|path| path_list_contains_dir(dir, &path))
}

/// The `PATH` the user's own terminal would have, or `None` if their shell could
/// not report one. Runs shell startup files, so call it off the UI thread.
pub(crate) fn user_shell_path() -> Option<OsString> {
    user_shell_path_for_shell(&default_user_shell(), SHELL_PROBE_TIMEOUT, None)
}

fn default_user_shell() -> OsString {
    env::var_os("SHELL")
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| OsString::from("/bin/zsh"))
}

fn user_shell_path_for_shell(
    shell: &OsStr,
    timeout: Duration,
    probe_env: Option<&ShellProbeEnv<'_>>,
) -> Option<OsString> {
    // Packaged macOS apps launched from Finder/Dock inherit a minimal PATH.
    // Probe an interactive login shell first so both login profiles (~/.zprofile)
    // and interactive rc files (~/.zshrc, where PATH exports commonly live) load.
    // Fall back to a non-interactive login shell if interactive startup fails or
    // times out.
    let login = probe_shell_path(shell, ShellProbeMode::InteractiveLogin, timeout, probe_env)
        .or_else(|| probe_shell_path(shell, ShellProbeMode::Login, timeout, probe_env));
    if !is_bash_shell(shell) {
        return login;
    }

    // Unlike zsh, bash skips ~/.bashrc in login shells unless ~/.bash_profile
    // explicitly sources it, so also check a non-login interactive bash shell.
    let interactive = probe_shell_path(shell, ShellProbeMode::Interactive, timeout, probe_env);
    match (login, interactive) {
        (Some(login), Some(interactive)) => {
            env::join_paths(env::split_paths(&login).chain(env::split_paths(&interactive))).ok()
        }
        (login, interactive) => login.or(interactive),
    }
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
                    kill_process_group(pid);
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
                    kill_process_group(pid);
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
                kill_process_group(pid);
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

#[cfg(test)]
mod tests {
    use std::fs;

    use tempfile::TempDir;

    use super::*;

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

    fn shell_path_contains_dir_for_shell(
        dir: &Path,
        shell: &OsStr,
        timeout: Duration,
        probe_env: Option<&ShellProbeEnv<'_>>,
    ) -> bool {
        user_shell_path_for_shell(shell, timeout, probe_env)
            .is_some_and(|path| path_list_contains_dir(dir, &path))
    }

    /// nvm, pnpm, fnm, and mise add their bin directory in `~/.zshrc`.
    #[test]
    #[cfg(unix)]
    fn user_shell_path_starts_with_zshrc_entries_despite_noisy_startup() {
        let zsh = Path::new("/bin/zsh");
        if !zsh.is_file() {
            return;
        }

        let temp = TempDir::new().unwrap();
        let home = temp.path().join("home");
        let nvm_bin = home.join(".nvm/versions/node/v24.0.0/bin");
        fs::create_dir_all(&nvm_bin).unwrap();
        // The background job keeps the probe's stdout open after the shell exits.
        fs::write(home.join(".zprofile"), "echo 'welcome back'\nsleep 5 &!\n").unwrap();
        fs::write(
            home.join(".zshrc"),
            format!("export PATH=\"{}:$PATH\"\n", nvm_bin.display()),
        )
        .unwrap();
        let probe_env = ShellProbeEnv {
            home: &home,
            path: OsStr::new("/usr/bin:/bin:/usr/sbin:/sbin"),
        };

        let path =
            user_shell_path_for_shell(zsh.as_os_str(), SHELL_PROBE_TIMEOUT, Some(&probe_env))
                .unwrap();

        assert_eq!(env::split_paths(&path).next(), Some(nvm_bin));
        assert!(path_list_contains_dir(Path::new("/usr/bin"), &path));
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
}
