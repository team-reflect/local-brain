//! JSONL stream parsers for `claude -p` and `codex exec`.

use serde_json::Value;

use super::{CliAiEvent, CliAiProvider};

/// What a run has produced so far, accumulated by its stream parser.
pub(super) struct RunOutput {
    pub(super) full_text: String,
    model: Option<String>,
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    /// Whether the stream itself already reported `Done` or `Error`.
    pub(super) terminal_emitted: bool,
}

impl RunOutput {
    fn new(requested_model: Option<String>) -> Self {
        Self {
            full_text: String::new(),
            model: requested_model,
            input_tokens: None,
            output_tokens: None,
            terminal_emitted: false,
        }
    }

    fn record_model(&mut self, model: Option<&Value>) {
        if let Some(model) = non_empty_json_str(model) {
            self.model = Some(model.to_string());
        }
    }

    fn record_input_tokens(&mut self, usage: Option<&Value>) {
        if let Some(count) = token_count(usage, "input_tokens") {
            self.input_tokens = Some(count);
        }
    }

    fn record_output_tokens(&mut self, usage: Option<&Value>) {
        if let Some(count) = token_count(usage, "output_tokens") {
            self.output_tokens = Some(count);
        }
    }

    fn record_usage(&mut self, usage: Option<&Value>) {
        self.record_input_tokens(usage);
        self.record_output_tokens(usage);
    }

    pub(super) fn done_event(&self) -> CliAiEvent {
        CliAiEvent::Done {
            text: self.full_text.clone(),
            model: self.model.clone(),
            input_tokens: self.input_tokens,
            output_tokens: self.output_tokens,
        }
    }
}

fn token_count(usage: Option<&Value>, key: &str) -> Option<u64> {
    usage?.get(key)?.as_u64()
}

/// Parse one JSONL line, ignoring blank lines and non-JSON diagnostics.
fn parse_json_line(line: &str) -> Option<Value> {
    let trimmed = line.trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    serde_json::from_str(trimmed).ok()
}

/// The JSONL parser for the provider being run.
pub(super) enum StreamParser {
    Claude(ClaudeStreamParser),
    Codex(CodexStreamParser),
}

impl StreamParser {
    pub(super) fn new(provider: CliAiProvider, requested_model: Option<String>) -> Self {
        match provider {
            CliAiProvider::Claude => Self::Claude(ClaudeStreamParser::new(requested_model)),
            CliAiProvider::Codex => Self::Codex(CodexStreamParser::new(requested_model)),
        }
    }

    pub(super) fn parse_line(&mut self, line: &str) -> Vec<CliAiEvent> {
        match self {
            Self::Claude(parser) => parser.parse_line(line),
            Self::Codex(parser) => parser.parse_line(line),
        }
    }

    /// The accumulated output, plus the last error the stream reported without
    /// treating it as terminal.
    pub(super) fn finish(self) -> (RunOutput, Option<String>) {
        match self {
            Self::Claude(parser) => (parser.output, None),
            Self::Codex(parser) => (parser.output, parser.last_error),
        }
    }
}

/// Stateful JSONL parser for `claude -p --output-format stream-json --verbose
/// --include-partial-messages`.
pub(super) struct ClaudeStreamParser {
    output: RunOutput,
    assistant_fallback_text: String,
}

impl ClaudeStreamParser {
    fn new(requested_model: Option<String>) -> Self {
        Self {
            output: RunOutput::new(requested_model),
            assistant_fallback_text: String::new(),
        }
    }

    fn parse_line(&mut self, line: &str) -> Vec<CliAiEvent> {
        let Some(value) = parse_json_line(line) else {
            return Vec::new();
        };

        match value.get("type").and_then(Value::as_str) {
            Some("system") => {
                self.output.record_model(value.get("model"));
                Vec::new()
            }
            Some("stream_event") => self.handle_stream_event(&value),
            Some("assistant") => {
                if let Some(message) = value.get("message") {
                    self.output.record_model(message.get("model"));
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
                    self.output.record_model(message.get("model"));
                    self.output.record_input_tokens(message.get("usage"));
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
                            self.output.full_text.push_str(text);
                            return vec![CliAiEvent::TextDelta {
                                text: text.to_string(),
                            }];
                        }
                    }
                }
                Vec::new()
            }
            Some("message_delta") => {
                self.output.record_output_tokens(event.get("usage"));
                Vec::new()
            }
            _ => Vec::new(),
        }
    }

    fn handle_result(&mut self, value: &Value) -> Vec<CliAiEvent> {
        if self.output.model.is_none() {
            if let Some(model_usage) = value.get("modelUsage").and_then(Value::as_object) {
                if let Some(model) = model_usage.keys().find(|k| !k.trim().is_empty()) {
                    self.output.model = Some(model.clone());
                }
            }
        }
        self.output.record_usage(value.get("usage"));

        let is_error = value
            .get("is_error")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || value
                .get("subtype")
                .and_then(Value::as_str)
                .is_some_and(|s| s.starts_with("error"));

        if is_error {
            self.output.terminal_emitted = true;
            let message = extract_claude_error(value);
            return vec![CliAiEvent::Error { message }];
        }

        let mut events = Vec::new();
        if let Some(structured) = extract_structured_output(value.get("structured_output")) {
            if self.output.full_text.is_empty() {
                events.push(CliAiEvent::TextDelta {
                    text: structured.clone(),
                });
            }
            self.output.full_text = structured;
        } else if self.output.full_text.is_empty() {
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
                self.output.full_text = text.clone();
                events.push(CliAiEvent::TextDelta { text });
            }
        }

        self.output.terminal_emitted = true;
        events.push(self.output.done_event());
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
pub(super) struct CodexStreamParser {
    output: RunOutput,
    current_item_id: Option<String>,
    current_item_emitted: String,
    last_error: Option<String>,
}

impl CodexStreamParser {
    fn new(requested_model: Option<String>) -> Self {
        Self {
            output: RunOutput::new(requested_model),
            current_item_id: None,
            current_item_emitted: String::new(),
            last_error: None,
        }
    }

    fn parse_line(&mut self, line: &str) -> Vec<CliAiEvent> {
        let Some(value) = parse_json_line(line) else {
            return Vec::new();
        };

        self.output.record_model(value.get("model"));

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
                self.output.terminal_emitted = true;
                vec![CliAiEvent::Error {
                    message: extract_codex_error(&value),
                }]
            }
            Some("turn.completed") => {
                self.output.record_usage(value.get("usage"));
                self.output.terminal_emitted = true;
                vec![self.output.done_event()]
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
            self.output.full_text.push_str(delta_text);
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
        self.output.full_text.push_str(&delta);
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
    use super::super::test_support::text_delta;
    use super::*;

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
        assert!(parser.output.terminal_emitted);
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
        assert_eq!(parser.output.output_tokens, None);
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
        assert!(parser.output.terminal_emitted);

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
        assert!(parser.output.terminal_emitted);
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
        assert!(p1.output.terminal_emitted);

        // Top-level `error` is kept as a diagnostic and does not abort a subsequent retry.
        let mut p2 = CodexStreamParser::new(None);
        let err = p2.parse_line(r#"{"type":"error","message":"Transient reconnect"}"#);
        assert!(err.is_empty());
        assert!(!p2.output.terminal_emitted);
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
        assert!(p2.output.terminal_emitted);
    }
}
