//! Subprocess primitives shared by CLI probes and runs.

use std::ffi::OsStr;
use std::io::Read;
use std::path::Path;
use std::process::{Command, ExitStatus, Output, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use super::CliAiProvider;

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
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(CommandRunError::Io)?;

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
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(CommandRunError::TimedOut);
                }
                thread::sleep(POLL_INTERVAL);
            }
            Err(err) => {
                let _ = child.kill();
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
}
