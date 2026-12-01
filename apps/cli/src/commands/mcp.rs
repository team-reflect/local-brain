//! Native stdio MCP (Model Context Protocol) JSON-RPC 2.0 server (`brain mcp`).
//!
//! Reads newline-delimited JSON-RPC 2.0 messages from stdin and writes
//! newline-delimited JSON-RPC 2.0 responses to stdout. All diagnostics and logs
//! go strictly to stderr so stdout remains a clean protocol channel.

use std::io::{self, BufRead, BufWriter, Write};
use std::path::Path;

use rusqlite::{params, params_from_iter, types::Value as SqlValue, Connection, OptionalExtension};
use serde_json::{json, Map, Value};

use super::add::{
    get_daily_brief_value, insert_chunks, insert_evidence_refs, replace_chunks, task_chunk_body,
};
use super::maintenance::health_value;
use super::read::{
    get_records_value, retrieve_value, search_value, show_value, GetRecordsArgs, RetrieveArgs,
    DEFAULT_RECORD_DETAIL_CHARS, MAX_RECORD_DETAIL_CHARS,
};
use super::report::{calendar_value, daily_brief_value, CalendarArgs, CalendarSource};
use super::{now_iso, parse_evidence_refs, parse_links, LinkKind, LinkRef};
use crate::error::CliError;
use crate::id::new_id;

/// Process-local lazy embedding model handle kept warm across `brain mcp` tool calls.
enum WarmEmbedder {
    Uninitialized,
    Ready(Box<brain_embed::LocalEmbedder>),
    Unavailable,
}

