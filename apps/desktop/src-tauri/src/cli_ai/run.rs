//! One streaming CLI run: arguments, stdio plumbing, and its final event.

use std::ffi::OsStr;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Duration;

use tempfile::TempDir;

use super::images::{claude_stdin_message, decode_images, write_image_files};
use super::process::{kill_tree, provider_command, POLL_INTERVAL};
use super::stream::StreamParser;
use super::{
    lock_recovering, non_empty_trimmed, ActiveRun, CliAiEvent, CliAiProvider, CliAiStartRequest,
};

const STDERR_DRAIN_GRACE: Duration = Duration::from_millis(250);
const MAX_STDERR_BYTES: usize = 64 * 1024;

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
    if !request.images.is_empty() {
        args.push("--input-format".to_string());
        args.push("stream-json".to_string());
    }
    args
}

fn build_codex_args(
    request: &CliAiStartRequest,
    workdir: &Path,
    schema_path: Option<&Path>,
    image_paths: &[PathBuf],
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
    // `--image` takes any number of values, so `--image <path>` would swallow the final `-`.
    args.extend(
        image_paths
            .iter()
            .map(|path| format!("--image={}", path.display())),
    );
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
                let mut guard = lock_recovering(captured);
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
            let mut guard = lock_recovering(&active_run.child);
            let child = guard.as_mut()?;
            if active_run.is_cancelled() {
                kill_tree(child);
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
pub(super) fn run_cli_worker(
    emit: impl Fn(CliAiEvent),
    active_run: &ActiveRun,
    request: &CliAiStartRequest,
    binary_path: &Path,
    enriched_path: &OsStr,
) {
    if active_run.is_cancelled() {
        emit(CliAiEvent::cancelled());
        return;
    }

    let images = match decode_images(&request.images) {
        Ok(images) => images,
        Err(message) => {
            emit(CliAiEvent::Error { message });
            return;
        }
    };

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
        CliAiProvider::Claude => {
            let stdin_payload = if images.is_empty() {
                request.prompt.clone()
            } else {
                claude_stdin_message(&request.prompt, &images)
            };
            (build_claude_args(request), stdin_payload)
        }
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
            let image_paths = match write_image_files(temp_dir.path(), &images) {
                Ok(paths) => paths,
                Err(err) => {
                    emit(CliAiEvent::Error {
                        message: format!("Could not write the attached images for Codex: {err}"),
                    });
                    return;
                }
            };
            let args = build_codex_args(
                request,
                temp_dir.path(),
                schema_path.as_deref(),
                &image_paths,
            );
            let stdin_payload = build_codex_stdin(request.system.as_deref(), &request.prompt);
            (args, stdin_payload)
        }
    };

    drop(images);

    let mut cmd = provider_command(request.provider, binary_path, enriched_path);
    cmd.args(&args)
        .current_dir(temp_dir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let (stdin, stdout, stderr) = match active_run.spawn(&mut cmd) {
        Ok(Some(pipes)) => pipes,
        Ok(None) => {
            emit(CliAiEvent::cancelled());
            return;
        }
        Err(err) => {
            emit(CliAiEvent::Error {
                message: format!("Could not start `{}`: {err}", binary_path.display()),
            });
            return;
        }
    };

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
    let mut parser = StreamParser::new(request.provider, requested_model);

    if let Some(pipe) = stdout {
        let reader = BufReader::new(pipe);
        for line in reader.lines() {
            if active_run.is_cancelled() {
                break;
            }
            let Ok(line) = line else {
                break;
            };
            for event in parser.parse_line(&line) {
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
    let stderr_text = String::from_utf8_lossy(&lock_recovering(&stderr_captured)).into_owned();

    let (output, stream_error) = parser.finish();

    if output.terminal_emitted {
        return;
    }

    if active_run.is_cancelled() {
        emit(CliAiEvent::cancelled());
        return;
    }

    if exit_status.is_some_and(|status| status.success()) && !output.full_text.is_empty() {
        emit(output.done_event());
        return;
    }

    let message = stream_error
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

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    use std::time::Instant;

    #[cfg(unix)]
    use base64::prelude::{Engine as _, BASE64_STANDARD};

    #[cfg(unix)]
    use super::super::test_support::{install_script, shell, text_delta};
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
            images: Vec::new(),
        }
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
        let base = build_codex_args(&req, workdir, None, &[]);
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
        let with_opts = build_codex_args(&req, workdir, Some(&schema_path), &[]);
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

    /// A PNG and a JPEG, as far as format detection is concerned.
    #[cfg(unix)]
    fn sample_images() -> Vec<String> {
        vec!["iVBORw0KGgpvbmU=".to_string(), "/9j/4HR3bw==".to_string()]
    }

    /// The text of a run that streamed one delta and finished.
    #[cfg(unix)]
    fn single_text(events: &[CliAiEvent]) -> &str {
        match events {
            [CliAiEvent::TextDelta { text }, CliAiEvent::Done { .. }] => text,
            other => panic!("expected one text delta and done, got {other:?}"),
        }
    }

    #[test]
    #[cfg(unix)]
    fn worker_gives_claude_images_as_base64_blocks_on_stdin() {
        // Echo the arguments and stdin back base64-encoded, so no quoting is needed.
        let script = r#"#!/bin/sh
args=$(printf '%s ' "$@" | base64 | tr -d '\n')
input=$(base64 | tr -d '\n')
echo "{\"type\":\"result\",\"subtype\":\"success\",\"result\":\"$args $input\"}"
"#;
        let mut request = sample_request(CliAiProvider::Claude);
        request.prompt = "What are \"these\"?\nBe brief.".to_string();
        request.images = sample_images();
        let events = run_worker(&request, script, &ActiveRun::new());
        let decoded: Vec<String> = single_text(&events)
            .split(' ')
            .map(|part| String::from_utf8(BASE64_STANDARD.decode(part).unwrap()).unwrap())
            .collect();

        assert!(decoded[0].contains("--input-format stream-json"));
        assert!(decoded[0].contains("--tools  --strict-mcp-config"));
        assert_eq!(decoded[1].lines().count(), 1);
        let message: serde_json::Value = serde_json::from_str(&decoded[1]).unwrap();
        assert_eq!(
            message,
            serde_json::json!({
                "type": "user",
                "message": {
                    "role": "user",
                    "content": [
                        { "type": "text", "text": "Attached image 1:" },
                        {
                            "type": "image",
                            "source": {
                                "type": "base64",
                                "media_type": "image/png",
                                "data": "iVBORw0KGgpvbmU=",
                            },
                        },
                        { "type": "text", "text": "Attached image 2:" },
                        {
                            "type": "image",
                            "source": {
                                "type": "base64",
                                "media_type": "image/jpeg",
                                "data": "/9j/4HR3bw==",
                            },
                        },
                        { "type": "text", "text": "What are \"these\"?\nBe brief." },
                    ],
                },
                "parent_tool_use_id": null,
            })
        );
    }

    #[test]
    #[cfg(unix)]
    fn worker_gives_codex_image_files_in_its_temporary_directory() {
        let script = r#"#!/bin/sh
out=""
for arg in "$@"; do
  case "$arg" in
    --image=*)
      file=${arg#--image=}
      [ "$(dirname "$file")" -ef "$PWD" ] || exit 9
      out="$out$(basename "$file")=$(base64 < "$file" | tr -d '\n');" ;;
  esac
  last=$arg
done
echo "{\"type\":\"item.delta\",\"item_type\":\"agent_message\",\"delta\":\"$out$last$(cat)\"}"
"#;
        let mut request = sample_request(CliAiProvider::Codex);
        request.prompt = "ping".to_string();
        request.images = sample_images();
        let events = run_worker(&request, script, &ActiveRun::new());
        assert_eq!(
            single_text(&events),
            "image-1.png=iVBORw0KGgpvbmU=;image-2.jpg=/9j/4HR3bw==;-ping"
        );
    }

    #[test]
    #[cfg(unix)]
    fn worker_refuses_a_bad_image_without_starting_the_cli() {
        for provider in [CliAiProvider::Claude, CliAiProvider::Codex] {
            let mut request = sample_request(provider);
            request.images = vec!["AAAA".to_string()];
            assert_eq!(
                run_worker(
                    &request,
                    "#!/bin/sh\necho ran >&2; exit 1\n",
                    &ActiveRun::new()
                ),
                vec![error("Image 1 is not a PNG, JPEG, GIF, or WebP file.")]
            );
        }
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
                // Bounded, so a worker that never starts its child fails the test instead of hanging it.
                while run.child.lock().unwrap().is_none()
                    && started.elapsed() < Duration::from_secs(10)
                {
                    thread::sleep(Duration::from_millis(5));
                }
                run.cancel();
            });
            run_worker(&request, "#!/bin/sh\nexec sleep 30\n", &run)
        });
        assert_eq!(events, vec![error("Cancelled.")]);
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    /// npm's `codex` is a script that runs the real binary as a child sharing
    /// its stdout.
    #[test]
    #[cfg(unix)]
    fn cancel_kills_the_program_behind_a_launcher() {
        let run = ActiveRun::new();
        let (_, stdout, _) = run
            .spawn(&mut shell(
                "(echo started; sleep 30 && echo ran to completion) & wait",
            ))
            .unwrap()
            .expect("not cancelled yet");
        let mut lines = BufReader::new(stdout.unwrap()).lines();
        assert_eq!(lines.next().unwrap().unwrap(), "started");

        let cancelled_at = Instant::now();
        run.cancel();

        assert!(lines.next().is_none(), "the real program kept running");
        assert!(cancelled_at.elapsed() < Duration::from_secs(15));
        assert!(wait_for_active_child(&run).is_some());
        assert!(run.child.lock().unwrap().is_none());
    }

    #[test]
    #[cfg(unix)]
    fn cancel_reaches_the_program_after_its_launcher_exited() {
        let run = ActiveRun::new();
        let (_, stdout, _) = run
            .spawn(&mut shell(
                "(echo started; sleep 30 && echo ran to completion) & exit 0",
            ))
            .unwrap()
            .expect("not cancelled yet");
        let mut lines = BufReader::new(stdout.unwrap()).lines();
        assert_eq!(lines.next().unwrap().unwrap(), "started");

        let cancelled_at = Instant::now();
        run.cancel();

        assert!(lines.next().is_none(), "the real program kept running");
        assert!(cancelled_at.elapsed() < Duration::from_secs(15));
        let _ = wait_for_active_child(&run);
    }

    #[test]
    #[cfg(unix)]
    fn a_run_cancelled_before_it_starts_never_spawns() {
        let run = ActiveRun::new();
        run.cancel();
        assert!(run.spawn(&mut shell("exit 0")).unwrap().is_none());
    }

    /// The worker reads the real program's stdout, so it can only finish once
    /// that program is gone too.
    #[test]
    #[cfg(unix)]
    fn worker_finishes_promptly_when_a_launched_program_is_cancelled() {
        let request = sample_request(CliAiProvider::Codex);
        let run = ActiveRun::new();
        let started = Instant::now();
        let events = thread::scope(|scope| {
            scope.spawn(|| {
                while run.child.lock().unwrap().is_none() {
                    thread::sleep(Duration::from_millis(5));
                }
                // Let the launcher start its program first.
                thread::sleep(Duration::from_millis(200));
                run.cancel();
            });
            run_worker(&request, "#!/bin/sh\nsleep 30 &\nwait\n", &run)
        });
        assert_eq!(events, vec![error("Cancelled.")]);
        assert!(started.elapsed() < Duration::from_secs(15));
    }
}
