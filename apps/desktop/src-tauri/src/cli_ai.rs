//! Native CLI AI runner for locally installed Claude Code (`claude`) and
//! Codex (`codex`) CLIs.
//!
//! Local Brain delegates model execution to the user's existing local CLI
//! subscriptions rather than storing provider API keys in the OS keychain.
//! Detection and streaming runs execute off the main thread with an enriched
//! `PATH` (process `PATH` + login shell `PATH` + common macOS/Unix install
//! directories) so `#!/usr/bin/env node` shims continue working when the app
//! is launched from Finder or the Dock.

use std::collections::{HashMap, HashSet};
use std::env;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::iter;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Output, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, State};
use tempfile::TempDir;

use crate::error::{AppError, AppResult};

const LOGIN_SHELL_TIMEOUT: Duration = Duration::from_secs(3);
const VERSION_TIMEOUT: Duration = Duration::from_secs(5);
const AUTH_STATUS_TIMEOUT: Duration = Duration::from_secs(10);
const POLL_INTERVAL: Duration = Duration::from_millis(25);
const STDERR_DRAIN_GRACE: Duration = Duration::from_millis(250);
const MAX_STDERR_BYTES: usize = 64 * 1024;

const CLAUDE_INSTALL_HINT: &str = "Install Claude Code CLI and run `claude auth login`.";
const CLAUDE_LOGIN_HINT: &str = "Not signed in. Run `claude auth login` in your terminal.";
const CODEX_INSTALL_HINT: &str = "Install Codex CLI and run `codex login`.";
const CODEX_LOGIN_HINT: &str = "Not signed in. Run `codex login` in your terminal.";

/// Supported local CLI AI providers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CliAiProvider {
    Claude,
    Codex,
}

impl CliAiProvider {
    pub fn id(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
        }
    }

    pub fn binary_name(self) -> &'static str {
        self.id()
    }

    fn display_name(self) -> &'static str {
        match self {
            Self::Claude => "Claude CLI",
            Self::Codex => "Codex CLI",
        }
    }

    fn install_hint(self) -> &'static str {
        match self {
            Self::Claude => CLAUDE_INSTALL_HINT,
            Self::Codex => CODEX_INSTALL_HINT,
        }
    }

    /// Subcommand that reports whether the CLI is signed in.
    fn auth_status_args(self) -> [&'static str; 2] {
        match self {
            Self::Claude => ["auth", "status"],
            Self::Codex => ["login", "status"],
        }
    }

    fn parse_auth_status(self, stdout: &str, stderr: &str, success: bool) -> AuthCheckResult {
        match self {
            Self::Claude => parse_claude_auth_status(stdout, stderr, success),
            Self::Codex => parse_codex_login_status(stdout, stderr, success),
        }
    }
}

/// Detection result for both supported local AI CLIs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliAiDetection {
    pub claude: CliAgentStatus,
    pub codex: CliAgentStatus,
}

/// Availability and authentication status for a single local AI CLI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliAgentStatus {
    pub id: String,
    pub installed: bool,
    pub authenticated: bool,
    pub available: bool,
    pub binary_path: Option<String>,
    pub version: Option<String>,
    pub auth_summary: Option<String>,
    pub detail: Option<String>,
}

/// Request payload for `cli_ai_start`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliAiStartRequest {
    pub run_id: String,
    pub provider: CliAiProvider,
    pub binary_path: Option<String>,
    pub model: Option<String>,
    pub system: Option<String>,
    pub prompt: String,
    pub json_schema: Option<String>,
}

/// Streaming events emitted on `cli-ai:{run_id}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum CliAiEvent {
    TextDelta {
        text: String,
    },
    Done {
        text: String,
        model: Option<String>,
        input_tokens: Option<u64>,
        output_tokens: Option<u64>,
    },
    Error {
        message: String,
    },
}

struct ActiveRun {
    cancelled: AtomicBool,
    child: Mutex<Option<Child>>,
}

impl ActiveRun {
    fn new() -> Self {
        Self {
            cancelled: AtomicBool::new(false),
            child: Mutex::new(None),
        }
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        let mut guard = self
            .child
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(child) = guard.as_mut() {
            let _ = child.kill();
        }
    }
}

/// Process-wide registry of in-flight CLI AI runs, keyed by `run_id`.
#[derive(Default)]
pub struct CliAiState {
    runs: Arc<Mutex<HashMap<String, Arc<ActiveRun>>>>,
}

fn lock_runs(
    runs: &Mutex<HashMap<String, Arc<ActiveRun>>>,
) -> MutexGuard<'_, HashMap<String, Arc<ActiveRun>>> {
    runs.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn remove_run_if_owned(
    runs: &Mutex<HashMap<String, Arc<ActiveRun>>>,
    run_id: &str,
    expected: &Arc<ActiveRun>,
) {
    let mut map = lock_runs(runs);
    if map
        .get(run_id)
        .is_some_and(|current| Arc::ptr_eq(current, expected))
    {
        map.remove(run_id);
    }
}

struct RunCleanupGuard {
    runs: Arc<Mutex<HashMap<String, Arc<ActiveRun>>>>,
    run_id: String,
    active_run: Arc<ActiveRun>,
}

impl Drop for RunCleanupGuard {
    fn drop(&mut self) {
        remove_run_if_owned(&self.runs, &self.run_id, &self.active_run);
    }
}

/// Detect locally installed Claude Code and Codex CLIs and verify their auth
/// status in parallel off the main thread.
#[tauri::command]
pub async fn cli_ai_detect(
    claude_path: Option<String>,
    codex_path: Option<String>,
) -> AppResult<CliAiDetection> {
    tauri::async_runtime::spawn_blocking(move || detect_all(claude_path, codex_path))
        .await
        .map_err(|err| AppError::io(format!("CLI AI detection task failed: {err}")))
}

/// Start a streaming CLI AI run in a background worker thread.
///
/// Events are emitted to the frontend on `cli-ai:{run_id}`. Fails fast with
/// `AppError::NotFound` if the configured or discovered CLI binary is missing.
#[tauri::command]
pub async fn cli_ai_start(
    app: AppHandle,
    state: State<'_, CliAiState>,
    request: CliAiStartRequest,
) -> AppResult<()> {
    let run_id = request.run_id.trim().to_string();
    if run_id.is_empty() {
        return Err(AppError::parse("CLI AI runId must not be empty"));
    }

    let active_run = Arc::new(ActiveRun::new());
    {
        let mut runs = lock_runs(&state.runs);
        if runs.contains_key(&run_id) {
            return Err(AppError::parse(format!(
                "CLI AI run '{run_id}' is already active"
            )));
        }
        runs.insert(run_id.clone(), Arc::clone(&active_run));
    }

    let provider = request.provider;
    let custom_path = request.binary_path.clone();
    let resolve_result = tauri::async_runtime::spawn_blocking(move || {
        let base_path = runtime_enriched_path();
        let resolved = resolve_binary(provider.binary_name(), custom_path.as_deref(), &base_path)?;
        let run_path = prepend_parent_dir(&base_path, &resolved);
        Ok::<_, AppError>((resolved, run_path))
    })
    .await
    .map_err(|err| AppError::io(format!("Failed to resolve CLI binary: {err}")))
    .and_then(|inner| inner);

    let (binary_path, enriched_path) = match resolve_result {
        Ok(resolved) => resolved,
        Err(err) => {
            remove_run_if_owned(&state.runs, &run_id, &active_run);
            return Err(err);
        }
    };

    if active_run.is_cancelled() {
        remove_run_if_owned(&state.runs, &run_id, &active_run);
        let _ = app.emit(
            &format!("cli-ai:{run_id}"),
            &CliAiEvent::Error {
                message: "Cancelled.".to_string(),
            },
        );
        return Ok(());
    }

    let runs = Arc::clone(&state.runs);
    let run_id_for_cleanup = run_id.clone();
    let active_run_for_cleanup = Arc::clone(&active_run);
    let spawn_result = thread::Builder::new()
        .name(format!("cli-ai-{}", provider.id()))
        .spawn(move || {
            let _guard = RunCleanupGuard {
                runs,
                run_id: run_id.clone(),
                active_run: Arc::clone(&active_run),
            };
            let event_name = format!("cli-ai:{run_id}");
            run_cli_worker(
                |event| {
                    let _ = app.emit(&event_name, &event);
                },
                &active_run,
                &request,
                &binary_path,
                &enriched_path,
            );
        });

    if let Err(err) = spawn_result {
        remove_run_if_owned(&state.runs, &run_id_for_cleanup, &active_run_for_cleanup);
        return Err(AppError::io(format!(
            "Could not spawn CLI AI worker thread: {err}"
        )));
    }

    Ok(())
}