impl WarmEmbedder {
    fn get_or_load(&mut self, conn: &Connection) -> Option<&mut brain_embed::LocalEmbedder> {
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

const DEFAULT_PROTOCOL_VERSION: &str = "2024-11-05";
const SERVER_NAME: &str = "local-brain";
const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");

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
    let mut line = String::new();

    loop {
        line.clear();
        let bytes = reader
            .read_line(&mut line)
            .map_err(|e| CliError::Runtime(format!("stdin read failed: {e}")))?;
        if bytes == 0 {
            break;
        }
        let trimmed = line.trim();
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

fn jsonrpc_ok(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
}

fn jsonrpc_error(id: Value, code: i64, message: impl Into<String>) -> Value {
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
    raw: &str,
) -> Option<Value> {
    let request: Value = match serde_json::from_str(raw) {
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
            let protocol_version = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .filter(|v| !v.trim().is_empty())
                .unwrap_or(DEFAULT_PROTOCOL_VERSION);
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
        "tools/list" => jsonrpc_ok(id, json!({ "tools": tool_definitions() })),
        "tools/call" => handle_tool_call(conn, db_path, embedder, id, &params),
        "resources/list" => jsonrpc_ok(id, json!({ "resources": resource_definitions() })),
        "resources/read" => handle_resource_read(conn, db_path, id, &params),
        other => jsonrpc_error(id, -32601, format!("method not found: {other}")),
    };
    Some(response)
}

fn resource_definitions() -> Value {
    json!([
        {
            "uri": "brain://today",
            "name": "Today Snapshot",
            "description": "Actionable daily tasks, waiting items, recent interactions, latest daily brief, and brain health summary.",
            "mimeType": "application/json"
        },
        {
            "uri": "brain://projects",
            "name": "Active Projects",
            "description": "Active projects in Local Brain with status, summary, target date, and open task counts.",
            "mimeType": "application/json"
        },
        {
            "uri": "brain://health",
            "name": "Brain Health",
            "description": "Database size, record counts, source freshness watermarks, embedding coverage, duplicate notes, and stale tasks.",
            "mimeType": "application/json"
        }
    ])
}

fn handle_resource_read(conn: &Connection, db_path: &Path, id: Value, params: &Value) -> Value {
    let Some(uri) = params.get("uri").and_then(Value::as_str) else {
        return jsonrpc_error(id, -32602, "missing resource uri");
    };
    let result = match uri {
        "brain://today" => daily_brief_value(conn, Some(db_path)),
        "brain://projects" => projects_resource(conn),
        "brain://health" => health_value(conn, Some(db_path)),
        other => {
            return jsonrpc_error(id, -32002, format!("unknown resource uri: {other}"));
        }
    };
    match result {
        Ok(value) => match serde_json::to_string_pretty(&value) {
            Ok(text) => jsonrpc_ok(
                id,
                json!({
                    "contents": [{
                        "uri": uri,
                        "mimeType": "application/json",
                        "text": text,
                    }]
                }),
            ),
            Err(err) => jsonrpc_error(id, -32603, format!("serialization failed: {err}")),
        },
        Err(err) => jsonrpc_error(id, -32603, err.to_string()),
    }
}

fn projects_resource(conn: &Connection) -> Result<Value, CliError> {
    let mut stmt = conn.prepare(
        "SELECT p.id, p.name, p.status, p.kind, p.summary, p.target_date,
                COUNT(CASE
                  WHEN t.archived_at IS NULL
                   AND t.status IN ('open', 'in_progress', 'waiting', 'blocked')
                  THEN 1
                END) AS open_tasks
         FROM projects p
         LEFT JOIN tasks t ON t.project_id = p.id
         WHERE p.archived_at IS NULL AND p.completed_on IS NULL
         GROUP BY p.id
         ORDER BY (p.status = 'active') DESC, p.updated_at DESC, p.name ASC",
    )?;
    let projects: Vec<Value> = stmt
        .query_map([], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "name": row.get::<_, String>(1)?,
                "status": row.get::<_, String>(2)?,
                "kind": row.get::<_, Option<String>>(3)?,
                "summary": row.get::<_, Option<String>>(4)?,
                "targetDate": row.get::<_, Option<String>>(5)?,
                "openTaskCount": row.get::<_, i64>(6)?,
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({
        "count": projects.len(),
        "projects": projects,
    }))
}

fn tool_definitions() -> Value {
    json!([
        {
            "name": "brain_retrieve",
            "description": "Grounded chunk-level recall over universal content_chunks. Pass a query or structural filters (recordTypes, kinds, person, project, after, before).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Search query or topic keywords." },
                    "recordTypes": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Filter by record types (e.g. interaction, document, memory, ai_note, person, project, task)."
                    },
                    "kinds": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Filter interaction-backed chunks by interaction kind (e.g. email, meeting, message, event)."
                    },
                    "person": { "type": "string", "description": "Filter to records linked to this person (ID, full name, preferred name, or email)." },
                    "project": { "type": "string", "description": "Filter to records linked to this project (ID or name)." },
                    "after": { "type": "string", "description": "Only records on/after this ISO timestamp or YYYY-MM-DD date." },
                    "before": { "type": "string", "description": "Only records on/before this ISO timestamp or YYYY-MM-DD date." },
                    "sort": { "type": "string", "enum": ["relevance", "recency"], "default": "relevance" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 20 },
                    "maxPerRecord": { "type": "integer", "minimum": 1, "maximum": 50, "description": "Max chunks returned per distinct record (defaults to 1 when limit <= 10, else 2)." },
                    "lexicalOnly": { "type": "boolean", "default": false, "description": "Skip semantic vector search and run FTS5 lexical retrieval only." }
                }
            }
        },
        {
            "name": "brain_get_records",
            "description": "Load bounded record text and cited chunks for record refs returned by brain_retrieve.",
            "inputSchema": {
                "type": "object",
                "required": ["records"],
                "properties": {
                    "records": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Record refs in kind:id format (e.g. interaction:01ABC, document:01XYZ)."
                    },
                    "chunkIds": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Optional chunk IDs to focus context around."
                    },
                    "maxCharsPerRecord": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 12000,
                        "default": 4000
                    }
                }
            }
        },
        {
            "name": "brain_search",
            "description": "Quick navigational search across people, organizations, projects, tasks, documents, interactions, assets, and tags.",
            "inputSchema": {
                "type": "object",
                "required": ["query"],
                "properties": {
                    "query": { "type": "string", "description": "Search text or #tag-slug filter." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 20 }
                }
            }
        },
        {
            "name": "brain_show",
            "description": "Show detailed fields for a single Local Brain record by kind and ID (or name for person, organization, and project).",
            "inputSchema": {
                "type": "object",
                "required": ["kind", "id"],
                "properties": {
                    "kind": {
                        "type": "string",
                        "enum": ["person", "organization", "project", "task", "document", "interaction"]
                    },
                    "id": { "type": "string", "description": "Record ID, or case-insensitive name/prefix/substring for person, organization, or project." }
                }
            }
        },
        {
            "name": "brain_today",
            "description": "Actionable daily snapshot: overdue/today/soon/waiting tasks, upcoming events, recent high-signal interactions (<= now), latest daily brief, and brain health summary.",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "brain_calendar",
            "description": "Chronological ascending events and meetings (live macOS EventKit when enabled and authorized, or SQLite database fallback) with location, start/end, CRM-resolved participants, summary/excerpt, and structured booking/lodging/flight metadata.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "after": { "type": "string", "description": "Start date or ISO timestamp (defaults to today)." },
                    "before": { "type": "string", "description": "End date or ISO timestamp (defaults to +14 days)." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200, "default": 30 },
                    "query": { "type": "string", "description": "Optional substring filter across title, location, summary, details, and participants." },
                    "source": { "type": "string", "enum": ["auto", "live", "db"], "default": "auto", "description": "Calendar source: auto (live EventKit when enabled & authorized, else database), live (require EventKit), or db (SQLite only)." }
                }
            }
        },
        {
            "name": "brain_brief_get",
            "description": "Fetch the latest or date-specific daily_brief AI note.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "date": { "type": "string", "description": "Optional YYYY-MM-DD date. Omit for latest brief." }
                }
            }
        },
        {
            "name": "brain_health",
            "description": "Database health: byte size, entity counts, source freshness watermarks, embedding coverage, duplicate AI notes, stale tasks, and unresolved participants.",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "brain_tasks_list",
            "description": "List tasks cleanly with project and assignee names. Supports filtering by status, project, and staleness.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "status": {
                        "type": "string",
                        "description": "active (default), all, open, in_progress, waiting, blocked, done, or cancelled."
                    },
                    "project": { "type": "string", "description": "Filter by project ID or name." },
                    "staleDays": { "type": "integer", "minimum": 1, "description": "Only undated active tasks older than N days." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200, "default": 50 }
                }
            }
        },
        {
            "name": "brain_tasks_add",
            "description": "Create a new task with optional description, status, priority, due/scheduled dates, project, typed links, and chunk evidence.",
            "inputSchema": {
                "type": "object",
                "required": ["title"],
                "properties": {
                    "title": { "type": "string" },
                    "description": { "type": "string" },
                    "status": { "type": "string", "enum": ["open", "in_progress", "waiting", "blocked", "done", "cancelled"], "default": "open" },
                    "priority": { "type": "integer" },
                    "dueAt": { "type": "string" },
                    "scheduledFor": { "type": "string" },
                    "project": { "type": "string", "description": "Project ID or exact name." },
                    "links": { "type": "array", "items": { "type": "string" }, "description": "Typed links in kind:id format." },
                    "evidence": { "type": "array", "items": { "type": "string" }, "description": "Chunk evidence refs (record_type:id#0 or record_type:id~\"quote\")." }
                }
            }
        },
        {
            "name": "brain_tasks_update",
            "description": "Update an existing active task's fields, project, links, or evidence.",
            "inputSchema": {
                "type": "object",
                "required": ["id"],
                "properties": {
                    "id": { "type": "string" },
                    "title": { "type": "string" },
                    "description": { "type": "string" },
                    "status": { "type": "string", "enum": ["open", "in_progress", "waiting", "blocked", "done", "cancelled"] },
                    "priority": { "type": "integer" },
                    "dueAt": { "type": "string" },
                    "scheduledFor": { "type": "string" },
                    "project": { "type": "string", "description": "Project ID or exact name." },
                    "links": { "type": "array", "items": { "type": "string" } },
                    "evidence": { "type": "array", "items": { "type": "string" } }
                }
            }
        },
        {
            "name": "brain_tasks_complete",
            "description": "Mark an existing active task done with optional chunk evidence.",
            "inputSchema": {
                "type": "object",
                "required": ["id"],
                "properties": {
                    "id": { "type": "string" },
                    "evidence": { "type": "array", "items": { "type": "string" } }
                }
            }
        },
        {
            "name": "brain_remember",
            "description": "Store an atomic curated memory with optional confidence, typed links, and chunk evidence.",
            "inputSchema": {
                "type": "object",
                "required": ["claim"],
                "properties": {
                    "kind": {
                        "type": "string",
                        "enum": ["fact", "preference", "decision", "commitment", "instruction", "risk", "idea"],
                        "default": "fact"
                    },
                    "claim": { "type": "string" },
                    "confidence": { "type": "number", "minimum": 0.0, "maximum": 1.0 },
                    "links": { "type": "array", "items": { "type": "string" } },
                    "evidence": { "type": "array", "items": { "type": "string" } }
                }
            }
        }
    ])
}

