//! CLI detection: version probes, sign-in checks, and their status messages.

use std::env;
use std::ffi::OsStr;
use std::path::Path;
use std::thread;
use std::time::Duration;

use serde_json::Value;

use super::binary::{prepend_parent_dir, resolve_binary, runtime_enriched_path};
use super::process::{provider_command, run_command_with_timeout, CommandRunError};
use super::{non_empty_trimmed, CliAgentStatus, CliAiDetection, CliAiProvider};

const VERSION_TIMEOUT: Duration = Duration::from_secs(5);
const AUTH_STATUS_TIMEOUT: Duration = Duration::from_secs(10);

pub(super) const CLAUDE_INSTALL_HINT: &str = "Install Claude Code CLI and run `claude auth login`.";
const CLAUDE_LOGIN_HINT: &str = "Not signed in. Run `claude auth login` in your terminal.";
const CODEX_INSTALL_HINT: &str = "Install Codex CLI and run `codex login`.";
const CODEX_LOGIN_HINT: &str = "Not signed in. Run `codex login` in your terminal.";

impl CliAiProvider {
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

/// Detect both CLIs in parallel, reusing one enriched `PATH`.
pub(super) fn detect_all(
    claude_path: Option<String>,
    codex_path: Option<String>,
) -> CliAiDetection {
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

pub(super) fn missing_status(provider: CliAiProvider, detail: String) -> CliAgentStatus {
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

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    use tempfile::TempDir;

    #[cfg(unix)]
    use super::super::test_support::install_script;
    use super::*;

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
}
