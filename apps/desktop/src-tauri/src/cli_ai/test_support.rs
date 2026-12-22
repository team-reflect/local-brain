//! Helpers shared by the CLI AI module tests.

#[cfg(unix)]
use std::fs;
#[cfg(unix)]
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::process::Command;

use super::CliAiEvent;

/// Install an executable shell script named `name`. A child process does
/// the copy so no writable descriptor can leak into a concurrently forked
/// test process, which would make running the script fail with `ETXTBSY`.
#[cfg(unix)]
pub(super) fn install_script(dir: &Path, name: &str, script: &str) -> PathBuf {
    let source = dir.join(format!("{name}.source"));
    let target = dir.join(name);
    fs::write(&source, script).unwrap();
    let status = Command::new("/bin/sh")
        .args(["-c", "cp \"$1\" \"$2\" && chmod 755 \"$2\"", "sh"])
        .args([&source, &target])
        .status()
        .unwrap();
    assert!(status.success());
    target
}

pub(super) fn text_delta(text: &str) -> CliAiEvent {
    CliAiEvent::TextDelta {
        text: text.to_string(),
    }
}