fn handle_tool_call(
    conn: &mut Connection,
    db_path: &Path,
    embedder: &mut WarmEmbedder,
    id: Value,
    params: &Value,
) -> Value {
    let Some(name) = params.get("name").and_then(Value::as_str) else {
        return jsonrpc_error(id, -32602, "missing tool name");
    };
    let empty_args = Map::new();
    let args = params
        .get("arguments")
        .and_then(Value::as_object)
        .unwrap_or(&empty_args);

    let outcome = match name {
        "brain_retrieve" => tool_retrieve(conn, embedder, args),
        "brain_get_records" => tool_get_records(conn, args),
        "brain_search" => tool_search(conn, args),
        "brain_show" => tool_show(conn, args),
        "brain_today" => daily_brief_value(conn, Some(db_path)),
        "brain_calendar" => tool_calendar(conn, args),
        "brain_brief_get" => tool_brief_get(conn, args),
        "brain_health" => health_value(conn, Some(db_path)),
        "brain_tasks_list" => tool_tasks_list(conn, args),
        "brain_tasks_add" => tool_tasks_add(conn, args),
        "brain_tasks_update" => tool_tasks_update(conn, args),
        "brain_tasks_complete" => tool_tasks_complete(conn, args),
        "brain_remember" => tool_remember(conn, args),
        other => return jsonrpc_error(id, -32602, format!("unknown tool: {other}")),
    };

    match outcome {
        Ok(value) => match serde_json::to_string_pretty(&value) {
            Ok(text) => jsonrpc_ok(
                id,
                json!({
                    "content": [{ "type": "text", "text": text }],
                    "isError": false,
                }),
            ),
            Err(err) => jsonrpc_error(id, -32603, format!("serialization failed: {err}")),
        },
        Err(err) => jsonrpc_ok(
            id,
            json!({
                "content": [{ "type": "text", "text": err.to_string() }],
                "isError": true,
            }),
        ),
    }
}

