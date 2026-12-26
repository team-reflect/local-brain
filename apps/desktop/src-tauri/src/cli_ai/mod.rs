//! Native CLI AI runner for locally installed Claude Code (`claude`) and
//! Codex (`codex`) CLIs.
//!
//! Local Brain delegates model execution to the user's existing local CLI
//! subscriptions rather than storing provider API keys in the OS keychain.
//! Detection and streaming runs execute off the main thread with an enriched
//! `PATH` (process `PATH` + the user's shell `PATH` + common macOS/Unix install
//! directories) so `#!/usr/bin/env node` shims continue working when the app
//! is launched from Finder or the Dock.
//!
//! Submodules:
//! - [`detect`]: version probes, sign-in checks, and status messages
//! - [`binary`]: binary lookup and the enriched `PATH`
//! - [`process`]: provider command setup and bounded subprocess execution
//! - [`images`]: checks on attached images and the form each CLI accepts
//! - [`run`]: one streaming run from arguments to its final event
//! - [`stream`]: JSONL parsers for each CLI's output

mod binary;
mod detect;
mod images;
mod process;
mod run;
mod stream;
#[cfg(test)]
mod test_support;

use std::collections::HashMap;
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};

use crate::error::{AppError, AppResult};
use binary::resolve_run_binary;
use detect::detect_all;
use process::{kill_tree, spawn_group_leader};
use run::run_cli_worker;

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
    /// Base64 images, in the order the prompt numbers them.
    #[serde(default)]
    pub images: Vec<String>,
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

impl CliAiEvent {
    fn cancelled() -> Self {
        Self::Error {
            message: "Cancelled.".to_string(),
        }
    }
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
        let mut guard = lock_recovering(&self.child);
        // `wait_for_active_child` clears the slot when it reaps the child, so a
        // child found here is unreaped.
        if let Some(child) = guard.as_mut() {
            kill_tree(child);
        }
    }

    /// Spawn the run's process, or return `None` if the run was cancelled first.
    /// Holding the child slot across the spawn means `cancel` never misses it.
    fn spawn(&self, cmd: &mut Command) -> std::io::Result<Option<ChildPipes>> {
        let mut guard = lock_recovering(&self.child);
        if self.is_cancelled() {
            return Ok(None);
        }
        let mut child = spawn_group_leader(cmd)?;
        let pipes = (child.stdin.take(), child.stdout.take(), child.stderr.take());
        *guard = Some(child);
        Ok(Some(pipes))
    }
}

type ChildPipes = (Option<ChildStdin>, Option<ChildStdout>, Option<ChildStderr>);

/// Process-wide registry of in-flight CLI AI runs, keyed by `run_id`.
#[derive(Default)]
pub struct CliAiState {
    runs: Arc<Mutex<HashMap<String, Arc<ActiveRun>>>>,
}

impl CliAiState {
    /// Cancel every in-flight run. The CLIs outlive the app otherwise, still
    /// spending the user's subscription.
    pub fn cancel_all(&self) {
        let runs: Vec<_> = lock_recovering(&self.runs).values().cloned().collect();
        for run in runs {
            run.cancel();
        }
    }
}

/// Lock `mutex`, ignoring poisoning: everything guarded here stays valid if a
/// holder panics, and cancellation and cleanup must still work afterwards.
fn lock_recovering<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn remove_run_if_owned(
    runs: &Mutex<HashMap<String, Arc<ActiveRun>>>,
    run_id: &str,
    expected: &Arc<ActiveRun>,
) {
    let mut map = lock_recovering(runs);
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
        let mut runs = lock_recovering(&state.runs);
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
        resolve_run_binary(provider, custom_path.as_deref())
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
        let _ = app.emit(&format!("cli-ai:{run_id}"), &CliAiEvent::cancelled());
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
    let active = lock_recovering(&state.runs).get(trimmed).cloned();
    if let Some(run) = active {
        run.cancel();
    }
    Ok(())
}

fn non_empty_trimmed(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|s| !s.is_empty())
}

#[cfg(test)]
mod tests {
    use super::detect::{missing_status, CLAUDE_INSTALL_HINT};
    use super::*;

    #[test]
    fn remove_run_if_owned_preserves_newer_run_for_same_id() {
        let runs = Mutex::new(HashMap::new());
        let first = Arc::new(ActiveRun::new());
        let second = Arc::new(ActiveRun::new());
        lock_recovering(&runs).insert("run-1".to_string(), Arc::clone(&second));

        remove_run_if_owned(&runs, "run-1", &first);
        assert!(lock_recovering(&runs).contains_key("run-1"));

        remove_run_if_owned(&runs, "run-1", &second);
        assert!(!lock_recovering(&runs).contains_key("run-1"));
    }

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

    #[test]
    fn cancel_all_cancels_every_run() {
        let state = CliAiState::default();
        let runs = ["a", "b"].map(|id| {
            let run = Arc::new(ActiveRun::new());
            lock_recovering(&state.runs).insert(id.to_string(), Arc::clone(&run));
            run
        });
        state.cancel_all();
        assert!(runs.iter().all(|run| run.is_cancelled()));
    }
}
