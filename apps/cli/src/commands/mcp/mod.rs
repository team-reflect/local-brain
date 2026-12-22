//! Native stdio MCP (Model Context Protocol) JSON-RPC 2.0 server (`brain mcp`).
//!
//! Reads newline-delimited JSON-RPC 2.0 messages from stdin and writes
//! newline-delimited JSON-RPC 2.0 responses to stdout. All diagnostics and logs
//! go strictly to stderr so stdout remains a clean protocol channel.

mod resources;
mod schema;
mod tools;

use std::io::{self, BufRead, BufWriter, Write};
use std::path::Path;

use rusqlite::Connection;
use serde_json::{json, Value};

use crate::error::CliError;

/// Process-local lazy embedding model handle kept warm across `brain mcp` tool calls.
pub(super) enum WarmEmbedder {
    Uninitialized,
    Ready(Box<brain_embed::LocalEmbedder>),
    Unavailable,
}

impl WarmEmbedder {
    pub(super) fn get_or_load(
        &mut self,
        conn: &Connection,
    ) -> Option<&mut brain_embed::LocalEmbedder> {
        if matches!(self, Self::Uninitialized) {
            if !brain_embed::supported() {
                eprintln!(
                    "brain mcp: local embeddings unsupported on this platform/CPU, using lexical search"
                );
                *self = Self::Unavailable;
                return None;
            }
            if !brain_embed::has_embeddings(conn).unwrap_or(false) {
                return None;
            }
            match brain_embed::LocalEmbedder::load_default() {
                Ok(embedder) => {
                    eprintln!(
                        "brain mcp: loaded local embedding model ({})",
                        embedder.model_id()
                    );
                    *self = Self::Ready(Box::new(embedder));
                }
                Err(err) => {
                    eprintln!(
                        "brain mcp: semantic embeddings unavailable, falling back to lexical: {err}"
                    );
                    *self = Self::Unavailable;
                }
            }
        }
        match self {
            Self::Ready(embedder) => Some(embedder.as_mut()),
            Self::Uninitialized | Self::Unavailable => None,
        }
    }
}

/// Protocol versions this server implements, oldest first. 2025-03-26 is left out
/// because it requires JSON-RPC batches.
const SUPPORTED_PROTOCOL_VERSIONS: &[&str] = &["2024-11-05", "2025-06-18", "2025-11-25"];
const SERVER_NAME: &str = "local-brain";
const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");

/// The newest supported version that is not newer than the client's request, or the
/// oldest one. Versions are dates, so they compare as text.
fn negotiate_protocol_version(requested: Option<&str>) -> &'static str {
    SUPPORTED_PROTOCOL_VERSIONS
        .iter()
        .rev()
        .find(|version| requested.is_some_and(|requested| **version <= requested))
        .unwrap_or(&SUPPORTED_PROTOCOL_VERSIONS[0])
}

/// Run the stdio MCP JSON-RPC 2.0 loop until stdin reaches EOF.
pub fn serve(conn: &mut Connection, db_path: &Path) -> Result<(), CliError> {
    eprintln!(
        "brain mcp: serving {} ({SERVER_NAME} v{SERVER_VERSION})",
        db_path.display()
    );
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = io::BufReader::new(stdin.lock());
    let mut writer = BufWriter::new(stdout.lock());
    let mut embedder = WarmEmbedder::Uninitialized;
    let mut line = Vec::new();

    loop {
        line.clear();
        let bytes = reader
            .read_until(b'\n', &mut line)
            .map_err(|e| CliError::Runtime(format!("stdin read failed: {e}")))?;
        if bytes == 0 {
            break;
        }
        // Bytes, not a String: a line that is not UTF-8 is one bad message, answered
        // with a parse error, not a reason to stop serving.
        let trimmed = line.trim_ascii();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(response) = handle_raw_line(conn, db_path, &mut embedder, trimmed) {
            let encoded = serde_json::to_string(&response)?;
            writeln!(writer, "{encoded}")
                .map_err(|e| CliError::Runtime(format!("stdout write failed: {e}")))?;
            writer
                .flush()
                .map_err(|e| CliError::Runtime(format!("stdout flush failed: {e}")))?;
        }
    }
    Ok(())
}

pub(super) fn jsonrpc_ok(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
}

pub(super) fn jsonrpc_error(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message.into(),
        }
    })
}

fn handle_raw_line(
    conn: &mut Connection,
    db_path: &Path,
    embedder: &mut WarmEmbedder,
    raw: &[u8],
) -> Option<Value> {
    let request: Value = match serde_json::from_slice(raw) {
        Ok(value) => value,
        Err(err) => {
            eprintln!("brain mcp: parse error: {err}");
            return Some(jsonrpc_error(
                Value::Null,
                -32700,
                format!("parse error: {err}"),
            ));
        }
    };

    let Some(obj) = request.as_object() else {
        return Some(jsonrpc_error(Value::Null, -32600, "invalid request"));
    };

    let id = obj.get("id").cloned();
    let Some(method) = obj.get("method").and_then(Value::as_str) else {
        return id.map(|id| jsonrpc_error(id, -32600, "missing method"));
    };
    let params = obj.get("params").cloned().unwrap_or_else(|| json!({}));

    // Notifications (no `id`) must never receive a response.
    if id.is_none() {
        if method != "notifications/initialized" && method != "notifications/cancelled" {
            eprintln!("brain mcp: ignoring notification '{method}'");
        }
        return None;
    }
    let id = id.unwrap();

    let response = match method {
        "initialize" => {
            let requested = params.get("protocolVersion").and_then(Value::as_str);
            let protocol_version = negotiate_protocol_version(requested);
            jsonrpc_ok(
                id,
                json!({
                    "protocolVersion": protocol_version,
                    "capabilities": {
                        "tools": { "listChanged": false },
                        "resources": { "subscribe": false, "listChanged": false }
                    },
                    "serverInfo": {
                        "name": SERVER_NAME,
                        "version": SERVER_VERSION
                    }
                }),
            )
        }
        "ping" => jsonrpc_ok(id, json!({})),
        "tools/list" => jsonrpc_ok(id, json!({ "tools": schema::tool_definitions() })),
        "tools/call" => tools::handle_tool_call(conn, db_path, embedder, id, &params),
        "resources/list" => jsonrpc_ok(id, json!({ "resources": schema::resource_definitions() })),
        "resources/read" => resources::handle_resource_read(conn, db_path, id, &params),
        other => jsonrpc_error(id, -32601, format!("method not found: {other}")),
    };
    Some(response)
}
