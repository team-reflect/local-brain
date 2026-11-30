//! Native stdio MCP (Model Context Protocol) JSON-RPC 2.0 server (`brain mcp`).
//!
//! Reads newline-delimited JSON-RPC 2.0 messages from stdin and writes
//! newline-delimited JSON-RPC 2.0 responses to stdout. All diagnostics and logs
//! go strictly to stderr so stdout remains a clean protocol channel.

use std::io::{self, BufRead, BufWriter, Write};
use std::path::Path;

use rusqlite::{params, params_from_iter, types::Value as SqlValue, Connection, OptionalExtension};
use serde_json::{json, Map, Value};

use super::add::{get_daily_brief_value, insert_chunks, insert_evidence_refs};
use super::maintenance::health_value;
use super::record_ref::record_table;
use super::report::daily_brief_value;
use super::{
    now_iso, parse_evidence_refs, parse_links, to_like_pattern, to_like_pattern_lower,
    to_match_query, LinkKind, LinkRef,
};
use crate::error::CliError;
use crate::id::new_id;

const DEFAULT_PROTOCOL_VERSION: &str = "2024-11-05";
const SERVER_NAME: &str = "local-brain";
const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");

const DEFAULT_RECORD_DETAIL_CHARS: usize = 4000;
const MAX_RECORD_DETAIL_CHARS: usize = 12000;
const RECENCY_HALF_LIFE_DAYS: f64 = 90.0;

const CHUNK_RECORD_JOINS: &str = "
  LEFT JOIN people p ON p.id = cc.record_id AND cc.record_type = 'person'
  LEFT JOIN organizations o ON o.id = cc.record_id AND cc.record_type = 'organization'
  LEFT JOIN organization_profiles op ON op.id = cc.record_id AND cc.record_type = 'organization_profile'
  LEFT JOIN projects pr ON pr.id = cc.record_id AND cc.record_type = 'project'
  LEFT JOIN tasks t ON t.id = cc.record_id AND cc.record_type = 'task'
  LEFT JOIN documents d ON d.id = cc.record_id AND cc.record_type = 'document'
  LEFT JOIN interactions i ON i.id = cc.record_id AND cc.record_type = 'interaction'
  LEFT JOIN interaction_transcripts tr ON tr.id = cc.record_id AND cc.record_type = 'interaction_transcript'
  LEFT JOIN interactions transcript_interaction ON transcript_interaction.id = tr.interaction_id
  LEFT JOIN ai_notes an ON an.id = cc.record_id AND cc.record_type = 'ai_note'
  LEFT JOIN extracted_facts ef ON ef.id = cc.record_id AND cc.record_type = 'extracted_fact'
  LEFT JOIN memories m ON m.id = cc.record_id AND cc.record_type = 'memory'
  LEFT JOIN assets a ON a.id = cc.record_id AND cc.record_type = 'asset'
";

const CHUNK_VISIBILITY_FILTER: &str = "(
    (cc.record_type = 'person' AND p.archived_at IS NULL)
    OR (cc.record_type = 'organization' AND o.archived_at IS NULL)
    OR (cc.record_type = 'organization_profile' AND op.id IS NOT NULL)
    OR (cc.record_type = 'project' AND pr.archived_at IS NULL)
    OR (cc.record_type = 'task' AND t.archived_at IS NULL)
    OR (cc.record_type = 'document' AND d.archived_at IS NULL)
    OR (cc.record_type = 'interaction' AND i.archived_at IS NULL)
    OR (cc.record_type = 'interaction_transcript' AND tr.id IS NOT NULL AND transcript_interaction.archived_at IS NULL)
    OR (cc.record_type = 'ai_note' AND an.id IS NOT NULL)
    OR (cc.record_type = 'extracted_fact' AND ef.archived_at IS NULL)
    OR (cc.record_type = 'memory' AND m.archived_at IS NULL)
    OR (cc.record_type = 'asset' AND a.archived_at IS NULL)
)";

const CHUNK_RECORD_TITLE: &str = "COALESCE(
    p.full_name,
    o.name,
    op.one_line_description,
    pr.name,
    t.title,
    d.title,
    i.title,
    transcript_interaction.title,
    an.title,
    ef.key,
    m.claim,
    a.original_filename,
    a.storage_path
)";