/// Cancel an in-flight CLI AI run by `run_id`.
///
/// Succeeds even if the run has already completed or never existed. Keeps the
/// `run_id` reserved until the worker finishes emitting and drops its cleanup
/// guard, preventing late events from colliding with a reused `run_id`.
#[tauri::command]
pub fn cli_ai_cancel(state: State<'_, CliAiState>, run_id: String) -> AppResult<()> {
    let trimmed = run_id.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let active = lock_runs(&state.runs).get(trimmed).cloned();
    if let Some(run) = active {
        run.cancel();
    }
    Ok(())
}

fn detect_all(claude_path: Option<String>, codex_path: Option<String>) -> CliAiDetection {
    let enriched_path = runtime_enriched_path();

    thread::scope(|scope| {
        let claude_handle = scope.spawn(|| {
            detect_provider(
                CliAiProvider::Claude,
                claude_path.as_deref(),
                &enriched_path,
            )
        });
        let codex_handle = scope
            .spawn(|| detect_provider(CliAiProvider::Codex, codex_path.as_deref(), &enriched_path));

        let claude = claude_handle.join().unwrap_or_else(|_| {
            missing_status(
                CliAiProvider::Claude,
                "Failed to inspect Claude Code CLI.".to_string(),
            )
        });
        let codex = codex_handle.join().unwrap_or_else(|_| {
            missing_status(
                CliAiProvider::Codex,
                "Failed to inspect Codex CLI.".to_string(),
            )
        });

        CliAiDetection { claude, codex }
    })
}

fn missing_status(provider: CliAiProvider, detail: String) -> CliAgentStatus {
    CliAgentStatus {
        id: provider.id().to_string(),
        installed: false,
        authenticated: false,
        available: false,
        binary_path: None,
        version: None,
        auth_summary: None,
        detail: Some(detail),
    }
}

fn detect_provider(
    provider: CliAiProvider,
    custom_path: Option<&str>,
    enriched_path: &OsStr,
) -> CliAgentStatus {
    let binary = match resolve_binary(provider.binary_name(), custom_path, enriched_path) {
        Ok(path) => path,
        Err(err) => {
            let detail = if non_empty_trimmed(custom_path).is_some() {
                err.to_string()
            } else {
                provider.install_hint().to_string()
            };
            return missing_status(provider, detail);
        }
    };

    let run_path = prepend_parent_dir(enriched_path, &binary);
    let version = probe_version(provider, &binary, &run_path);
    let auth = check_auth(provider, &binary, &run_path);

    CliAgentStatus {
        id: provider.id().to_string(),
        installed: true,
        authenticated: auth.authenticated,
        available: auth.authenticated,
        binary_path: Some(binary.display().to_string()),
        version,
        auth_summary: auth.auth_summary,
        detail: auth.detail,
    }
}

/// Base command for running `provider`'s CLI. Claude runs drop `CLAUDECODE`,
/// which marks a process as nested inside another Claude Code session.
fn provider_command(provider: CliAiProvider, binary: &Path, run_path: &OsStr) -> Command {
    let mut cmd = Command::new(binary);
    cmd.env("PATH", run_path);
    if provider == CliAiProvider::Claude {
        cmd.env_remove("CLAUDECODE");
    }
    cmd
}

fn check_auth(provider: CliAiProvider, binary: &Path, run_path: &OsStr) -> AuthCheckResult {
    let mut cmd = provider_command(provider, binary, run_path);
    cmd.args(provider.auth_status_args())
        .current_dir(env::temp_dir());
    match run_command_with_timeout(&mut cmd, AUTH_STATUS_TIMEOUT) {
        Ok(output) => provider.parse_auth_status(
            &String::from_utf8_lossy(&output.stdout),
            &String::from_utf8_lossy(&output.stderr),
            output.status.success(),
        ),
        Err(err) => auth_check_failure(provider, err),
    }
}

fn auth_check_failure(provider: CliAiProvider, err: CommandRunError) -> AuthCheckResult {
    let subcommand = provider.auth_status_args().join(" ");
    let command = format!("{} {subcommand}", provider.binary_name());
    AuthCheckResult::unauthenticated(match err {
        CommandRunError::TimedOut => format!(
            "Timed out checking {} {subcommand}. Run `{command}` in your terminal.",
            provider.display_name()
        ),
        CommandRunError::Io(err) => format!("Could not run `{command}`: {err}"),
    })
}

fn probe_version(provider: CliAiProvider, binary: &Path, run_path: &OsStr) -> Option<String> {
    let mut cmd = provider_command(provider, binary, run_path);
    cmd.arg("--version").current_dir(env::temp_dir());
    let output = run_command_with_timeout(&mut cmd, VERSION_TIMEOUT).ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    stdout
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(ToOwned::to_owned)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct AuthCheckResult {
    authenticated: bool,
    auth_summary: Option<String>,
    detail: Option<String>,
}

impl AuthCheckResult {
    fn authenticated(summary: String) -> Self {
        Self {
            authenticated: true,
            auth_summary: Some(summary),
            detail: None,
        }
    }

    fn unauthenticated(detail: impl Into<String>) -> Self {
        Self {
            authenticated: false,
            auth_summary: None,
            detail: Some(detail.into()),
        }
    }
}

fn parse_claude_auth_status(stdout: &str, stderr: &str, _success: bool) -> AuthCheckResult {
    let parsed = extract_json_object(stdout).or_else(|| extract_json_object(stderr));
    if let Some(value) = parsed {
        if let Some(logged_in) = value.get("loggedIn").and_then(Value::as_bool) {
            if logged_in {
                let summary = format_claude_auth_summary(&value);
                return AuthCheckResult::authenticated(summary);
            }
            return AuthCheckResult::unauthenticated(CLAUDE_LOGIN_HINT);
        }
    }

    let combined_lower = format!("{stdout}\n{stderr}").to_lowercase();
    if combined_lower.contains("unknown command")
        || combined_lower.contains("unrecognized")
        || combined_lower.contains("unknown option")
    {
        return AuthCheckResult::unauthenticated(
            "Installed Claude CLI does not support `claude auth status`. Update Claude Code CLI and run `claude auth login`.",
        );
    }

    AuthCheckResult::unauthenticated(CLAUDE_LOGIN_HINT)
}

fn format_claude_auth_summary(value: &Value) -> String {
    let subscription = value
        .get("subscriptionType")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let auth_method = value
        .get("authMethod")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let sub_label = subscription.map(|sub| {
        let lower = sub.to_lowercase();
        match lower.as_str() {
            "max" => "Claude Max".to_string(),
            "pro" => "Claude Pro".to_string(),
            "team" => "Claude Team".to_string(),
            "enterprise" => "Claude Enterprise".to_string(),
            _ if lower.starts_with("claude") => sub.to_string(),
            _ => {
                let mut chars = sub.chars();
                match chars.next() {
                    Some(first) => format!("Claude {}{}", first.to_uppercase(), chars.as_str()),
                    None => "Claude".to_string(),
                }
            }
        }
    });

    match (sub_label, auth_method) {
        (Some(sub), Some(method)) => format!("{sub} ({method})"),
        (Some(sub), None) => sub,
        (None, Some(method)) => format!("Signed in via {method}"),
        (None, None) => "Signed in".to_string(),
    }
}

fn extract_json_object(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(value @ Value::Object(_)) = serde_json::from_str::<Value>(trimmed) {
        return Some(value);
    }

    let mut fallback: Option<Value> = None;
    for (start, ch) in trimmed.char_indices() {
        if ch != '{' {
            continue;
        }
        let Some(end) = find_balanced_json_object_end(trimmed, start) else {
            continue;
        };
        if let Ok(value @ Value::Object(_)) = serde_json::from_str::<Value>(&trimmed[start..=end]) {
            if value.get("loggedIn").is_some() {
                return Some(value);
            }
            if fallback.is_none() {
                fallback = Some(value);
            }
        }
    }
    fallback
}

fn find_balanced_json_object_end(input: &str, start: usize) -> Option<usize> {
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;

    for (offset, ch) in input[start..].char_indices() {
        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }

        match ch {
            '"' => in_string = true,
            '{' => depth += 1,
            '}' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return Some(start + offset);
                }
            }
            _ => {}
        }
    }
    None
}