fn opt_str<'a>(args: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn req_str<'a>(args: &'a Map<String, Value>, key: &str) -> Result<&'a str, CliError> {
    opt_str(args, key)
        .ok_or_else(|| CliError::Runtime(format!("missing required argument '{key}'")))
}

fn str_array(args: &Map<String, Value>, key: &str) -> Result<Vec<String>, CliError> {
    let Some(val) = args.get(key) else {
        return Ok(Vec::new());
    };
    if val.is_null() {
        return Ok(Vec::new());
    }
    let Some(arr) = val.as_array() else {
        return Err(CliError::Runtime(format!(
            "'{key}' must be an array of strings"
        )));
    };
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(s) = item.as_str() else {
            return Err(CliError::Runtime(format!("'{key}' items must be strings")));
        };
        if !s.trim().is_empty() {
            out.push(s.trim().to_string());
        }
    }
    Ok(out)
}

fn opt_usize(args: &Map<String, Value>, key: &str, default: usize) -> usize {
    args.get(key)
        .and_then(Value::as_u64)
        .map(|n| n as usize)
        .unwrap_or(default)
}

fn opt_i64(args: &Map<String, Value>, key: &str) -> Option<i64> {
    args.get(key).and_then(Value::as_i64)
}

fn tool_retrieve(
    conn: &Connection,
    embedder: &mut WarmEmbedder,
    args: &Map<String, Value>,
) -> Result<Value, CliError> {
    let query = opt_str(args, "query");
    let record_types = str_array(args, "recordTypes")?;
    let kinds = str_array(args, "kinds")?;
    let person = opt_str(args, "person");
    let project = opt_str(args, "project");
    let after = opt_str(args, "after");
    let before = opt_str(args, "before");
    let sort = opt_str(args, "sort").unwrap_or("relevance");
    let limit = opt_usize(args, "limit", 20).clamp(1, 100);
    let max_per_record = args
        .get("maxPerRecord")
        .and_then(Value::as_u64)
        .map(|n| (n as usize).clamp(1, 50));
    let lexical_only = args
        .get("lexicalOnly")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let record_type_refs: Vec<&str> = record_types.iter().map(String::as_str).collect();
    let kind_refs: Vec<&str> = kinds.iter().map(String::as_str).collect();
    let warm = if !lexical_only && sort != "recency" && query.is_some_and(|q| !q.trim().is_empty())
    {
        embedder.get_or_load(conn)
    } else {
        None
    };

    retrieve_value(
        conn,
        RetrieveArgs {
            query,
            record_types: record_type_refs,
            kinds: kind_refs,
            person,
            project,
            after,
            before,
            sort,
            limit,
            max_per_record,
            lexical_only,
        },
        warm,
    )
}

