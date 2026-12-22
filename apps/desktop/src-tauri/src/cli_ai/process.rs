//! Subprocess primitives shared by CLI probes and runs.

use std::ffi::OsStr;
use std::io::Read;
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, ExitStatus, Output, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use super::CliAiProvider;
#[cfg(unix)]
use crate::process_group::kill_process_group;

pub(super) const POLL_INTERVAL: Duration = Duration::from_millis(25);

/// Base command for running `provider`'s CLI. Claude runs drop `CLAUDECODE`,
/// which marks a process as nested inside another Claude Code session.
pub(super) fn provider_command(
    provider: CliAiProvider,
    binary: &Path,
    run_path: &OsStr,
) -> Command {
    let mut cmd = Command::new(binary);
    cmd.env("PATH", run_path);
    if provider == CliAiProvider::Claude {
        cmd.env_remove("CLAUDECODE");
    }
    cmd
}

/// Spawn `cmd` in its own process group so [`kill_tree`] reaches the programs
/// it starts: npm's `codex` is a script that runs the real binary as a child.
pub(super) fn spawn_group_leader(cmd: &mut Command) -> std::io::Result<Child> {
    #[cfg(unix)]
    cmd.process_group(0);
    cmd.spawn()
}

/// Kill a child from [`spawn_group_leader`] and everything it started. The
/// child must not have been reaped yet.
pub(super) fn kill_tree(child: &mut Child) {
    #[cfg(unix)]
    kill_process_group(child.id());
    let _ = child.kill();
}

#[derive(Debug)]
pub(super) enum CommandRunError {
    Io(std::io::Error),
    TimedOut,
}

fn recv_before_deadline(
    rx: mpsc::Receiver<Vec<u8>>,
    deadline: Instant,
) -> Result<Vec<u8>, CommandRunError> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    match rx.recv_timeout(remaining) {
        Ok(bytes) => Ok(bytes),
        Err(mpsc::RecvTimeoutError::Timeout) => Err(CommandRunError::TimedOut),
        Err(mpsc::RecvTimeoutError::Disconnected) => Ok(Vec::new()),
    }
}

pub(super) fn run_command_with_timeout(
    cmd: &mut Command,
    timeout: Duration,
) -> Result<Output, CommandRunError> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = spawn_group_leader(cmd).map_err(CommandRunError::Io)?;

    let mut stdout = child.stdout.take();
    let mut stderr = child.stderr.take();

    let (stdout_tx, stdout_rx) = mpsc::channel();
    let (stderr_tx, stderr_rx) = mpsc::channel();

    thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(ref mut pipe) = stdout {
            let _ = pipe.read_to_end(&mut buf);
        }
        let _ = stdout_tx.send(buf);
    });
    thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(ref mut pipe) = stderr {
            let _ = pipe.read_to_end(&mut buf);
        }
        let _ = stderr_tx.send(buf);
    });

    let deadline = Instant::now() + timeout;
    let status: ExitStatus = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    kill_tree(&mut child);
                    let _ = child.wait();
                    return Err(CommandRunError::TimedOut);
                }
                thread::sleep(POLL_INTERVAL);
            }
            Err(err) => {
                kill_tree(&mut child);
                let _ = child.wait();
                return Err(CommandRunError::Io(err));
            }
        }
    };

    let stdout_bytes = recv_before_deadline(stdout_rx, deadline)?;
    let stderr_bytes = recv_before_deadline(stderr_rx, deadline)?;

    Ok(Output {
        status,
        stdout: stdout_bytes,
        stderr: stderr_bytes,
    })
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    use std::fs;

    #[cfg(unix)]
    use tempfile::TempDir;

    #[cfg(unix)]
    use super::super::test_support::shell;
    use super::*;

    #[test]
    fn only_claude_commands_drop_the_nested_session_marker() {
        let drops_marker = |provider| {
            provider_command(provider, Path::new("cli"), OsStr::new("/bin"))
                .get_envs()
                .any(|(key, value)| key == "CLAUDECODE" && value.is_none())
        };
        assert!(drops_marker(CliAiProvider::Claude));
        assert!(!drops_marker(CliAiProvider::Codex));
    }

    #[test]
    #[cfg(unix)]
    fn command_timeout_kills_the_whole_process_group() {
        let dir = TempDir::new().unwrap();
        // The helper holds the FIFO's write end open for as long as it lives.
        let fifo = dir.path().join("alive");
        assert!(Command::new("/usr/bin/mkfifo")
            .arg(&fifo)
            .status()
            .unwrap()
            .success());
        let reader_path = fifo.clone();
        let reader = thread::spawn(move || {
            let mut text = String::new();
            fs::File::open(reader_path)
                .unwrap()
                .read_to_string(&mut text)
                .unwrap();
            text
        });
        let mut cmd = shell(&format!(
            "(exec 3>'{}'; echo started >&3; sleep 30 && echo ran to completion >&3) & wait",
            fifo.display()
        ));

        let started_at = Instant::now();
        let result = run_command_with_timeout(&mut cmd, Duration::from_secs(1));

        assert!(matches!(result, Err(CommandRunError::TimedOut)));
        assert_eq!(reader.join().unwrap(), "started\n");
        assert!(started_at.elapsed() < Duration::from_secs(15));
    }
}