fn parse_codex_login_status(stdout: &str, stderr: &str, success: bool) -> AuthCheckResult {
    if success {
        for text in [stdout, stderr] {
            for line in text.lines().map(str::trim).filter(|l| !l.is_empty()) {
                let lower = line.to_lowercase();
                if lower.contains("logged in") && !lower.contains("not logged in") {
                    return AuthCheckResult::authenticated(line.to_string());
                }
            }
        }
    }
    AuthCheckResult::unauthenticated(CODEX_LOGIN_HINT)
}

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
fn runtime_enriched_path() -> OsString {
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

fn prepend_parent_dir(base_path: &OsStr, binary: &Path) -> OsString {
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

fn resolve_binary(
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

fn non_empty_trimmed(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|s| !s.is_empty())
}

#[derive(Debug)]
enum CommandRunError {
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

fn run_command_with_timeout(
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

fn build_claude_args(request: &CliAiStartRequest) -> Vec<String> {
    let mut args = vec![
        "-p".to_string(),
        "--output-format".to_string(),
        "stream-json".to_string(),
        "--verbose".to_string(),
        "--include-partial-messages".to_string(),
        "--tools".to_string(),
        String::new(),
        "--strict-mcp-config".to_string(),
        "--no-session-persistence".to_string(),
        "--disable-slash-commands".to_string(),
        "--setting-sources".to_string(),
        String::new(),
    ];
    if let Some(system) = non_empty_trimmed(request.system.as_deref()) {
        args.push("--system-prompt".to_string());
        args.push(system.to_string());
    }
    if let Some(model) = non_empty_trimmed(request.model.as_deref()) {
        args.push("--model".to_string());
        args.push(model.to_string());
    }
    if let Some(schema) = non_empty_trimmed(request.json_schema.as_deref()) {
        args.push("--json-schema".to_string());
        args.push(schema.to_string());
    }
    args
}

fn build_codex_args(
    request: &CliAiStartRequest,
    workdir: &Path,
    schema_path: Option<&Path>,
) -> Vec<String> {
    let mut args = vec![
        "exec".to_string(),
        "--json".to_string(),
        "--ephemeral".to_string(),
        "--skip-git-repo-check".to_string(),
        "--sandbox".to_string(),
        "read-only".to_string(),
        "-C".to_string(),
        workdir.display().to_string(),
        "-c".to_string(),
        "mcp_servers={}".to_string(),
    ];
    if let Some(model) = non_empty_trimmed(request.model.as_deref()) {
        args.push("--model".to_string());
        args.push(model.to_string());
    }
    if let Some(path) = schema_path {
        args.push("--output-schema".to_string());
        args.push(path.display().to_string());
    }
    args.push("-".to_string());
    args
}

fn build_codex_stdin(system: Option<&str>, prompt: &str) -> String {
    match non_empty_trimmed(system) {
        Some(system) => format!("{system}\n\n---\n\n{prompt}"),
        None => prompt.to_string(),
    }
}

fn read_bounded_and_drain_into(mut reader: impl Read, max_bytes: usize, captured: &Mutex<Vec<u8>>) {
    let mut chunk = [0u8; 4096];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                let mut guard = captured
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if guard.len() < max_bytes {
                    let remaining = max_bytes - guard.len();
                    guard.extend_from_slice(&chunk[..n.min(remaining)]);
                }
            }
            Err(_) => break,
        }
    }
}

#[cfg(test)]
fn read_bounded_and_drain(reader: impl Read, max_bytes: usize) -> Vec<u8> {
    let captured = Mutex::new(Vec::new());
    read_bounded_and_drain_into(reader, max_bytes, &captured);
    captured
        .into_inner()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn wait_for_active_child(active_run: &ActiveRun) -> Option<ExitStatus> {
    loop {
        let state = {
            let mut guard = active_run
                .child
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let child = guard.as_mut()?;
            if active_run.is_cancelled() {
                let _ = child.kill();
            }
            match child.try_wait() {
                Ok(Some(status)) => {
                    *guard = None;
                    Some(Ok(status))
                }
                Ok(None) => None,
                Err(_) => {
                    *guard = None;
                    Some(Err(()))
                }
            }
        };

        match state {
            Some(Ok(status)) => return Some(status),
            Some(Err(())) => return None,
            None => thread::sleep(POLL_INTERVAL),
        }
    }
}

/// Run the CLI to completion, reporting streamed output and the final `Done`
/// or `Error` event through `emit`.
fn run_cli_worker(
    emit: impl Fn(CliAiEvent),
    active_run: &ActiveRun,
    request: &CliAiStartRequest,
    binary_path: &Path,
    enriched_path: &OsStr,
) {
    if active_run.is_cancelled() {
        emit(CliAiEvent::Error {
            message: "Cancelled.".to_string(),
        });
        return;
    }

    let temp_dir = match TempDir::new() {
        Ok(dir) => dir,
        Err(err) => {
            emit(CliAiEvent::Error {
                message: format!("Could not create isolated workspace for CLI AI run: {err}"),
            });
            return;
        }
    };

    let (args, stdin_payload) = match request.provider {
        CliAiProvider::Claude => (build_claude_args(request), request.prompt.clone()),
        CliAiProvider::Codex => {
            let schema_path = match non_empty_trimmed(request.json_schema.as_deref()) {
                Some(schema) => {
                    let path = temp_dir.path().join("output-schema.json");
                    if let Err(err) = fs::write(&path, schema) {
                        emit(CliAiEvent::Error {
                            message: format!("Could not write Codex output schema: {err}"),
                        });
                        return;
                    }
                    Some(path)
                }
                None => None,
            };
            let args = build_codex_args(request, temp_dir.path(), schema_path.as_deref());
            let stdin_payload = build_codex_stdin(request.system.as_deref(), &request.prompt);
            (args, stdin_payload)
        }
    };

    let mut cmd = provider_command(request.provider, binary_path, enriched_path);
    cmd.args(&args)
        .current_dir(temp_dir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(err) => {
            emit(CliAiEvent::Error {
                message: format!("Could not start `{}`: {err}", binary_path.display()),
            });
            return;
        }
    };

    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    {
        let mut guard = active_run
            .child
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if active_run.is_cancelled() {
            let _ = child.kill();
            let _ = child.wait();
            emit(CliAiEvent::Error {
                message: "Cancelled.".to_string(),
            });
            return;
        }
        *guard = Some(child);
    }

    let _stdin_thread = thread::spawn(move || {
        if let Some(mut pipe) = stdin {
            let _ = pipe.write_all(stdin_payload.as_bytes());
        }
    });

    let stderr_captured = Arc::new(Mutex::new(Vec::new()));
    let stderr_captured_worker = Arc::clone(&stderr_captured);
    let (stderr_done_tx, stderr_done_rx) = mpsc::channel::<()>();
    let _stderr_thread = thread::spawn(move || {
        if let Some(pipe) = stderr {
            read_bounded_and_drain_into(pipe, MAX_STDERR_BYTES, &stderr_captured_worker);
        }
        let _ = stderr_done_tx.send(());
    });

    let requested_model = non_empty_trimmed(request.model.as_deref()).map(ToOwned::to_owned);
    let mut claude_parser = ClaudeStreamParser::new(requested_model.clone());
    let mut codex_parser = CodexStreamParser::new(requested_model);

    if let Some(pipe) = stdout {
        let reader = BufReader::new(pipe);
        for line in reader.lines() {
            if active_run.is_cancelled() {
                break;
            }
            let Ok(line) = line else {
                break;
            };
            let events = match request.provider {
                CliAiProvider::Claude => claude_parser.parse_line(&line),
                CliAiProvider::Codex => codex_parser.parse_line(&line),
            };
            for event in events {
                emit(event);
            }
        }
    }

    let exit_status = wait_for_active_child(active_run);

    // Give stderr a brief grace window to flush EOF after the child exits, but
    // never block indefinitely if an inherited helper keeps stderr open or the
    // run was cancelled.
    if !active_run.is_cancelled() {
        let _ = stderr_done_rx.recv_timeout(STDERR_DRAIN_GRACE);
    }
    let stderr_text = {
        let guard = stderr_captured
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        String::from_utf8_lossy(&guard).into_owned()
    };

    let (terminal_emitted, full_text, model, input_tokens, output_tokens, diagnostic_error) =
        match request.provider {
            CliAiProvider::Claude => (
                claude_parser.terminal_emitted,
                claude_parser.full_text,
                claude_parser.model,
                claude_parser.input_tokens,
                claude_parser.output_tokens,
                None,
            ),
            CliAiProvider::Codex => (
                codex_parser.terminal_emitted,
                codex_parser.full_text,
                codex_parser.model,
                codex_parser.input_tokens,
                codex_parser.output_tokens,
                codex_parser.last_error,
            ),
        };

    if terminal_emitted {
        return;
    }

    if active_run.is_cancelled() {
        emit(CliAiEvent::Error {
            message: "Cancelled.".to_string(),
        });
        return;
    }

    if exit_status.is_some_and(|status| status.success()) && !full_text.is_empty() {
        emit(CliAiEvent::Done {
            text: full_text,
            model,
            input_tokens,
            output_tokens,
        });
        return;
    }

    let message = diagnostic_error
        .unwrap_or_else(|| format_process_failure(request.provider, exit_status, &stderr_text));
    emit(CliAiEvent::Error { message });
}

fn format_process_failure(
    provider: CliAiProvider,
    exit_status: Option<ExitStatus>,
    stderr: &str,
) -> String {
    let summary = summarize_stderr(stderr);
    let name = provider.display_name();

    if let Some(summary) = summary {
        return summary;
    }

    match exit_status.and_then(|status| status.code()) {
        Some(0) => format!("{name} exited without producing a response."),
        Some(code) => format!("{name} exited with status code {code}."),
        None => format!("{name} terminated unexpectedly."),
    }
}

fn summarize_stderr(stderr: &str) -> Option<String> {
    let lines: Vec<&str> = stderr
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    if lines.is_empty() {
        return None;
    }
    let joined = if lines.len() <= 4 {
        lines.join("\n")
    } else {
        lines[lines.len() - 4..].join("\n")
    };
    let max_chars = 600;
    if joined.chars().count() > max_chars {
        let truncated: String = joined.chars().take(max_chars).collect();
        Some(format!("{truncated}…"))
    } else {
        Some(joined)
    }
}

/// Stateful JSONL parser for `claude -p --output-format stream-json --verbose
/// --include-partial-messages`.
struct ClaudeStreamParser {
    full_text: String,
    assistant_fallback_text: String,
    model: Option<String>,
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    terminal_emitted: bool,
}

impl ClaudeStreamParser {
    fn new(requested_model: Option<String>) -> Self {
        Self {
            full_text: String::new(),
            assistant_fallback_text: String::new(),
            model: requested_model,
            input_tokens: None,
            output_tokens: None,
            terminal_emitted: false,
        }
    }

    fn parse_line(&mut self, line: &str) -> Vec<CliAiEvent> {
        let trimmed = line.trim();
        if trimmed.is_empty() || !trimmed.starts_with('{') {
            return Vec::new();
        }
        let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
            return Vec::new();
        };

        match value.get("type").and_then(Value::as_str) {
            Some("system") => {
                if let Some(model) = non_empty_json_str(value.get("model")) {
                    self.model = Some(model.to_string());
                }
                Vec::new()
            }
            Some("stream_event") => self.handle_stream_event(&value),
            Some("assistant") => {
                if let Some(message) = value.get("message") {
                    if let Some(model) = non_empty_json_str(message.get("model")) {
                        self.model = Some(model.to_string());
                    }
                    if let Some(text) = extract_content_blocks_text(message.get("content")) {
                        if !text.is_empty() {
                            self.assistant_fallback_text = text;
                        }
                    }
                }
                Vec::new()
            }
            Some("result") => self.handle_result(&value),
            _ => Vec::new(),
        }
    }

    fn handle_stream_event(&mut self, value: &Value) -> Vec<CliAiEvent> {
        let Some(event) = value.get("event") else {
            return Vec::new();
        };
        match event.get("type").and_then(Value::as_str) {
            Some("message_start") => {
                if let Some(message) = event.get("message") {
                    if let Some(model) = non_empty_json_str(message.get("model")) {
                        self.model = Some(model.to_string());
                    }
                    if let Some(input) = message
                        .get("usage")
                        .and_then(|u| u.get("input_tokens"))
                        .and_then(Value::as_u64)
                    {
                        self.input_tokens = Some(input);
                    }
                }
                Vec::new()
            }
            Some("content_block_delta") => {
                let Some(delta) = event.get("delta") else {
                    return Vec::new();
                };
                if delta.get("type").and_then(Value::as_str) == Some("text_delta") {
                    if let Some(text) = delta.get("text").and_then(Value::as_str) {
                        if !text.is_empty() {
                            self.full_text.push_str(text);
                            return vec![CliAiEvent::TextDelta {
                                text: text.to_string(),
                            }];
                        }
                    }
                }
                Vec::new()
            }
            Some("message_delta") => {
                if let Some(output) = event
                    .get("usage")
                    .and_then(|u| u.get("output_tokens"))
                    .and_then(Value::as_u64)
                {
                    self.output_tokens = Some(output);
                }
                Vec::new()
            }
            _ => Vec::new(),
        }
    }

    fn handle_result(&mut self, value: &Value) -> Vec<CliAiEvent> {
        if self.model.is_none() {
            if let Some(model_usage) = value.get("modelUsage").and_then(Value::as_object) {
                if let Some(model) = model_usage.keys().find(|k| !k.trim().is_empty()) {
                    self.model = Some(model.clone());
                }
            }
        }
        if let Some(usage) = value.get("usage") {
            if let Some(input) = usage.get("input_tokens").and_then(Value::as_u64) {
                self.input_tokens = Some(input);
            }
            if let Some(output) = usage.get("output_tokens").and_then(Value::as_u64) {
                self.output_tokens = Some(output);
            }
        }

        let is_error = value
            .get("is_error")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || value
                .get("subtype")
                .and_then(Value::as_str)
                .is_some_and(|s| s.starts_with("error"));

        if is_error {
            self.terminal_emitted = true;
            let message = extract_claude_error(value);
            return vec![CliAiEvent::Error { message }];
        }

        let mut events = Vec::new();
        if let Some(structured) = extract_structured_output(value.get("structured_output")) {
            if self.full_text.is_empty() {
                events.push(CliAiEvent::TextDelta {
                    text: structured.clone(),
                });
            }
            self.full_text = structured;
        } else if self.full_text.is_empty() {
            let fallback = non_empty_json_str(value.get("result"))
                .map(ToOwned::to_owned)
                .or_else(|| {
                    if self.assistant_fallback_text.is_empty() {
                        None
                    } else {
                        Some(self.assistant_fallback_text.clone())
                    }
                });
            if let Some(text) = fallback {
                self.full_text = text.clone();
                events.push(CliAiEvent::TextDelta { text });
            }
        }

        self.terminal_emitted = true;
        events.push(CliAiEvent::Done {
            text: self.full_text.clone(),
            model: self.model.clone(),
            input_tokens: self.input_tokens,
            output_tokens: self.output_tokens,
        });
        events
    }
}

fn extract_structured_output(value: Option<&Value>) -> Option<String> {
    let value = value?;
    if value.is_null() {
        return None;
    }
    if let Some(text) = value.as_str() {
        if text.is_empty() {
            None
        } else {
            Some(text.to_string())
        }
    } else {
        serde_json::to_string(value).ok()
    }
}

fn extract_claude_error(value: &Value) -> String {
    if let Some(result) = non_empty_json_str(value.get("result")) {
        return result.to_string();
    }
    if let Some(errors) = value.get("errors").and_then(Value::as_array) {
        let parts: Vec<String> = errors
            .iter()
            .filter_map(|item| {
                item.as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
                    .or_else(|| non_empty_json_str(item.get("message")).map(ToOwned::to_owned))
            })
            .collect();
        if !parts.is_empty() {
            return parts.join("; ");
        }
    }
    "Claude CLI returned an error.".to_string()
}

/// Stateful JSONL parser for `codex exec --json`.
struct CodexStreamParser {
    full_text: String,
    current_item_id: Option<String>,
    current_item_emitted: String,
    model: Option<String>,
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    last_error: Option<String>,
    terminal_emitted: bool,
}

impl CodexStreamParser {
    fn new(requested_model: Option<String>) -> Self {
        Self {
            full_text: String::new(),
            current_item_id: None,
            current_item_emitted: String::new(),
            model: requested_model,
            input_tokens: None,
            output_tokens: None,
            last_error: None,
            terminal_emitted: false,
        }
    }

    fn parse_line(&mut self, line: &str) -> Vec<CliAiEvent> {
        let trimmed = line.trim();
        if trimmed.is_empty() || !trimmed.starts_with('{') {
            return Vec::new();
        }
        let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
            return Vec::new();
        };

        if let Some(model) = non_empty_json_str(value.get("model")) {
            self.model = Some(model.to_string());
        }

        match value.get("type").and_then(Value::as_str) {
            Some("item.delta") => self.handle_item_delta(&value),
            Some("item.updated") | Some("item.completed") => self.handle_item_snapshot(&value),
            Some("error") => {
                // Codex may emit a recoverable top-level `error` during a retry
                // and still finish with `turn.completed`. Retain it as a
                // diagnostic until `turn.failed` or a non-terminal process exit.
                self.last_error = Some(extract_codex_error(&value));
                Vec::new()
            }
            Some("turn.failed") => {
                self.terminal_emitted = true;
                vec![CliAiEvent::Error {
                    message: extract_codex_error(&value),
                }]
            }
            Some("turn.completed") => {
                if let Some(usage) = value.get("usage") {
                    if let Some(input) = usage.get("input_tokens").and_then(Value::as_u64) {
                        self.input_tokens = Some(input);
                    }
                    if let Some(output) = usage.get("output_tokens").and_then(Value::as_u64) {
                        self.output_tokens = Some(output);
                    }
                }
                self.terminal_emitted = true;
                vec![CliAiEvent::Done {
                    text: self.full_text.clone(),
                    model: self.model.clone(),
                    input_tokens: self.input_tokens,
                    output_tokens: self.output_tokens,
                }]
            }
            _ => Vec::new(),
        }
    }

    fn handle_item_delta(&mut self, value: &Value) -> Vec<CliAiEvent> {
        let item = value.get("item");
        let item_type = item
            .and_then(|item| item.get("type"))
            .and_then(Value::as_str)
            .or_else(|| value.get("item_type").and_then(Value::as_str));

        if let Some(kind) = item_type {
            if kind != "agent_message" {
                return Vec::new();
            }
        }

        let item_id = item
            .and_then(|item| item.get("id"))
            .and_then(Value::as_str)
            .or_else(|| value.get("item_id").and_then(Value::as_str));

        if let Some(delta_text) = extract_explicit_delta(value) {
            if delta_text.is_empty() {
                return Vec::new();
            }
            self.switch_item_if_needed(item_id);
            self.current_item_emitted.push_str(delta_text);
            self.full_text.push_str(delta_text);
            return vec![CliAiEvent::TextDelta {
                text: delta_text.to_string(),
            }];
        }

        if let Some(item) = item {
            if item.get("type").and_then(Value::as_str) == Some("agent_message") {
                return self.apply_item_text(item);
            }
        }
        Vec::new()
    }

    fn handle_item_snapshot(&mut self, value: &Value) -> Vec<CliAiEvent> {
        let Some(item) = value.get("item") else {
            return Vec::new();
        };
        if item.get("type").and_then(Value::as_str) != Some("agent_message") {
            return Vec::new();
        }
        self.apply_item_text(item)
    }

    fn switch_item_if_needed(&mut self, item_id: Option<&str>) {
        let Some(next_id) = item_id else {
            return;
        };
        match self.current_item_id.as_deref() {
            Some(current) if current == next_id => {}
            Some(_) => {
                self.current_item_id = Some(next_id.to_string());
                self.current_item_emitted.clear();
            }
            None => {
                // Bind the first item id to any preceding un-keyed deltas without
                // resetting `current_item_emitted` and duplicating text.
                self.current_item_id = Some(next_id.to_string());
            }
        }
    }

    fn apply_item_text(&mut self, item: &Value) -> Vec<CliAiEvent> {
        let Some(text) = extract_codex_item_text(item) else {
            return Vec::new();
        };
        if text.is_empty() {
            return Vec::new();
        }

        let item_id = item.get("id").and_then(Value::as_str);
        self.switch_item_if_needed(item_id);

        if text == self.current_item_emitted {
            return Vec::new();
        }

        let delta = if let Some(suffix) = text.strip_prefix(&self.current_item_emitted) {
            suffix.to_string()
        } else if self.current_item_emitted.is_empty() {
            text.clone()
        } else {
            // If an item snapshot rewrote earlier characters, avoid emitting duplicate text.
            return Vec::new();
        };

        if delta.is_empty() {
            return Vec::new();
        }

        self.current_item_emitted.push_str(&delta);
        self.full_text.push_str(&delta);
        vec![CliAiEvent::TextDelta { text: delta }]
    }
}