fn tool_calendar(conn: &Connection, args: &Map<String, Value>) -> Result<Value, CliError> {
    let after = opt_str(args, "after");
    let before = opt_str(args, "before");
    let limit = opt_usize(args, "limit", 30).clamp(1, 200);
    let query = opt_str(args, "query");
    let source = match opt_str(args, "source") {
        Some(raw) => CalendarSource::parse(raw)?,
        None => CalendarSource::Auto,
    };
    calendar_value(
        conn,
        CalendarArgs {
            after,
            before,
            limit,
            query,
            source,
        },
    )
}

fn tool_get_records(conn: &Connection, args: &Map<String, Value>) -> Result<Value, CliError> {
    let record_refs = str_array(args, "records")?;
    let chunk_ids = str_array(args, "chunkIds")?;
    let max_chars = opt_usize(args, "maxCharsPerRecord", DEFAULT_RECORD_DETAIL_CHARS)
        .clamp(1, MAX_RECORD_DETAIL_CHARS);
    let record_ref_slices: Vec<&str> = record_refs.iter().map(String::as_str).collect();
    let chunk_id_slices: Vec<&str> = chunk_ids.iter().map(String::as_str).collect();
    get_records_value(
        conn,
        GetRecordsArgs {
            records: record_ref_slices,
            chunk_ids: chunk_id_slices,
            max_chars_per_record: max_chars,
        },
    )
}

fn tool_search(conn: &Connection, args: &Map<String, Value>) -> Result<Value, CliError> {
    let query = req_str(args, "query")?;
    let limit = opt_usize(args, "limit", 20).clamp(1, 100);
    search_value(conn, query, limit)
}

fn tool_show(conn: &Connection, args: &Map<String, Value>) -> Result<Value, CliError> {
    let kind = req_str(args, "kind")?;
    let id = req_str(args, "id")?;
    show_value(conn, kind, id)
}

fn tool_brief_get(conn: &Connection, args: &Map<String, Value>) -> Result<Value, CliError> {
    let date = opt_str(args, "date");
    match get_daily_brief_value(conn, date)? {
        Some(mut val) => {
            if let Some(obj) = val.as_object_mut() {
                obj.insert("found".to_string(), json!(true));
            }
            Ok(val)
        }
        None => Ok(json!({
            "found": false,
            "date": date,
            "brief": Value::Null,
        })),
    }
}

fn normalize_task_status(raw: &str) -> Result<String, CliError> {
    let status = raw.trim().to_lowercase();
    match status.as_str() {
        "open" | "in_progress" | "waiting" | "blocked" | "done" | "cancelled" => Ok(status),
        _ => Err(CliError::Runtime(format!(
            "invalid task status '{raw}' (expected open, in_progress, waiting, blocked, done, or cancelled)"
        ))),
    }
}

fn resolve_project_id(conn: &Connection, raw: &str) -> Result<String, CliError> {
    let key = raw.trim();
    conn.query_row(
        "SELECT id FROM projects
         WHERE archived_at IS NULL AND (id = ?1 OR lower(name) = lower(?1))
         ORDER BY (id = ?1) DESC, updated_at DESC
         LIMIT 1",
        params![key],
        |row| row.get::<_, String>(0),
    )
    .optional()?
    .ok_or_else(|| CliError::NotFound(format!("project '{raw}' not found")))
}

