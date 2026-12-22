//! Output discipline for the CLI: **stdout carries data only**, stderr carries
//! diagnostics and human-readable status. `--json` emits stable camelCase JSON
//! (snapshot-tested); without it, commands print a compact human summary. Both
//! draw from the same value so the contract can't drift.

use crate::error::CliError;

/// Write a line to stdout. A reader that closed the pipe early (`| head -1`) is not
/// an error: the command still finishes its work and exits normally.
pub fn write_stdout_line(line: std::fmt::Arguments<'_>) {
    use std::io::{ErrorKind, Write};
    match writeln!(std::io::stdout(), "{line}") {
        Err(err) if err.kind() != ErrorKind::BrokenPipe => {
            panic!("failed printing to stdout: {err}")
        }
        _ => {}
    }
}

/// Shadows std's `println!` across the crate, which panics on a closed pipe.
macro_rules! println {
    ($($arg:tt)*) => {
        $crate::output::write_stdout_line(format_args!($($arg)*))
    };
}

/// Print a JSON value to stdout (the data channel). Pretty-printed for humans
/// and stable for snapshot tests.
pub fn print_json(value: &serde_json::Value) -> Result<(), CliError> {
    println!("{}", serde_json::to_string_pretty(value)?);
    Ok(())
}

/// A diagnostic line on stderr — never part of the data contract.
pub fn diag(message: &str) {
    eprintln!("brain: {message}");
}