fn extract_explicit_delta(value: &Value) -> Option<&str> {
    let delta = value.get("delta")?;
    delta
        .as_str()
        .or_else(|| delta.get("text").and_then(Value::as_str))
}

fn extract_codex_item_text(item: &Value) -> Option<String> {
    if let Some(text) = item.get("text").and_then(Value::as_str) {
        return Some(text.to_string());
    }
    extract_content_blocks_text(item.get("content"))
}

fn extract_content_blocks_text(content: Option<&Value>) -> Option<String> {
    let blocks = content?.as_array()?;
    let mut combined = String::new();
    for block in blocks {
        if let Some(text) = block.get("text").and_then(Value::as_str) {
            combined.push_str(text);
        }
    }
    if combined.is_empty() {
        None
    } else {
        Some(combined)
    }
}

fn extract_codex_error(value: &Value) -> String {
    if let Some(message) = value.get("error").and_then(|err| {
        non_empty_json_str(err.get("message")).or_else(|| non_empty_json_str(Some(err)))
    }) {
        return message.to_string();
    }
    if let Some(message) = non_empty_json_str(value.get("message")) {
        return message.to_string();
    }
    "Codex CLI returned an error.".to_string()
}

fn non_empty_json_str(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_request(provider: CliAiProvider) -> CliAiStartRequest {
        CliAiStartRequest {
            run_id: "run-123".to_string(),
            provider,
            binary_path: None,
            model: None,
            system: None,
            prompt: "Summarize my recent notes.".to_string(),
            json_schema: None,
        }
    }

    #[cfg(unix)]
    fn write_executable(path: &Path) {
        use std::os::unix::fs::PermissionsExt;

        fs::write(path, "#!/bin/sh\nexit 0\n").unwrap();
        let mut perms = fs::metadata(path).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(path, perms).unwrap();
    }

    // -----------------------------------------------------------------------
    // Auth parsing tests
    // -----------------------------------------------------------------------

    #[test]
    fn parses_claude_auth_logged_in_with_subscription() {
        let stdout = r#"{
            "loggedIn": true,
            "authMethod": "claude.ai",
            "subscriptionType": "max"
        }"#;
        let result = parse_claude_auth_status(stdout, "", true);
        assert!(result.authenticated);
        assert_eq!(
            result.auth_summary.as_deref(),
            Some("Claude Max (claude.ai)")
        );
        assert_eq!(result.detail, None);
    }

    #[test]
    fn parses_claude_auth_logged_in_without_subscription() {
        let stdout = r#"{"loggedIn": true, "authMethod": "claude.ai"}"#;
        let result = parse_claude_auth_status(stdout, "", true);
        assert!(result.authenticated);
        assert_eq!(
            result.auth_summary.as_deref(),
            Some("Signed in via claude.ai")
        );
        assert_eq!(result.detail, None);
    }

    #[test]
    fn parses_claude_auth_logged_out() {
        let stdout = r#"{"loggedIn": false}"#;
        let result = parse_claude_auth_status(stdout, "", false);
        assert!(!result.authenticated);
        assert_eq!(result.auth_summary, None);
        assert_eq!(result.detail.as_deref(), Some(CLAUDE_LOGIN_HINT));
    }

    #[test]
    fn parses_claude_auth_with_wrapped_noisy_output() {
        let stdout = "Warning: {telemetry disabled}\n{\"loggedIn\":true,\"authMethod\":\"claude.ai\",\"subscriptionType\":\"pro\"}\ntrailing diagnostic line\n";
        let result = parse_claude_auth_status(stdout, "", true);
        assert!(result.authenticated);
        assert_eq!(
            result.auth_summary.as_deref(),
            Some("Claude Pro (claude.ai)")
        );
        assert_eq!(result.detail, None);
    }

    #[test]
    fn extracts_balanced_json_object_with_escaped_braces_and_trailing_braces() {
        let noisy = concat!(
            "{\"debug\":\"ignored\"}\n",
            "prefix {unbalanced\n",
            r#"{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max","orgName":"A \"}\" {B}"}"#,
            "\ntrailing {diagnostic} line with }\n"
        );
        let result = parse_claude_auth_status(noisy, "", true);
        assert!(result.authenticated);
        assert_eq!(
            result.auth_summary.as_deref(),
            Some("Claude Max (claude.ai)")
        );
        assert_eq!(result.detail, None);
    }

    #[test]
    fn parses_claude_auth_unsupported_subcommand() {
        let result = parse_claude_auth_status("", "error: unknown command 'auth'", false);
        assert!(!result.authenticated);
        assert_eq!(result.auth_summary, None);
        assert!(result
            .detail
            .as_deref()
            .unwrap_or_default()
            .contains("Update Claude Code CLI"));
    }

    #[test]
    fn parses_codex_login_status_logged_in_stdout() {
        let result = parse_codex_login_status("Logged in using ChatGPT\n", "", true);
        assert!(result.authenticated);
        assert_eq!(
            result.auth_summary.as_deref(),
            Some("Logged in using ChatGPT")
        );
        assert_eq!(result.detail, None);
    }

    #[test]
    fn parses_codex_login_status_logged_in_stderr() {
        let result = parse_codex_login_status("", "Logged in via API key\n", true);
        assert!(result.authenticated);
        assert_eq!(
            result.auth_summary.as_deref(),
            Some("Logged in via API key")
        );
        assert_eq!(result.detail, None);
    }

    #[test]
    fn parses_codex_login_status_logged_out() {
        let result = parse_codex_login_status("Not logged in\n", "", true);
        assert!(!result.authenticated);
        assert_eq!(result.auth_summary, None);
        assert_eq!(result.detail.as_deref(), Some(CODEX_LOGIN_HINT));

        let failed = parse_codex_login_status("Logged in using ChatGPT", "", false);
        assert!(!failed.authenticated);
        assert_eq!(failed.detail.as_deref(), Some(CODEX_LOGIN_HINT));
    }

    // -----------------------------------------------------------------------
    // Claude stream-json parser tests
    // -----------------------------------------------------------------------

    #[test]
    fn parses_claude_streaming_deltas_model_and_usage() {
        let mut parser = ClaudeStreamParser::new(None);

        assert!(parser
            .parse_line(r#"{"type":"system","subtype":"init","model":"claude-sonnet-4-6"}"#)
            .is_empty());

        assert!(parser
            .parse_line(
                r#"{"type":"stream_event","event":{"type":"message_start","message":{"model":"claude-sonnet-4-6","usage":{"input_tokens":42}}}}"#
            )
            .is_empty());

        let d1 = parser.parse_line(
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello "}}}"#,
        );
        assert_eq!(
            d1,
            vec![CliAiEvent::TextDelta {
                text: "Hello ".to_string()
            }]
        );

        let d2 = parser.parse_line(
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"world!"}}}"#,
        );
        assert_eq!(
            d2,
            vec![CliAiEvent::TextDelta {
                text: "world!".to_string()
            }]
        );

        // Full assistant message frame must not duplicate already-streamed text.
        assert!(parser
            .parse_line(
                r#"{"type":"assistant","message":{"model":"claude-sonnet-4-6","content":[{"type":"text","text":"Hello world!"}]}}"#
            )
            .is_empty());

        let done = parser.parse_line(
            r#"{"type":"result","subtype":"success","is_error":false,"result":"Hello world!","usage":{"input_tokens":120,"output_tokens":34}}"#,
        );
        assert_eq!(
            done,
            vec![CliAiEvent::Done {
                text: "Hello world!".to_string(),
                model: Some("claude-sonnet-4-6".to_string()),
                input_tokens: Some(120),
                output_tokens: Some(34),
            }]
        );
        assert!(parser.terminal_emitted);
    }

    #[test]
    fn claude_partial_usage_reads_input_at_start_and_output_at_the_end_only() {
        let mut parser = ClaudeStreamParser::new(None);
        for line in [
            r#"{"type":"stream_event","event":{"type":"message_start","message":{"usage":{"input_tokens":42,"output_tokens":1}}}}"#,
            r#"{"type":"stream_event","event":{"type":"message_delta","usage":{"input_tokens":99,"output_tokens":7}}}"#,
        ] {
            assert!(parser.parse_line(line).is_empty());
        }
        assert_eq!(
            parser.parse_line(r#"{"type":"result","subtype":"success","result":"Hi"}"#),
            vec![
                text_delta("Hi"),
                CliAiEvent::Done {
                    text: "Hi".to_string(),
                    model: None,
                    input_tokens: Some(42),
                    output_tokens: Some(7),
                },
            ]
        );
        // A start event alone never reports output tokens.
        let mut parser = ClaudeStreamParser::new(None);
        parser.parse_line(
            r#"{"type":"stream_event","event":{"type":"message_start","message":{"usage":{"input_tokens":42,"output_tokens":1}}}}"#,
        );
        assert_eq!(parser.output_tokens, None);
    }

    #[test]
    fn parses_claude_structured_output_fallback_and_model_usage() {
        let mut parser = ClaudeStreamParser::new(None);
        let events = parser.parse_line(
            r#"{"type":"result","subtype":"success","is_error":false,"structured_output":{"title":"Project Sync","priority":1},"modelUsage":{"claude-opus-4-6":{"inputTokens":80}},"usage":{"input_tokens":80,"output_tokens":19}}"#,
        );

        assert_eq!(events.len(), 2);
        let expected_json =
            serde_json::to_string(&serde_json::json!({"title":"Project Sync","priority":1}))
                .unwrap();
        assert_eq!(
            events[0],
            CliAiEvent::TextDelta {
                text: expected_json.clone()
            }
        );
        assert_eq!(
            events[1],
            CliAiEvent::Done {
                text: expected_json,
                model: Some("claude-opus-4-6".to_string()),
                input_tokens: Some(80),
                output_tokens: Some(19),
            }
        );
    }

    #[test]
    fn prefers_claude_structured_output_over_streamed_preamble() {
        let mut parser = ClaudeStreamParser::new(None);

        let preamble = parser.parse_line(
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Let me format that for you."}}}"#,
        );
        assert_eq!(
            preamble,
            vec![CliAiEvent::TextDelta {
                text: "Let me format that for you.".to_string()
            }]
        );

        let done = parser.parse_line(
            r#"{"type":"result","subtype":"success","is_error":false,"structured_output":{"title":"Weekly Review"},"usage":{"input_tokens":50,"output_tokens":12}}"#,
        );
        let expected_json =
            serde_json::to_string(&serde_json::json!({"title":"Weekly Review"})).unwrap();
        assert_eq!(
            done,
            vec![CliAiEvent::Done {
                text: expected_json,
                model: None,
                input_tokens: Some(50),
                output_tokens: Some(12),
            }]
        );
    }

    #[test]
    fn parses_claude_error_results() {
        let mut parser = ClaudeStreamParser::new(None);
        let events = parser.parse_line(
            r#"{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Authentication expired"}"#,
        );
        assert_eq!(
            events,
            vec![CliAiEvent::Error {
                message: "Authentication expired".to_string()
            }]
        );
        assert!(parser.terminal_emitted);

        let mut parser_errors = ClaudeStreamParser::new(None);
        let err_events = parser_errors.parse_line(
            r#"{"type":"result","is_error":true,"errors":["Quota exceeded","Retry later"]}"#,
        );
        assert_eq!(
            err_events,
            vec![CliAiEvent::Error {
                message: "Quota exceeded; Retry later".to_string()
            }]
        );
    }

    // -----------------------------------------------------------------------
    // Codex exec --json parser tests
    // -----------------------------------------------------------------------

    #[test]
    fn parses_codex_item_completed_and_turn_completed() {
        let mut parser = CodexStreamParser::new(Some("gpt-5.4".to_string()));

        assert!(parser
            .parse_line(r#"{"type":"thread.started","thread_id":"thr_1"}"#)
            .is_empty());
        assert!(parser.parse_line(r#"{"type":"turn.started"}"#).is_empty());
        // Non-agent items must be ignored.
        assert!(parser
            .parse_line(
                r#"{"type":"item.completed","item":{"id":"item_0","type":"reasoning","text":"thinking..."}}"#
            )
            .is_empty());

        let msg = parser.parse_line(
            r#"{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"Here is the summary."}}"#,
        );
        assert_eq!(
            msg,
            vec![CliAiEvent::TextDelta {
                text: "Here is the summary.".to_string()
            }]
        );

        let done = parser.parse_line(
            r#"{"type":"turn.completed","usage":{"input_tokens":210,"output_tokens":55}}"#,
        );
        assert_eq!(
            done,
            vec![CliAiEvent::Done {
                text: "Here is the summary.".to_string(),
                model: Some("gpt-5.4".to_string()),
                input_tokens: Some(210),
                output_tokens: Some(55),
            }]
        );
        assert!(parser.terminal_emitted);
    }

    #[test]
    fn parses_codex_incremental_deltas_without_duplication() {
        let mut parser = CodexStreamParser::new(None);

        let e1 = parser.parse_line(
            r#"{"type":"item.delta","item_id":"item_1","item_type":"agent_message","delta":"Hello"}"#,
        );
        assert_eq!(
            e1,
            vec![CliAiEvent::TextDelta {
                text: "Hello".to_string()
            }]
        );

        let e2 = parser.parse_line(
            r#"{"type":"item.updated","item":{"id":"item_1","type":"agent_message","text":"Hello, world"}}"#,
        );
        assert_eq!(
            e2,
            vec![CliAiEvent::TextDelta {
                text: ", world".to_string()
            }]
        );

        let e3 = parser.parse_line(
            r#"{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"Hello, world!"}}"#,
        );
        assert_eq!(
            e3,
            vec![CliAiEvent::TextDelta {
                text: "!".to_string()
            }]
        );

        // Duplicate completed event emits nothing.
        assert!(parser
            .parse_line(
                r#"{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"Hello, world!"}}"#
            )
            .is_empty());

        let done = parser.parse_line(
            r#"{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5}}"#,
        );
        assert_eq!(
            done,
            vec![CliAiEvent::Done {
                text: "Hello, world!".to_string(),
                model: None,
                input_tokens: Some(10),
                output_tokens: Some(5),
            }]
        );
    }

    #[test]
    fn parses_codex_unkeyed_delta_before_completed_without_duplication() {
        let mut parser = CodexStreamParser::new(None);

        // Delta arrives without `item_id`.
        let e1 = parser
            .parse_line(r#"{"type":"item.delta","item_type":"agent_message","delta":"Hello"}"#);
        assert_eq!(
            e1,
            vec![CliAiEvent::TextDelta {
                text: "Hello".to_string()
            }]
        );

        // Completed snapshot arrives with `item.id` — must bind without re-emitting "Hello".
        let e2 = parser.parse_line(
            r#"{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"Hello world"}}"#,
        );
        assert_eq!(
            e2,
            vec![CliAiEvent::TextDelta {
                text: " world".to_string()
            }]
        );

        // A genuinely new item id still resets per-item tracking and emits its full text.
        let e3 = parser.parse_line(
            r#"{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"\nSecond."}}"#,
        );
        assert_eq!(
            e3,
            vec![CliAiEvent::TextDelta {
                text: "\nSecond.".to_string()
            }]
        );

        let done = parser.parse_line(r#"{"type":"turn.completed"}"#);
        assert_eq!(
            done,
            vec![CliAiEvent::Done {
                text: "Hello world\nSecond.".to_string(),
                model: None,
                input_tokens: None,
                output_tokens: None,
            }]
        );
    }

    #[test]
    fn parses_codex_turn_failed_and_recoverable_error() {
        let mut p1 = CodexStreamParser::new(None);
        let failed =
            p1.parse_line(r#"{"type":"turn.failed","error":{"message":"Rate limit hit"}}"#);
        assert_eq!(
            failed,
            vec![CliAiEvent::Error {
                message: "Rate limit hit".to_string()
            }]
        );
        assert!(p1.terminal_emitted);

        // Top-level `error` is kept as a diagnostic and does not abort a subsequent retry.
        let mut p2 = CodexStreamParser::new(None);
        let err = p2.parse_line(r#"{"type":"error","message":"Transient reconnect"}"#);
        assert!(err.is_empty());
        assert!(!p2.terminal_emitted);
        assert_eq!(p2.last_error.as_deref(), Some("Transient reconnect"));

        let delta = p2.parse_line(
            r#"{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"Recovered"}}"#,
        );
        assert_eq!(
            delta,
            vec![CliAiEvent::TextDelta {
                text: "Recovered".to_string()
            }]
        );
        let done = p2.parse_line(r#"{"type":"turn.completed"}"#);
        assert_eq!(
            done,
            vec![CliAiEvent::Done {
                text: "Recovered".to_string(),
                model: None,
                input_tokens: None,
                output_tokens: None,
            }]
        );
        assert!(p2.terminal_emitted);
    }

    #[test]
    fn read_bounded_and_drain_caps_memory_while_consuming_entire_stream() {
        let payload = vec![b'x'; 200];
        let mut cursor = std::io::Cursor::new(payload);
        let captured = read_bounded_and_drain(&mut cursor, 32);
        assert_eq!(captured.len(), 32);
        assert_eq!(cursor.position(), 200);
    }

    #[test]
    fn remove_run_if_owned_preserves_newer_run_for_same_id() {
        let runs = Mutex::new(HashMap::new());
        let first = Arc::new(ActiveRun::new());
        let second = Arc::new(ActiveRun::new());
        lock_runs(&runs).insert("run-1".to_string(), Arc::clone(&second));

        remove_run_if_owned(&runs, "run-1", &first);
        assert!(lock_runs(&runs).contains_key("run-1"));

        remove_run_if_owned(&runs, "run-1", &second);
        assert!(!lock_runs(&runs).contains_key("run-1"));
    }

    #[test]
    fn absolutize_executable_path_converts_relative_paths() {
        let relative = PathBuf::from("./bin/claude");
        let resolved = absolutize_executable_path(relative);
        assert!(resolved.is_absolute());
        assert!(resolved.ends_with("bin/claude"));
    }

    // -----------------------------------------------------------------------
    // Binary resolution & PATH tests
    // -----------------------------------------------------------------------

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

    // -----------------------------------------------------------------------
    // Detection against fake CLIs
    // -----------------------------------------------------------------------

    /// Install an executable shell script named `name`. A child process does
    /// the copy so no writable descriptor can leak into a concurrently forked
    /// test process, which would make running the script fail with `ETXTBSY`.
    #[cfg(unix)]
    fn install_script(dir: &Path, name: &str, script: &str) -> PathBuf {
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

    #[cfg(unix)]
    fn detect(provider: CliAiProvider, custom_path: Option<&Path>, path: &str) -> CliAgentStatus {
        let custom_path = custom_path.map(|path| path.to_str().unwrap());
        detect_provider(provider, custom_path, OsStr::new(path))
    }

    #[test]
    #[cfg(unix)]
    fn detects_signed_in_clis_with_their_own_directory_first_on_path() {
        let temp = TempDir::new().unwrap();
        let claude = install_script(
            temp.path(),
            "claude",
            r#"#!/bin/sh
case "$*" in
  "--version") echo; echo "  ${PATH%%:*}  "; echo "trailing" ;;
  "auth status") echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}' ;;
  *) exit 9 ;;
esac
"#,
        );
        assert_eq!(
            detect(CliAiProvider::Claude, Some(&claude), "/usr/bin:/bin"),
            CliAgentStatus {
                id: "claude".to_string(),
                installed: true,
                authenticated: true,
                available: true,
                binary_path: Some(claude.display().to_string()),
                version: Some(temp.path().display().to_string()),
                auth_summary: Some("Claude Max (claude.ai)".to_string()),
                detail: None,
            }
        );

        let codex = install_script(
            temp.path(),
            "codex",
            r#"#!/bin/sh
case "$*" in
  "--version") echo "codex-cli 1.2.3" ;;
  "login status") echo "Logged in using ChatGPT" >&2 ;;
  *) exit 9 ;;
esac
"#,
        );
        // No custom path: found by searching the supplied PATH.
        let search_path = format!("{}:/usr/bin:/bin", temp.path().display());
        assert_eq!(
            detect(CliAiProvider::Codex, None, &search_path),
            CliAgentStatus {
                id: "codex".to_string(),
                installed: true,
                authenticated: true,
                available: true,
                binary_path: Some(codex.display().to_string()),
                version: Some("codex-cli 1.2.3".to_string()),
                auth_summary: Some("Logged in using ChatGPT".to_string()),
                detail: None,
            }
        );
    }

    #[test]
    #[cfg(unix)]
    fn detects_signed_out_clis_whose_version_probe_fails() {
        let temp = TempDir::new().unwrap();
        let script = "#!/bin/sh\necho nope\nexit 1\n";
        for (provider, hint) in [
            (CliAiProvider::Claude, CLAUDE_LOGIN_HINT),
            (CliAiProvider::Codex, CODEX_LOGIN_HINT),
        ] {
            let binary = install_script(temp.path(), provider.id(), script);
            assert_eq!(
                detect(provider, Some(&binary), "/usr/bin:/bin"),
                CliAgentStatus {
                    id: provider.id().to_string(),
                    installed: true,
                    authenticated: false,
                    available: false,
                    binary_path: Some(binary.display().to_string()),
                    version: None,
                    auth_summary: None,
                    detail: Some(hint.to_string()),
                }
            );
        }
    }

    #[test]
    #[cfg(unix)]
    fn reports_missing_and_unrunnable_clis() {
        let temp = TempDir::new().unwrap();
        for (provider, install_hint, auth_command) in [
            (
                CliAiProvider::Claude,
                CLAUDE_INSTALL_HINT,
                "claude auth status",
            ),
            (
                CliAiProvider::Codex,
                CODEX_INSTALL_HINT,
                "codex login status",
            ),
        ] {
            let empty_path = temp.path().join("empty").display().to_string();
            assert_eq!(
                detect(provider, None, &empty_path),
                missing_status(provider, install_hint.to_string())
            );

            let missing = temp.path().join("missing");
            assert_eq!(
                detect(provider, Some(&missing), &empty_path),
                missing_status(
                    provider,
                    format!(
                        "Configured `{}` binary not found or not executable: {}",
                        provider.id(),
                        missing.display()
                    )
                )
            );

            let broken = install_script(temp.path(), provider.id(), "#!/no/such/interpreter\n");
            let status = detect(provider, Some(&broken), &empty_path);
            assert!(status.installed && !status.available);
            let detail = status.detail.unwrap();
            assert!(
                detail.starts_with(&format!("Could not run `{auth_command}`: ")),
                "{detail}"
            );
        }
    }

    #[test]
    fn describes_auth_probe_timeouts_per_provider() {
        let detail = |provider| {
            auth_check_failure(provider, CommandRunError::TimedOut)
                .detail
                .unwrap()
        };
        assert_eq!(
            detail(CliAiProvider::Claude),
            "Timed out checking Claude CLI auth status. Run `claude auth status` in your terminal."
        );
        assert_eq!(
            detail(CliAiProvider::Codex),
            "Timed out checking Codex CLI login status. Run `codex login status` in your terminal."
        );
    }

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

    // -----------------------------------------------------------------------
    // Worker runs against fake CLIs
    // -----------------------------------------------------------------------

    #[cfg(unix)]
    fn run_worker(request: &CliAiStartRequest, script: &str, run: &ActiveRun) -> Vec<CliAiEvent> {
        let temp = TempDir::new().unwrap();
        let binary = install_script(temp.path(), request.provider.id(), script);
        let events = Mutex::new(Vec::new());
        run_cli_worker(
            |event| events.lock().unwrap().push(event),
            run,
            request,
            &binary,
            OsStr::new("/usr/bin:/bin"),
        );
        events.into_inner().unwrap()
    }

    fn text_delta(text: &str) -> CliAiEvent {
        CliAiEvent::TextDelta {
            text: text.to_string(),
        }
    }

    fn error(message: &str) -> CliAiEvent {
        CliAiEvent::Error {
            message: message.to_string(),
        }
    }

    #[test]
    #[cfg(unix)]
    fn worker_streams_claude_output_and_passes_the_prompt_on_stdin() {
        let script = r#"#!/bin/sh
prompt=$(cat)
echo '{"type":"system","model":"claude-test"}'
echo "{\"type\":\"stream_event\",\"event\":{\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"$prompt\"}}}"
echo '{"type":"result","subtype":"success","usage":{"input_tokens":3,"output_tokens":4}}'
echo "ignored after a terminal event" >&2
exit 7
"#;
        let mut request = sample_request(CliAiProvider::Claude);
        request.prompt = "ping".to_string();
        assert_eq!(
            run_worker(&request, script, &ActiveRun::new()),
            vec![
                text_delta("ping"),
                CliAiEvent::Done {
                    text: "ping".to_string(),
                    model: Some("claude-test".to_string()),
                    input_tokens: Some(3),
                    output_tokens: Some(4),
                },
            ]
        );
    }

    #[test]
    #[cfg(unix)]
    fn worker_completes_codex_from_partial_output_and_writes_the_schema_file() {
        // `--output-schema <path>` is followed by the final `-` argument.
        let script = r#"#!/bin/sh
while [ $# -gt 2 ]; do shift; done
schema=$(cat "$1")
prompt=$(cat | tr '\n' '|')
echo "{\"type\":\"item.delta\",\"item_type\":\"agent_message\",\"delta\":\"$schema/$prompt\"}"
"#;
        let mut request = sample_request(CliAiProvider::Codex);
        request.prompt = "ping".to_string();
        request.system = Some("be brief".to_string());
        request.model = Some(" gpt-test ".to_string());
        request.json_schema = Some("schema-body".to_string());
        let text = "schema-body/be brief||---||ping";
        assert_eq!(
            run_worker(&request, script, &ActiveRun::new()),
            vec![
                text_delta(text),
                CliAiEvent::Done {
                    text: text.to_string(),
                    model: Some("gpt-test".to_string()),
                    input_tokens: None,
                    output_tokens: None,
                },
            ]
        );
    }

    #[test]
    #[cfg(unix)]
    fn worker_reports_process_failures() {
        let claude = sample_request(CliAiProvider::Claude);
        let codex = sample_request(CliAiProvider::Codex);
        let cases = [
            (
                &claude,
                "exit 0",
                "Claude CLI exited without producing a response.",
            ),
            (&codex, "exit 3", "Codex CLI exited with status code 3."),
            (&claude, "kill -9 $$", "Claude CLI terminated unexpectedly."),
            (&claude, "echo 'bad flag' >&2; exit 2", "bad flag"),
            // Codex keeps its last recoverable error ahead of stderr.
            (
                &codex,
                r#"echo '{"type":"error","message":"rate limited"}'; echo noise >&2; exit 1"#,
                "rate limited",
            ),
        ];
        for (request, body, message) in cases {
            let script = format!("#!/bin/sh\n{body}\n");
            assert_eq!(
                run_worker(request, &script, &ActiveRun::new()),
                vec![error(message)]
            );
        }
    }

    #[test]
    #[cfg(unix)]
    fn worker_reports_cancellation_before_and_during_a_run() {
        let request = sample_request(CliAiProvider::Claude);
        let cancelled = ActiveRun::new();
        cancelled.cancel();
        assert_eq!(
            run_worker(&request, "#!/bin/sh\nexit 0\n", &cancelled),
            vec![error("Cancelled.")]
        );

        let run = ActiveRun::new();
        let started = Instant::now();
        let events = thread::scope(|scope| {
            scope.spawn(|| {
                while run.child.lock().unwrap().is_none() {
                    thread::sleep(Duration::from_millis(5));
                }
                run.cancel();
            });
            run_worker(&request, "#!/bin/sh\nexec sleep 30\n", &run)
        });
        assert_eq!(events, vec![error("Cancelled.")]);
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    // -----------------------------------------------------------------------
    // Command arg construction tests
    // -----------------------------------------------------------------------

    #[test]
    fn builds_claude_args_with_safety_flags_and_options() {
        let mut req = sample_request(CliAiProvider::Claude);
        let base = build_claude_args(&req);
        assert_eq!(
            base,
            vec![
                "-p",
                "--output-format",
                "stream-json",
                "--verbose",
                "--include-partial-messages",
                "--tools",
                "",
                "--strict-mcp-config",
                "--no-session-persistence",
                "--disable-slash-commands",
                "--setting-sources",
                "",
            ]
        );

        req.system = Some("You are concise.".to_string());
        req.model = Some("sonnet".to_string());
        req.json_schema = Some(r#"{"type":"object"}"#.to_string());
        let with_opts = build_claude_args(&req);
        assert!(with_opts
            .windows(2)
            .any(|w| w == ["--system-prompt", "You are concise."]));
        assert!(with_opts.windows(2).any(|w| w == ["--model", "sonnet"]));
        assert!(with_opts
            .windows(2)
            .any(|w| w == ["--json-schema", r#"{"type":"object"}"#]));
    }

    #[test]
    fn builds_codex_args_and_stdin() {
        let mut req = sample_request(CliAiProvider::Codex);
        let workdir = Path::new("/tmp/isolated-codex");
        let base = build_codex_args(&req, workdir, None);
        assert_eq!(
            base,
            vec![
                "exec",
                "--json",
                "--ephemeral",
                "--skip-git-repo-check",
                "--sandbox",
                "read-only",
                "-C",
                "/tmp/isolated-codex",
                "-c",
                "mcp_servers={}",
                "-",
            ]
        );

        req.model = Some("gpt-5.4".to_string());
        let schema_path = workdir.join("output-schema.json");
        let with_opts = build_codex_args(&req, workdir, Some(&schema_path));
        assert!(with_opts.windows(2).any(|w| w == ["--model", "gpt-5.4"]));
        assert!(with_opts
            .windows(2)
            .any(|w| w == ["--output-schema", "/tmp/isolated-codex/output-schema.json"]));
        assert_eq!(with_opts.last().map(String::as_str), Some("-"));

        assert_eq!(build_codex_stdin(None, "Hello"), "Hello");
        assert_eq!(build_codex_stdin(Some("   "), "Hello"), "Hello");
        assert_eq!(
            build_codex_stdin(Some("System rules"), "Hello"),
            "System rules\n\n---\n\nHello"
        );
    }

    // -----------------------------------------------------------------------
    // Serialization shape tests
    // -----------------------------------------------------------------------

    #[test]
    fn serializes_events_and_detection_in_expected_wire_format() {
        let delta = serde_json::to_value(CliAiEvent::TextDelta {
            text: "hi".to_string(),
        })
        .unwrap();
        assert_eq!(
            delta,
            serde_json::json!({ "type": "text-delta", "text": "hi" })
        );

        let done = serde_json::to_value(CliAiEvent::Done {
            text: "hi".to_string(),
            model: Some("sonnet".to_string()),
            input_tokens: Some(12),
            output_tokens: None,
        })
        .unwrap();
        assert_eq!(
            done,
            serde_json::json!({
                "type": "done",
                "text": "hi",
                "model": "sonnet",
                "inputTokens": 12,
                "outputTokens": null
            })
        );

        let status = serde_json::to_value(missing_status(
            CliAiProvider::Claude,
            CLAUDE_INSTALL_HINT.to_string(),
        ))
        .unwrap();
        assert_eq!(
            status,
            serde_json::json!({
                "id": "claude",
                "installed": false,
                "authenticated": false,
                "available": false,
                "binaryPath": null,
                "version": null,
                "authSummary": null,
                "detail": CLAUDE_INSTALL_HINT,
            })
        );
    }
}