const CHUNK_RECORD_DATE: &str = "COALESCE(
    i.occurred_at,
    transcript_interaction.occurred_at,
    d.occurred_at,
    d.authored_at,
    t.due_at,
    an.generated_at,
    ef.observed_at,
    m.valid_from,
    p.last_interaction_at,
    d.updated_at,
    i.updated_at,
    p.updated_at,
    o.updated_at,
    pr.updated_at,
    t.updated_at,
    an.updated_at,
    ef.updated_at,
    m.updated_at,
    a.updated_at
)";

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
        if let Some(response) = handle_raw_line(conn, db_path, trimmed) {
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

fn handle_raw_line(conn: &mut Connection, db_path: &Path, raw: &str) -> Option<Value> {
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
        "tools/call" => handle_tool_call(conn, db_path, id, &params),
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
            "description": "Grounded chunk-level recall over universal content_chunks. Pass a query or structural filters (recordTypes, kinds, after, before).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Search query or topic keywords." },
                    "recordTypes": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Filter by record types (e.g. interaction, document, memory, ai_note, person, project)."
                    },
                    "kinds": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Filter interaction-backed chunks by interaction kind (e.g. email, meeting, message, event)."
                    },
                    "after": { "type": "string", "description": "Only records on/after this ISO timestamp or YYYY-MM-DD date." },
                    "before": { "type": "string", "description": "Only records on/before this ISO timestamp or YYYY-MM-DD date." },
                    "sort": { "type": "string", "enum": ["relevance", "recency"], "default": "relevance" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 20 }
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
            "description": "Show detailed fields for a single Local Brain record by kind and ID.",
            "inputSchema": {
                "type": "object",
                "required": ["kind", "id"],
                "properties": {
                    "kind": {
                        "type": "string",
                        "enum": ["person", "organization", "project", "task", "document", "interaction"]
                    },
                    "id": { "type": "string" }
                }
            }
        },
        {
            "name": "brain_today",
            "description": "Actionable daily snapshot: overdue/today/soon/waiting tasks, recent high-signal interactions, latest daily brief, and brain health summary.",
            "inputSchema": {
                "type": "object",
                "properties": {}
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

fn handle_tool_call(conn: &mut Connection, db_path: &Path, id: Value, params: &Value) -> Value {
    let Some(name) = params.get("name").and_then(Value::as_str) else {
        return jsonrpc_error(id, -32602, "missing tool name");
    };
    let empty_args = Map::new();
    let args = params
        .get("arguments")
        .and_then(Value::as_object)
        .unwrap_or(&empty_args);

    let outcome = match name {
        "brain_retrieve" => tool_retrieve(conn, args),
        "brain_get_records" => tool_get_records(conn, args),
        "brain_search" => tool_search(conn, args),
        "brain_show" => tool_show(conn, args),
        "brain_today" => daily_brief_value(conn, Some(db_path)),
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

fn lexical_score(bm25: f64) -> f64 {
    let magnitude = (-bm25).max(0.0);
    magnitude / (magnitude + 4.0)
}

fn recency_score(age_days: Option<f64>) -> f64 {
    match age_days {
        Some(age) if age.is_finite() => 0.5_f64.powf(age.max(0.0) / RECENCY_HALF_LIFE_DAYS),
        _ => 0.25,
    }
}

fn combined_score(lexical: f64, age_days: Option<f64>) -> f64 {
    lexical * 0.7 + recency_score(age_days) * 0.3
}

fn inclusive_upper_bound(value: &str) -> String {
    if value.len() == 10
        && value.as_bytes().get(4) == Some(&b'-')
        && value.as_bytes().get(7) == Some(&b'-')
    {
        format!("{value}T23:59:59.999Z")
    } else {
        value.to_string()
    }
}

fn truncate_to_boundary(value: &str, max: usize) -> &str {
    value
        .char_indices()
        .nth(max)
        .map_or(value, |(index, _)| &value[..index])
}

fn preview_of(text: &str, max: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max {
        trimmed.to_string()
    } else {
        format!("{}...", truncate_to_boundary(trimmed, max).trim_end())
    }
}

fn tool_retrieve(conn: &Connection, args: &Map<String, Value>) -> Result<Value, CliError> {
    let query = opt_str(args, "query");
    let record_types = str_array(args, "recordTypes")?;
    let kinds = str_array(args, "kinds")?;
    let after = opt_str(args, "after");
    let before = opt_str(args, "before");
    let sort = opt_str(args, "sort").unwrap_or("relevance");
    let limit = opt_usize(args, "limit", 20).clamp(1, 100);

    // TODO(coordinator): pass warm embedder after embed-engine merge
    retrieve_lexical_or_browse(
        conn,
        query,
        &record_types,
        &kinds,
        after,
        before,
        sort,
        limit,
    )
}

#[allow(clippy::too_many_arguments)]
fn retrieve_lexical_or_browse(
    conn: &Connection,
    query: Option<&str>,
    record_types: &[String],
    kinds: &[String],
    after: Option<&str>,
    before: Option<&str>,
    sort: &str,
    limit: usize,
) -> Result<Value, CliError> {
    let query_str = query.unwrap_or("").trim();
    let match_query = to_match_query(query_str, true);
    let has_filter =
        !record_types.is_empty() || !kinds.is_empty() || after.is_some() || before.is_some();
    if match_query.is_none() && !has_filter {
        return Err(CliError::Runtime(
            "provide a query or at least one filter (recordTypes, kinds, after, before)".into(),
        ));
    }
    let sort = match sort {
        "relevance" | "" => "relevance",
        "recency" => "recency",
        other => return Err(CliError::Runtime(format!("unsupported sort '{other}'"))),
    };

    let mut clauses = Vec::new();
    let mut filter_params: Vec<SqlValue> = Vec::new();
    if !record_types.is_empty() {
        for rt in record_types {
            if record_table(rt).is_none() {
                return Err(CliError::Runtime(format!("unsupported recordType '{rt}'")));
            }
        }
        let placeholders = std::iter::repeat_n("?", record_types.len())
            .collect::<Vec<_>>()
            .join(", ");
        clauses.push(format!("cc.record_type IN ({placeholders})"));
        filter_params.extend(record_types.iter().cloned().map(SqlValue::from));
    }
    if !kinds.is_empty() {
        let placeholders = std::iter::repeat_n("?", kinds.len())
            .collect::<Vec<_>>()
            .join(", ");
        clauses.push(format!(
            "(i.kind IN ({placeholders}) OR transcript_interaction.kind IN ({placeholders}))"
        ));
        filter_params.extend(kinds.iter().cloned().map(SqlValue::from));
        filter_params.extend(kinds.iter().cloned().map(SqlValue::from));
    }
    if let Some(after) = after {
        clauses.push(format!("{CHUNK_RECORD_DATE} >= ?"));
        filter_params.push(SqlValue::from(after.to_string()));
    }
    if let Some(before) = before {
        clauses.push(format!("{CHUNK_RECORD_DATE} <= ?"));
        filter_params.push(SqlValue::from(inclusive_upper_bound(before)));
    }
    let filter_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!(" AND {}", clauses.join(" AND "))
    };

    let (mode, hits): (&str, Vec<Value>) = if let Some(mq) = match_query {
        let order_by = if sort == "recency" {
            format!("{CHUNK_RECORD_DATE} DESC")
        } else {
            "bm25(content_chunks_fts)".to_string()
        };
        let query_limit = if sort == "recency" {
            limit
        } else {
            limit.saturating_mul(4).min(1000).max(limit)
        };
        let sql = format!(
            "SELECT cc.id,
                    snippet(content_chunks_fts, 0, '[', ']', '…', 12),
                    cc.record_type,
                    cc.record_id,
                    cc.chunk_index,
                    {CHUNK_RECORD_TITLE} AS title,
                    {CHUNK_RECORD_DATE} AS record_date,
                    bm25(content_chunks_fts),
                    julianday('now') - julianday({CHUNK_RECORD_DATE})
             FROM content_chunks_fts
             JOIN content_chunks cc ON cc.rowid = content_chunks_fts.rowid
             {CHUNK_RECORD_JOINS}
             WHERE content_chunks_fts MATCH ?
               AND {CHUNK_VISIBILITY_FILTER}
               {filter_sql}
             ORDER BY {order_by}
             LIMIT ?"
        );
        let mut stmt = conn.prepare(&sql)?;
        let mut qparams = vec![SqlValue::from(mq)];
        qparams.extend(filter_params);
        qparams.push(SqlValue::from(query_limit as i64));
        let mut rows: Vec<(f64, Value)> = stmt
            .query_map(params_from_iter(qparams), |row| {
                let record_type: String = row.get(2)?;
                let record_id: String = row.get(3)?;
                let bm25: f64 = row.get(7)?;
                let age_days: Option<f64> = row.get(8)?;
                let score = combined_score(lexical_score(bm25), age_days);
                let val = json!({
                    "chunkId": row.get::<_, String>(0)?,
                    "chunkIndex": row.get::<_, i64>(4)?,
                    "recordType": record_type,
                    "recordId": record_id,
                    "recordRef": format!("{record_type}:{record_id}"),
                    "title": row.get::<_, Option<String>>(5)?,
                    "date": row.get::<_, Option<String>>(6)?,
                    "snippet": row.get::<_, Option<String>>(1)?.unwrap_or_default(),
                    "score": score,
                });
                Ok((score, val))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if sort == "relevance" {
            rows.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
        }
        rows.truncate(limit);
        ("lexical", rows.into_iter().map(|(_, v)| v).collect())
    } else {
        let sql = format!(
            "WITH first_chunks AS (
               SELECT *,
                      ROW_NUMBER() OVER (
                        PARTITION BY record_type, record_id
                        ORDER BY chunk_index ASC
                      ) AS rn
               FROM content_chunks
             )
             SELECT cc.id,
                    cc.text,
                    cc.record_type,
                    cc.record_id,
                    cc.chunk_index,
                    {CHUNK_RECORD_TITLE} AS title,
                    {CHUNK_RECORD_DATE} AS record_date,
                    julianday('now') - julianday({CHUNK_RECORD_DATE})
             FROM first_chunks cc
             {CHUNK_RECORD_JOINS}
             WHERE cc.rn = 1
               AND {CHUNK_VISIBILITY_FILTER}
               {filter_sql}
             ORDER BY {CHUNK_RECORD_DATE} DESC
             LIMIT ?"
        );
        let mut stmt = conn.prepare(&sql)?;
        let mut qparams = filter_params;
        qparams.push(SqlValue::from(limit as i64));
        let rows: Vec<Value> = stmt
            .query_map(params_from_iter(qparams), |row| {
                let text: String = row.get(1)?;
                let record_type: String = row.get(2)?;
                let record_id: String = row.get(3)?;
                let age_days: Option<f64> = row.get(7)?;
                Ok(json!({
                    "chunkId": row.get::<_, String>(0)?,
                    "chunkIndex": row.get::<_, i64>(4)?,
                    "recordType": record_type,
                    "recordId": record_id,
                    "recordRef": format!("{record_type}:{record_id}"),
                    "title": row.get::<_, Option<String>>(5)?,
                    "date": row.get::<_, Option<String>>(6)?,
                    "snippet": preview_of(&text, 240),
                    "score": recency_score(age_days),
                }))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        ("browse", rows)
    };

    Ok(json!({
        "query": query_str,
        "mode": mode,
        "semanticAvailable": false,
        "hits": hits,
        "count": hits.len(),
    }))
}

fn tool_get_records(conn: &Connection, args: &Map<String, Value>) -> Result<Value, CliError> {
    let record_refs = str_array(args, "records")?;
    if record_refs.is_empty() {
        return Err(CliError::Runtime("provide at least one record ref".into()));
    }
    let chunk_ids = str_array(args, "chunkIds")?;
    let max_chars = opt_usize(args, "maxCharsPerRecord", DEFAULT_RECORD_DETAIL_CHARS)
        .clamp(1, MAX_RECORD_DETAIL_CHARS);

    let mut records = Vec::with_capacity(record_refs.len());
    for raw in &record_refs {
        let Some((rt, rid)) = raw.split_once(':') else {
            return Err(CliError::Runtime(format!(
                "record ref '{raw}' must use kind:id syntax"
            )));
        };
        if record_table(rt).is_none() {
            return Err(CliError::Runtime(format!("unsupported record type '{rt}'")));
        }
        if rid.trim().is_empty() {
            return Err(CliError::Runtime(format!(
                "record ref '{raw}' is missing an id"
            )));
        }
        let header_sql = format!(
            "WITH selected_chunk AS (
               SELECT * FROM content_chunks
               WHERE record_type = ?1 AND record_id = ?2
               ORDER BY chunk_index ASC LIMIT 1
             )
             SELECT {CHUNK_RECORD_TITLE}, {CHUNK_RECORD_DATE}
             FROM selected_chunk cc
             {CHUNK_RECORD_JOINS}
             WHERE {CHUNK_VISIBILITY_FILTER}
             LIMIT 1"
        );
        let header: Option<(Option<String>, Option<String>)> = conn
            .query_row(&header_sql, params![rt, rid], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .optional()?;
        let Some((title, date)) = header else {
            records.push(json!({
                "recordType": rt,
                "recordId": rid,
                "recordRef": format!("{rt}:{rid}"),
                "found": false,
                "title": Value::Null,
                "date": Value::Null,
                "metadata": {},
                "chunks": [],
                "truncated": false,
            }));
            continue;
        };

        let total: usize = conn.query_row(
            "SELECT COUNT(*) FROM content_chunks WHERE record_type = ?1 AND record_id = ?2",
            params![rt, rid],
            |row| row.get::<_, i64>(0),
        )? as usize;

        let rows: Vec<(String, i64, String)> = if chunk_ids.is_empty() {
            let mut stmt = conn.prepare(
                "SELECT id, chunk_index, text
                 FROM content_chunks
                 WHERE record_type = ?1 AND record_id = ?2
                 ORDER BY chunk_index ASC",
            )?;
            let out = stmt
                .query_map(params![rt, rid], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            out
        } else {
            let placeholders = std::iter::repeat_n("?", chunk_ids.len())
                .collect::<Vec<_>>()
                .join(", ");
            let idx_sql = format!(
                "SELECT chunk_index FROM content_chunks
                 WHERE record_type = ? AND record_id = ? AND id IN ({placeholders})"
            );
            let mut p = vec![
                SqlValue::from(rt.to_string()),
                SqlValue::from(rid.to_string()),
            ];
            p.extend(chunk_ids.iter().cloned().map(SqlValue::from));
            let mut stmt = conn.prepare(&idx_sql)?;
            let mut indexes = Vec::new();
            for row in stmt.query_map(params_from_iter(p), |row| row.get::<_, i64>(0))? {
                let idx = row?;
                if idx > 0 {
                    indexes.push(idx - 1);
                }
                indexes.push(idx);
                indexes.push(idx + 1);
            }
            indexes.sort_unstable();
            indexes.dedup();
            if indexes.is_empty() {
                Vec::new()
            } else {
                let ip = std::iter::repeat_n("?", indexes.len())
                    .collect::<Vec<_>>()
                    .join(", ");
                let csql = format!(
                    "SELECT id, chunk_index, text FROM content_chunks
                     WHERE record_type = ? AND record_id = ? AND chunk_index IN ({ip})
                     ORDER BY chunk_index ASC"
                );
                let mut cp = vec![
                    SqlValue::from(rt.to_string()),
                    SqlValue::from(rid.to_string()),
                ];
                cp.extend(indexes.into_iter().map(SqlValue::from));
                let mut cstmt = conn.prepare(&csql)?;
                let out = cstmt
                    .query_map(params_from_iter(cp), |row| {
                        Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                out
            }
        };

        let mut remaining = max_chars;
        let mut chunks = Vec::new();
        let mut truncated_budget = false;
        for (cid, cidx, text) in rows {
            if remaining == 0 {
                truncated_budget = true;
                break;
            }
            let len = text.chars().count();
            let cut = len > remaining;
            let fitted = if cut {
                truncate_to_boundary(&text, remaining).to_string()
            } else {
                text
            };
            let used = fitted.chars().count();
            chunks.push(json!({
                "chunkId": cid,
                "chunkIndex": cidx,
                "text": fitted,
            }));
            if cut {
                truncated_budget = true;
                break;
            }
            remaining = remaining.saturating_sub(used);
        }
        let truncated = truncated_budget || total > chunks.len();
        records.push(json!({
            "recordType": rt,
            "recordId": rid,
            "recordRef": format!("{rt}:{rid}"),
            "found": true,
            "title": title,
            "date": date,
            "metadata": {},
            "chunks": chunks,
            "truncated": truncated,
        }));
    }

    Ok(json!({
        "records": records,
        "count": records.len(),
    }))
}

fn tool_search(conn: &Connection, args: &Map<String, Value>) -> Result<Value, CliError> {
    let query = req_str(args, "query")?;
    let limit = opt_usize(args, "limit", 20).clamp(1, 100);
    let mq = to_match_query(query, false);
    let like = to_like_pattern(query);
    let like_lower = to_like_pattern_lower(query);
    let mut hits: Vec<(f64, Value)> = Vec::new();

    if let Some(like) = like.as_deref() {
        for (sql, kind) in [
            (
                "SELECT id, full_name, headline, julianday('now') - julianday(COALESCE(last_interaction_at, updated_at))
                 FROM people
                 WHERE archived_at IS NULL
                   AND (full_name LIKE ?1 ESCAPE '\\' OR COALESCE(preferred_name,'') LIKE ?1 ESCAPE '\\'
                        OR COALESCE(primary_email,'') LIKE ?1 ESCAPE '\\' OR COALESCE(headline,'') LIKE ?1 ESCAPE '\\')
                 LIMIT ?2",
                "person",
            ),
            (
                "SELECT id, name, headline, julianday('now') - julianday(updated_at)
                 FROM organizations
                 WHERE archived_at IS NULL
                   AND (name LIKE ?1 ESCAPE '\\' OR COALESCE(domain,'') LIKE ?1 ESCAPE '\\' OR COALESCE(headline,'') LIKE ?1 ESCAPE '\\')
                 LIMIT ?2",
                "organization",
            ),
            (
                "SELECT id, name, status, julianday('now') - julianday(updated_at)
                 FROM projects
                 WHERE archived_at IS NULL
                   AND (name LIKE ?1 ESCAPE '\\' OR COALESCE(summary,'') LIKE ?1 ESCAPE '\\')
                 LIMIT ?2",
                "project",
            ),
            (
                "SELECT id, title, status, julianday('now') - julianday(updated_at)
                 FROM tasks
                 WHERE archived_at IS NULL
                   AND (title LIKE ?1 ESCAPE '\\' OR COALESCE(description,'') LIKE ?1 ESCAPE '\\')
                 LIMIT ?2",
                "task",
            ),
        ] {
            let mut stmt = conn.prepare(sql)?;
            for row in stmt.query_map(params![like, limit as i64], |row| {
                let age: Option<f64> = row.get(3)?;
                let score = combined_score(0.6, age);
                Ok((
                    score,
                    json!({
                        "kind": kind,
                        "id": row.get::<_, String>(0)?,
                        "title": row.get::<_, String>(1)?,
                        "subtitle": row.get::<_, Option<String>>(2)?,
                        "score": score,
                    }),
                ))
            })? {
                hits.push(row?);
            }
        }
    }

    if let Some(mq) = mq.as_deref() {
        for (table, fts, kind, date_col) in [
            ("documents", "documents_fts", "document", "t.updated_at"),
            (
                "interactions",
                "interactions_fts",
                "interaction",
                "t.occurred_at",
            ),
        ] {
            let sql = format!(
                "SELECT t.id, t.title,
                        COALESCE(
                          NULLIF(snippet({fts}, 1, '[', ']', '…', 10), ''),
                          NULLIF(snippet({fts}, 2, '[', ']', '…', 10), ''),
                          NULLIF(snippet({fts}, 0, '[', ']', '…', 10), '')
                        ),
                        bm25({fts}, 10.0, 1.0, 2.0),
                        julianday('now') - julianday({date_col})
                 FROM {fts}
                 JOIN {table} t ON t.rowid = {fts}.rowid
                 WHERE {fts} MATCH ?1 AND t.archived_at IS NULL
                 ORDER BY bm25({fts}, 10.0, 1.0, 2.0)
                 LIMIT ?2"
            );
            let mut stmt = conn.prepare(&sql)?;
            for row in stmt.query_map(params![mq, limit as i64], |row| {
                let bm25: f64 = row.get(3)?;
                let age: Option<f64> = row.get(4)?;
                let score = combined_score(lexical_score(bm25), age);
                Ok((
                    score,
                    json!({
                        "kind": kind,
                        "id": row.get::<_, String>(0)?,
                        "title": row.get::<_, Option<String>>(1)?.unwrap_or_else(|| "(untitled)".into()),
                        "snippet": row.get::<_, Option<String>>(2)?.unwrap_or_default(),
                        "score": score,
                    }),
                ))
            })? {
                hits.push(row?);
            }
        }

        let mut asset_stmt = conn.prepare(
            "SELECT s.asset_id, s.title, s.subtitle,
                    COALESCE(NULLIF(snippet(assets_fts, 0, '[', ']', '…', 10), ''), s.subtitle),
                    bm25(assets_fts, 10.0, 2.0, 2.0, 1.0),
                    julianday('now') - julianday(s.updated_at)
             FROM assets_fts
             JOIN asset_search s ON s.rowid = assets_fts.rowid
             JOIN assets a ON a.id = s.asset_id
             WHERE assets_fts MATCH ?1 AND a.archived_at IS NULL
             ORDER BY bm25(assets_fts, 10.0, 2.0, 2.0, 1.0)
             LIMIT ?2",
        )?;
        for row in asset_stmt.query_map(params![mq, limit as i64], |row| {
            let bm25: f64 = row.get(4)?;
            let age: Option<f64> = row.get(5)?;
            let score = combined_score(lexical_score(bm25), age);
            Ok((
                score,
                json!({
                    "kind": "asset",
                    "id": row.get::<_, String>(0)?,
                    "title": row.get::<_, String>(1)?,
                    "subtitle": row.get::<_, Option<String>>(2)?,
                    "snippet": row.get::<_, Option<String>>(3)?,
                    "score": score,
                }),
            ))
        })? {
            hits.push(row?);
        }
    }

    if let Some(tag_like) = like_lower.as_deref() {
        let mut tag_stmt = conn.prepare(
            "SELECT tg.record_type, tg.record_id, t.name
             FROM taggings tg
             JOIN tags t ON t.id = tg.tag_id
             WHERE lower(t.name) LIKE ?1 ESCAPE '\\' OR lower(COALESCE(t.slug, '')) LIKE ?1 ESCAPE '\\'
             LIMIT ?2",
        )?;
        for row in tag_stmt.query_map(params![tag_like, limit as i64], |row| {
            let score = combined_score(0.58, None);
            Ok((
                score,
                json!({
                    "kind": row.get::<_, String>(0)?,
                    "id": row.get::<_, String>(1)?,
                    "title": format!("#{}", row.get::<_, String>(2)?),
                    "score": score,
                }),
            ))
        })? {
            hits.push(row?);
        }
    }

    // Dedupe by (kind, id) keeping highest score.
    let mut best: std::collections::HashMap<(String, String), (f64, Value)> =
        std::collections::HashMap::new();
    for (score, val) in hits {
        let key = (
            val["kind"].as_str().unwrap_or("").to_string(),
            val["id"].as_str().unwrap_or("").to_string(),
        );
        match best.get(&key) {
            Some((existing, _)) if *existing >= score => {}
            _ => {
                best.insert(key, (score, val));
            }
        }
    }
    let mut ranked: Vec<(f64, Value)> = best.into_values().collect();
    ranked.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    ranked.truncate(limit);
    let results: Vec<Value> = ranked.into_iter().map(|(_, v)| v).collect();
    Ok(json!({
        "query": query,
        "count": results.len(),
        "results": results,
    }))
}

fn tool_show(conn: &Connection, args: &Map<String, Value>) -> Result<Value, CliError> {
    let kind = req_str(args, "kind")?;
    let id = req_str(args, "id")?;
    let record: Option<Value> = match kind {
        "person" => conn
            .query_row(
                "SELECT p.id, p.full_name, p.preferred_name, p.headline, p.primary_email,
                        p.primary_phone, p.location, p.summary, p.notes,
                        rs.relationship_strength, rs.last_interaction_at
                 FROM people p
                 LEFT JOIN relationship_strengths rs ON rs.person_id = p.id
                 WHERE p.id = ?1 AND p.archived_at IS NULL",
                params![id],
                |row| {
                    Ok(json!({
                        "kind": "person",
                        "id": row.get::<_, String>(0)?,
                        "fullName": row.get::<_, String>(1)?,
                        "preferredName": row.get::<_, Option<String>>(2)?,
                        "headline": row.get::<_, Option<String>>(3)?,
                        "primaryEmail": row.get::<_, Option<String>>(4)?,
                        "primaryPhone": row.get::<_, Option<String>>(5)?,
                        "location": row.get::<_, Option<String>>(6)?,
                        "summary": row.get::<_, Option<String>>(7)?,
                        "notes": row.get::<_, Option<String>>(8)?,
                        "relationshipStrength": row.get::<_, Option<i64>>(9)?,
                        "lastInteractionAt": row.get::<_, Option<String>>(10)?,
                    }))
                },
            )
            .optional()?,
        "organization" => conn
            .query_row(
                "SELECT id, name, kind, domain, headline, website, industry, location, summary, notes
                 FROM organizations
                 WHERE id = ?1 AND archived_at IS NULL",
                params![id],
                |row| {
                    Ok(json!({
                        "kind": "organization",
                        "id": row.get::<_, String>(0)?,
                        "name": row.get::<_, String>(1)?,
                        "orgKind": row.get::<_, Option<String>>(2)?,
                        "domain": row.get::<_, Option<String>>(3)?,
                        "headline": row.get::<_, Option<String>>(4)?,
                        "website": row.get::<_, Option<String>>(5)?,
                        "industry": row.get::<_, Option<String>>(6)?,
                        "location": row.get::<_, Option<String>>(7)?,
                        "summary": row.get::<_, Option<String>>(8)?,
                        "notes": row.get::<_, Option<String>>(9)?,
                    }))
                },
            )
            .optional()?,
        "project" => conn
            .query_row(
                "SELECT id, name, status, kind, summary, notes, started_on, target_date
                 FROM projects
                 WHERE id = ?1 AND archived_at IS NULL",
                params![id],
                |row| {
                    Ok(json!({
                        "kind": "project",
                        "id": row.get::<_, String>(0)?,
                        "name": row.get::<_, String>(1)?,
                        "status": row.get::<_, String>(2)?,
                        "projectKind": row.get::<_, Option<String>>(3)?,
                        "summary": row.get::<_, Option<String>>(4)?,
                        "notes": row.get::<_, Option<String>>(5)?,
                        "startedOn": row.get::<_, Option<String>>(6)?,
                        "targetDate": row.get::<_, Option<String>>(7)?,
                    }))
                },
            )
            .optional()?,
        "task" => conn
            .query_row(
                "SELECT t.id, t.title, t.description, t.status, t.priority, t.project_id,
                        p.name, t.due_at, t.scheduled_for, t.completed_at, t.updated_at
                 FROM tasks t
                 LEFT JOIN projects p ON p.id = t.project_id
                 WHERE t.id = ?1 AND t.archived_at IS NULL",
                params![id],
                |row| {
                    Ok(json!({
                        "kind": "task",
                        "id": row.get::<_, String>(0)?,
                        "title": row.get::<_, String>(1)?,
                        "description": row.get::<_, Option<String>>(2)?,
                        "status": row.get::<_, String>(3)?,
                        "priority": row.get::<_, Option<i64>>(4)?,
                        "projectId": row.get::<_, Option<String>>(5)?,
                        "projectName": row.get::<_, Option<String>>(6)?,
                        "dueAt": row.get::<_, Option<String>>(7)?,
                        "scheduledFor": row.get::<_, Option<String>>(8)?,
                        "completedAt": row.get::<_, Option<String>>(9)?,
                        "updatedAt": row.get::<_, String>(10)?,
                    }))
                },
            )
            .optional()?,
        "document" => conn
            .query_row(
                "SELECT id, title, kind, original_path, original_url, occurred_at, authored_at,
                        substr(body_text, 1, 8000), updated_at
                 FROM documents
                 WHERE id = ?1 AND archived_at IS NULL",
                params![id],
                |row| {
                    Ok(json!({
                        "kind": "document",
                        "id": row.get::<_, String>(0)?,
                        "title": row.get::<_, Option<String>>(1)?,
                        "documentKind": row.get::<_, Option<String>>(2)?,
                        "originalPath": row.get::<_, Option<String>>(3)?,
                        "originalUrl": row.get::<_, Option<String>>(4)?,
                        "occurredAt": row.get::<_, Option<String>>(5)?,
                        "authoredAt": row.get::<_, Option<String>>(6)?,
                        "bodyText": row.get::<_, Option<String>>(7)?,
                        "updatedAt": row.get::<_, String>(8)?,
                    }))
                },
            )
            .optional()?,
        "interaction" => {
            let base = conn
                .query_row(
                    "SELECT id, kind, title, summary, occurred_at, ended_at, location,
                            original_url, substr(body_text, 1, 8000), updated_at
                     FROM interactions
                     WHERE id = ?1 AND archived_at IS NULL",
                    params![id],
                    |row| {
                        Ok(json!({
                            "kind": "interaction",
                            "id": row.get::<_, String>(0)?,
                            "interactionKind": row.get::<_, String>(1)?,
                            "title": row.get::<_, Option<String>>(2)?,
                            "summary": row.get::<_, Option<String>>(3)?,
                            "occurredAt": row.get::<_, Option<String>>(4)?,
                            "endedAt": row.get::<_, Option<String>>(5)?,
                            "location": row.get::<_, Option<String>>(6)?,
                            "originalUrl": row.get::<_, Option<String>>(7)?,
                            "bodyText": row.get::<_, Option<String>>(8)?,
                            "updatedAt": row.get::<_, String>(9)?,
                        }))
                    },
                )
                .optional()?;
            if let Some(mut val) = base {
                let mut stmt = conn.prepare(
                    "SELECT ip.person_id,
                            COALESCE(p.full_name, ip.display_name, ip.handle, 'Unknown'),
                            ip.role, ip.handle
                     FROM interaction_participants ip
                     LEFT JOIN people p ON p.id = ip.person_id
                     WHERE ip.interaction_id = ?1
                     ORDER BY ip.created_at ASC",
                )?;
                let participants: Vec<Value> = stmt
                    .query_map(params![id], |row| {
                        Ok(json!({
                            "personId": row.get::<_, Option<String>>(0)?,
                            "name": row.get::<_, String>(1)?,
                            "role": row.get::<_, Option<String>>(2)?,
                            "handle": row.get::<_, Option<String>>(3)?,
                        }))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                if let Some(obj) = val.as_object_mut() {
                    obj.insert("participants".to_string(), Value::Array(participants));
                }
                Some(val)
            } else {
                None
            }
        }
        other => return Err(CliError::Runtime(format!("unknown record kind '{other}'"))),
    };

    record.ok_or_else(|| CliError::NotFound(format!("{kind} {id} not found")))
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