fn tool_tasks_list(conn: &Connection, args: &Map<String, Value>) -> Result<Value, CliError> {
    let status_filter = opt_str(args, "status").unwrap_or("active").to_lowercase();
    let project = opt_str(args, "project");
    let stale_days = args.get("staleDays").and_then(Value::as_u64);
    let limit = opt_usize(args, "limit", 50).clamp(1, 200);

    let mut sql = String::from(
        "SELECT t.id, t.title, t.description, t.status, t.priority, t.due_at,
                t.scheduled_for, t.project_id, p.name AS project_name,
                t.updated_at, julianday('now') - julianday(t.updated_at) AS days_stale
         FROM tasks t
         LEFT JOIN projects p ON p.id = t.project_id
         WHERE t.archived_at IS NULL",
    );
    let mut qparams: Vec<SqlValue> = Vec::new();
    match status_filter.as_str() {
        "active" => {
            sql.push_str(" AND t.status IN ('open', 'in_progress', 'waiting', 'blocked')");
        }
        "all" => {}
        other => {
            let valid = normalize_task_status(other)?;
            sql.push_str(" AND t.status = ?");
            qparams.push(SqlValue::from(valid));
        }
    }
    if let Some(proj) = project {
        sql.push_str(" AND (t.project_id = ? OR lower(COALESCE(p.name, '')) = lower(?))");
        qparams.push(SqlValue::from(proj.to_string()));
        qparams.push(SqlValue::from(proj.to_string()));
    }
    if let Some(days) = stale_days {
        sql.push_str(
            " AND t.due_at IS NULL AND t.updated_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?)",
        );
        qparams.push(SqlValue::from(format!("-{days} days")));
    }
    sql.push_str(" ORDER BY (t.due_at IS NULL) ASC, t.due_at ASC, t.updated_at DESC LIMIT ?");
    qparams.push(SqlValue::from(limit as i64));

    let mut stmt = conn.prepare(&sql)?;
    let rows: Vec<Value> = stmt
        .query_map(params_from_iter(qparams), |row| {
            let id: String = row.get(0)?;
            let days_stale = row.get::<_, Option<f64>>(10)?.unwrap_or(0.0).max(0.0);
            Ok(json!({
                "id": id,
                "title": row.get::<_, String>(1)?,
                "description": row.get::<_, Option<String>>(2)?,
                "status": row.get::<_, String>(3)?,
                "priority": row.get::<_, Option<i64>>(4)?,
                "dueAt": row.get::<_, Option<String>>(5)?,
                "scheduledFor": row.get::<_, Option<String>>(6)?,
                "projectId": row.get::<_, Option<String>>(7)?,
                "projectName": row.get::<_, Option<String>>(8)?,
                "updatedAt": row.get::<_, String>(9)?,
                "daysStale": (days_stale * 10.0).round() / 10.0,
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);

    // Attach linked people/assignees cleanly.
    let mut tasks = Vec::with_capacity(rows.len());
    for mut task in rows {
        let task_id = task["id"].as_str().unwrap_or("").to_string();
        let mut pstmt = conn.prepare(
            "SELECT tp.person_id, p.full_name, tp.role
             FROM task_people tp
             JOIN people p ON p.id = tp.person_id
             WHERE tp.task_id = ?1 AND p.archived_at IS NULL
             ORDER BY p.full_name ASC",
        )?;
        let people: Vec<Value> = pstmt
            .query_map(params![&task_id], |row| {
                Ok(json!({
                    "id": row.get::<_, String>(0)?,
                    "name": row.get::<_, String>(1)?,
                    "role": row.get::<_, Option<String>>(2)?,
                }))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if let Some(obj) = task.as_object_mut() {
            obj.insert("people".to_string(), Value::Array(people));
        }
        tasks.push(task);
    }

    Ok(json!({
        "count": tasks.len(),
        "tasks": tasks,
    }))
}

fn apply_task_links(conn: &Connection, task_id: &str, links: &[LinkRef]) -> Result<(), CliError> {
    if links
        .iter()
        .filter(|link| link.kind == LinkKind::Project)
        .count()
        > 1
    {
        return Err(CliError::Runtime(
            "a task can link to only one project".into(),
        ));
    }
    for link in links {
        match link.kind {
            LinkKind::Person => {
                conn.execute(
                    "INSERT OR IGNORE INTO task_people (id, task_id, person_id) VALUES (?1,?2,?3)",
                    params![new_id(), task_id, link.id],
                )?;
            }
            LinkKind::Organization => {
                conn.execute(
                    "INSERT OR IGNORE INTO task_organizations (id, task_id, organization_id) VALUES (?1,?2,?3)",
                    params![new_id(), task_id, link.id],
                )?;
            }
            LinkKind::Project => {
                conn.execute(
                    "UPDATE tasks SET project_id = ?1 WHERE id = ?2",
                    params![link.id, task_id],
                )?;
            }
            LinkKind::Task => {
                return Err(CliError::Runtime(
                    "a task cannot link to another task".into(),
                ));
            }
            LinkKind::Document => {
                conn.execute(
                    "INSERT OR IGNORE INTO task_documents (id, task_id, document_id) VALUES (?1,?2,?3)",
                    params![new_id(), task_id, link.id],
                )?;
            }
            LinkKind::Interaction => {
                conn.execute(
                    "UPDATE tasks
                     SET origin_interaction_id = COALESCE(origin_interaction_id, ?1)
                     WHERE id = ?2",
                    params![link.id, task_id],
                )?;
                conn.execute(
                    "INSERT OR IGNORE INTO task_interactions (id, task_id, interaction_id) VALUES (?1,?2,?3)",
                    params![new_id(), task_id, link.id],
                )?;
            }
        }
    }
    Ok(())
}

fn tool_tasks_add(conn: &mut Connection, args: &Map<String, Value>) -> Result<Value, CliError> {
    let title = req_str(args, "title")?;
    let description = opt_str(args, "description");
    let status = normalize_task_status(opt_str(args, "status").unwrap_or("open"))?;
    let priority = opt_i64(args, "priority");
    let due_at = opt_str(args, "dueAt");
    let scheduled_for = opt_str(args, "scheduledFor");
    let project_id = match opt_str(args, "project") {
        Some(raw) => Some(resolve_project_id(conn, raw)?),
        None => None,
    };
    let links = parse_links(&str_array(args, "links")?)?;
    let evidence = parse_evidence_refs(&str_array(args, "evidence")?)?;

    let id = new_id();
    let tx = conn.transaction()?;
    let completed_at = if status == "done" {
        Some(now_iso(&tx)?)
    } else {
        None
    };
    tx.execute(
        "INSERT INTO tasks
           (id, title, description, status, priority, project_id, due_at, scheduled_for, completed_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        params![
            &id,
            title,
            description,
            &status,
            priority,
            project_id.as_deref(),
            due_at,
            scheduled_for,
            completed_at.as_deref(),
        ],
    )?;
    apply_task_links(&tx, &id, &links)?;
    let chunk_body = task_chunk_body(title, description);
    if !chunk_body.is_empty() {
        insert_chunks(&tx, "task", &id, &chunk_body)?;
    }
    insert_evidence_refs(&tx, "task", &id, &evidence)?;
    tx.commit()?;

    Ok(json!({
        "kind": "task",
        "id": id,
        "title": title,
        "status": status,
        "projectId": project_id,
        "links": links.len(),
        "evidence": evidence.len(),
    }))
}

fn tool_tasks_update(conn: &mut Connection, args: &Map<String, Value>) -> Result<Value, CliError> {
    let id = req_str(args, "id")?;
    let title = opt_str(args, "title");
    let description = args.get("description").and_then(Value::as_str);
    let status = opt_str(args, "status")
        .map(normalize_task_status)
        .transpose()?;
    let priority = opt_i64(args, "priority");
    let due_at = args.get("dueAt").and_then(Value::as_str);
    let scheduled_for = args.get("scheduledFor").and_then(Value::as_str);
    let project_id = match opt_str(args, "project") {
        Some(raw) => Some(resolve_project_id(conn, raw)?),
        None => None,
    };
    let links = parse_links(&str_array(args, "links")?)?;
    let evidence = parse_evidence_refs(&str_array(args, "evidence")?)?;

    let tx = conn.transaction()?;
    let exists: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM tasks WHERE id = ?1 AND archived_at IS NULL LIMIT 1",
            params![id],
            |row| row.get(0),
        )
        .optional()?;
    if exists.is_none() {
        return Err(CliError::NotFound(format!("no active task {id}")));
    }

    let mut sets = Vec::new();
    let mut vals: Vec<SqlValue> = Vec::new();
    if let Some(title) = title {
        sets.push(format!("title = ?{}", vals.len() + 1));
        vals.push(SqlValue::from(title.to_string()));
    }
    if let Some(desc) = description {
        sets.push(format!("description = ?{}", vals.len() + 1));
        let cleaned = desc.trim();
        vals.push(if cleaned.is_empty() {
            SqlValue::Null
        } else {
            SqlValue::from(cleaned.to_string())
        });
    }
    if let Some(status) = status.as_deref() {
        let done = status == "done";
        sets.push(format!("status = ?{}", vals.len() + 1));
        vals.push(SqlValue::from(status.to_string()));
        sets.push(format!("completed_at = ?{}", vals.len() + 1));
        vals.push(if done {
            SqlValue::from(now_iso(&tx)?)
        } else {
            SqlValue::Null
        });
    }
    if let Some(priority) = priority {
        sets.push(format!("priority = ?{}", vals.len() + 1));
        vals.push(SqlValue::from(priority));
    }
    if let Some(due_at) = due_at {
        sets.push(format!("due_at = ?{}", vals.len() + 1));
        let cleaned = due_at.trim();
        vals.push(if cleaned.is_empty() {
            SqlValue::Null
        } else {
            SqlValue::from(cleaned.to_string())
        });
    }
    if let Some(scheduled_for) = scheduled_for {
        sets.push(format!("scheduled_for = ?{}", vals.len() + 1));
        let cleaned = scheduled_for.trim();
        vals.push(if cleaned.is_empty() {
            SqlValue::Null
        } else {
            SqlValue::from(cleaned.to_string())
        });
    }
    if let Some(project_id) = project_id {
        sets.push(format!("project_id = ?{}", vals.len() + 1));
        vals.push(SqlValue::from(project_id));
    }
    sets.push("updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')".to_string());
    vals.push(SqlValue::from(id.to_string()));
    let sql = format!(
        "UPDATE tasks SET {} WHERE id = ?{}",
        sets.join(", "),
        vals.len()
    );
    tx.execute(&sql, params_from_iter(vals))?;
    apply_task_links(&tx, id, &links)?;
    let (cur_title, cur_desc): (String, Option<String>) = tx.query_row(
        "SELECT title, description FROM tasks WHERE id = ?1",
        params![id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    replace_chunks(
        &tx,
        "task",
        id,
        &task_chunk_body(&cur_title, cur_desc.as_deref()),
    )?;
    insert_evidence_refs(&tx, "task", id, &evidence)?;
    tx.commit()?;

    Ok(json!({
        "kind": "task",
        "id": id,
        "updated": true,
        "links": links.len(),
        "evidence": evidence.len(),
    }))
}

fn tool_tasks_complete(
    conn: &mut Connection,
    args: &Map<String, Value>,
) -> Result<Value, CliError> {
    let id = req_str(args, "id")?;
    let evidence = parse_evidence_refs(&str_array(args, "evidence")?)?;
    let tx = conn.transaction()?;
    let exists: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM tasks WHERE id = ?1 AND archived_at IS NULL LIMIT 1",
            params![id],
            |row| row.get(0),
        )
        .optional()?;
    if exists.is_none() {
        return Err(CliError::NotFound(format!("no active task {id}")));
    }
    let completed_at = now_iso(&tx)?;
    tx.execute(
        "UPDATE tasks
         SET status = 'done',
             completed_at = ?1,
             updated_at = ?1
         WHERE id = ?2",
        params![&completed_at, id],
    )?;
    insert_evidence_refs(&tx, "task", id, &evidence)?;
    tx.commit()?;

    Ok(json!({
        "kind": "task",
        "id": id,
        "status": "done",
        "completedAt": completed_at,
        "evidence": evidence.len(),
    }))
}

fn tool_remember(conn: &mut Connection, args: &Map<String, Value>) -> Result<Value, CliError> {
    let claim = req_str(args, "claim")?;
    let kind = opt_str(args, "kind").unwrap_or("fact");
    let confidence = args.get("confidence").and_then(Value::as_f64);
    if let Some(conf) = confidence {
        if !(0.0..=1.0).contains(&conf) {
            return Err(CliError::Runtime(
                "confidence must be between 0.0 and 1.0".into(),
            ));
        }
    }
    let links = parse_links(&str_array(args, "links")?)?;
    let evidence = parse_evidence_refs(&str_array(args, "evidence")?)?;

    let id = new_id();
    let tx = conn.transaction()?;
    let created = now_iso(&tx)?;
    tx.execute(
        "INSERT INTO memories (id, kind, claim, confidence, valid_from)
         VALUES (?1,?2,?3,?4,?5)",
        params![&id, kind, claim, confidence, &created],
    )?;
    let chunk_count = insert_chunks(&tx, "memory", &id, claim)?;
    for link in &links {
        tx.execute(
            "INSERT INTO memory_links (id, memory_id, record_type, record_id)
             VALUES (?1,?2,?3,?4)",
            params![new_id(), &id, link.kind.as_str(), link.id],
        )?;
    }
    insert_evidence_refs(&tx, "memory", &id, &evidence)?;
    tx.commit()?;

    Ok(json!({
        "kind": "memory",
        "id": id,
        "memoryKind": kind,
        "claim": claim,
        "confidence": confidence,
        "links": links.len(),
        "evidence": evidence.len(),
        "chunkCount": chunk_count,
    }))
}
