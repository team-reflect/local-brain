//! Thin MCP tool adapters delegating to the shared CLI `*_value` APIs.

use std::collections::HashMap;
use std::path::Path;

use rusqlite::{params, params_from_iter, types::Value as SqlValue, Connection, OptionalExtension};
use serde_json::{json, Map, Value};

use super::{jsonrpc_error, jsonrpc_ok, schema, WarmEmbedder};
use crate::commands::add::{
    add_relationship_value, add_task_value, complete_task_value, get_daily_brief_value,
    normalize_task_status, remember_value, update_task_value, AddRelationshipArgs, AddTaskArgs,
    CompleteTaskArgs, RememberArgs, UpdateTaskArgs, VALID_MEMORY_KINDS,
};
use crate::commands::maintenance::health_value;
use crate::commands::read::{
    get_records_value, intro_paths_value, retrieve_value, search_value, show_value, GetRecordsArgs,
    IntroArgs, RetrieveArgs, DEFAULT_RECORD_DETAIL_CHARS, INTRO_DEFAULT_LIMIT,
    INTRO_DEFAULT_MAX_HOPS, MAX_RECORD_DETAIL_CHARS,
};
use crate::commands::report::{calendar_value, daily_brief_value, CalendarArgs, CalendarSource};
use crate::commands::{parse_evidence_refs, parse_links};
use crate::error::CliError;

/// Tools that change the brain.
const WRITE_TOOLS: &[&str] = &[
    "brain_tasks_add",
    "brain_tasks_update",
    "brain_tasks_complete",
    "brain_remember",
    "brain_add_relationship",
];

pub(super) fn handle_tool_call(
    conn: &mut Connection,
    db_path: &Path,
    embedder: &mut WarmEmbedder,
    id: Value,
    params: &Value,
) -> Value {
    let Some(name) = params.get("name").and_then(Value::as_str) else {
        return jsonrpc_error(id, -32602, "missing tool name");
    };
    let outcome = match tool_arguments(name, params) {
        Err(err) => Err(err),
        Ok(args) => match name {
            "brain_retrieve" => tool_retrieve(conn, embedder, &args),
            "brain_get_records" => tool_get_records(conn, &args),
            "brain_search" => tool_search(conn, &args),
            "brain_show" => tool_show(conn, &args),
            "brain_today" => daily_brief_value(conn, Some(db_path)),
            "brain_calendar" => tool_calendar(conn, &args),
            "brain_brief_get" => tool_brief_get(conn, &args),
            "brain_health" => health_value(conn, Some(db_path)),
            "brain_tasks_list" => tool_tasks_list(conn, &args),
            "brain_tasks_add" => tool_tasks_add(conn, &args),
            "brain_tasks_update" => tool_tasks_update(conn, &args),
            "brain_tasks_complete" => tool_tasks_complete(conn, &args),
            "brain_remember" => tool_remember(conn, &args),
            "brain_intro_paths" => tool_intro_paths(conn, &args),
            "brain_add_relationship" => tool_add_relationship(conn, &args),
            other => return jsonrpc_error(id, -32602, format!("unknown tool: {other}")),
        },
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

/// The call's `arguments` object (absent or null means empty). Write tools reject
/// unknown names, because a misspelled field would otherwise be silently lost.
fn tool_arguments(tool: &str, params: &Value) -> Result<Map<String, Value>, CliError> {
    let args = match params.get("arguments") {
        None | Some(Value::Null) => Map::new(),
        Some(Value::Object(args)) => args.clone(),
        Some(_) => {
            return Err(CliError::Runtime(
                "'arguments' must be a JSON object".into(),
            ))
        }
    };
    if WRITE_TOOLS.contains(&tool) {
        let known = schema::argument_names(tool);
        let unknown = args
            .iter()
            .find(|(name, value)| !value.is_null() && !known.contains(name));
        if let Some((name, _)) = unknown {
            return Err(CliError::Runtime(format!(
                "unknown argument '{name}' for {tool} (expected one of: {})",
                known.join(", ")
            )));
        }
    }
    Ok(args)
}

/// Read an optional argument. Absent and null mean "not given"; a value `parse`
/// rejects is an error, since dropping it would hide the caller's mistake.
fn opt_arg<'a, T>(
    args: &'a Map<String, Value>,
    key: &str,
    expected: &str,
    parse: impl Fn(&'a Value) -> Option<T>,
) -> Result<Option<T>, CliError> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => parse(value)
            .map(Some)
            .ok_or_else(|| CliError::Runtime(format!("'{key}' must be {expected}"))),
    }
}

/// A string exactly as given, so an empty one can clear a field.
fn opt_raw_str<'a>(args: &'a Map<String, Value>, key: &str) -> Result<Option<&'a str>, CliError> {
    opt_arg(args, key, "a string", Value::as_str)
}

fn opt_str<'a>(args: &'a Map<String, Value>, key: &str) -> Result<Option<&'a str>, CliError> {
    Ok(opt_raw_str(args, key)?
        .map(str::trim)
        .filter(|s| !s.is_empty()))
}

fn req_str<'a>(args: &'a Map<String, Value>, key: &str) -> Result<&'a str, CliError> {
    opt_str(args, key)?
        .ok_or_else(|| CliError::Runtime(format!("missing required argument '{key}'")))
}

fn opt_bool(args: &Map<String, Value>, key: &str) -> Result<Option<bool>, CliError> {
    opt_arg(args, key, "a boolean", Value::as_bool)
}

fn opt_f64(args: &Map<String, Value>, key: &str) -> Result<Option<f64>, CliError> {
    opt_arg(args, key, "a number", Value::as_f64)
}

/// An integer. Some clients send whole numbers as `2.0`.
fn opt_i64(args: &Map<String, Value>, key: &str) -> Result<Option<i64>, CliError> {
    // Every integer up to this size is exact as a float.
    const MAX_EXACT: f64 = 9_007_199_254_740_992.0;
    opt_arg(args, key, "an integer", |value| {
        value.as_i64().or_else(|| {
            value
                .as_f64()
                .filter(|number| number.fract() == 0.0 && number.abs() <= MAX_EXACT)
                .map(|number| number as i64)
        })
    })
}

/// A count. Callers clamp it to the tool's range.
fn opt_usize(args: &Map<String, Value>, key: &str) -> Result<Option<usize>, CliError> {
    opt_i64(args, key)?
        .map(|number| {
            usize::try_from(number)
                .map_err(|_| CliError::Runtime(format!("'{key}' must not be negative")))
        })
        .transpose()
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

fn tool_retrieve(
    conn: &Connection,
    embedder: &mut WarmEmbedder,
    args: &Map<String, Value>,
) -> Result<Value, CliError> {
    let query = opt_str(args, "query")?;
    let record_types = str_array(args, "recordTypes")?;
    let kinds = str_array(args, "kinds")?;
    let person = opt_str(args, "person")?;
    let project = opt_str(args, "project")?;
    let after = opt_str(args, "after")?;
    let before = opt_str(args, "before")?;
    let sort = opt_str(args, "sort")?.unwrap_or("relevance");
    let limit = opt_usize(args, "limit")?.unwrap_or(20).clamp(1, 100);
    let max_per_record = opt_usize(args, "maxPerRecord")?.map(|n| n.clamp(1, 50));
    let lexical_only = opt_bool(args, "lexicalOnly")?.unwrap_or(false);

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
        // A failed load is not retried: it would go back to the model download,
        // stalling every later search.
        false,
    )
}

fn tool_calendar(conn: &Connection, args: &Map<String, Value>) -> Result<Value, CliError> {
    let after = opt_str(args, "after")?;
    let before = opt_str(args, "before")?;
    let limit = opt_usize(args, "limit")?.unwrap_or(30).clamp(1, 200);
    let query = opt_str(args, "query")?;
    let source = match opt_str(args, "source")? {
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
    let max_chars = opt_usize(args, "maxCharsPerRecord")?
        .unwrap_or(DEFAULT_RECORD_DETAIL_CHARS)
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
    let limit = opt_usize(args, "limit")?.unwrap_or(20).clamp(1, 100);
    search_value(conn, query, limit)
}

fn tool_show(conn: &Connection, args: &Map<String, Value>) -> Result<Value, CliError> {
    let kind = req_str(args, "kind")?;
    let id = req_str(args, "id")?;
    show_value(conn, kind, id)
}

fn tool_brief_get(conn: &Connection, args: &Map<String, Value>) -> Result<Value, CliError> {
    let date = opt_str(args, "date")?;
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

fn fetch_task_people_batch(
    conn: &Connection,
    task_ids: &[&str],
) -> Result<HashMap<String, Vec<Value>>, CliError> {
    let mut map: HashMap<String, Vec<Value>> = HashMap::new();
    if task_ids.is_empty() {
        return Ok(map);
    }
    let ids_json = serde_json::to_string(task_ids)?;
    let mut stmt = conn.prepare(
        "SELECT tp.task_id, tp.person_id, p.full_name, tp.role
         FROM task_people tp
         JOIN people p ON p.id = tp.person_id
         WHERE tp.task_id IN (SELECT value FROM json_each(?1))
           AND p.archived_at IS NULL
         ORDER BY tp.task_id ASC, p.full_name ASC",
    )?;
    let rows = stmt.query_map(params![ids_json], |row| {
        Ok((
            row.get::<_, String>(0)?,
            json!({
                "id": row.get::<_, String>(1)?,
                "name": row.get::<_, String>(2)?,
                "role": row.get::<_, Option<String>>(3)?,
            }),
        ))
    })?;
    for row in rows {
        let (task_id, person) = row?;
        map.entry(task_id).or_default().push(person);
    }
    Ok(map)
}

fn tool_tasks_list(conn: &Connection, args: &Map<String, Value>) -> Result<Value, CliError> {
    let status_filter = opt_str(args, "status")?.unwrap_or("active").to_lowercase();
    let project = opt_str(args, "project")?;
    let stale_days = opt_usize(args, "staleDays")?;
    let limit = opt_usize(args, "limit")?.unwrap_or(50).clamp(1, 200);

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
        // "Stale" only applies to active tasks, also with `status: "all"`.
        sql.push_str(
            " AND t.status IN ('open', 'in_progress', 'waiting', 'blocked')
              AND t.due_at IS NULL AND t.updated_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?)",
        );
        qparams.push(SqlValue::from(format!("-{days} days")));
    }
    sql.push_str(" ORDER BY (t.due_at IS NULL) ASC, t.due_at ASC, t.updated_at DESC LIMIT ?");
    qparams.push(SqlValue::from(limit as i64));

    let rows: Vec<Value> = {
        let mut stmt = conn.prepare(&sql)?;
        let iter = stmt.query_map(params_from_iter(qparams), |row| {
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
        })?;
        iter.collect::<rusqlite::Result<Vec<_>>>()?
    };

    let task_ids: Vec<&str> = rows.iter().filter_map(|task| task["id"].as_str()).collect();
    let mut people_by_task = fetch_task_people_batch(conn, &task_ids)?;

    let mut tasks = Vec::with_capacity(rows.len());
    for mut task in rows {
        let people = task["id"]
            .as_str()
            .and_then(|id| people_by_task.remove(id))
            .unwrap_or_default();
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

fn tool_tasks_add(conn: &mut Connection, args: &Map<String, Value>) -> Result<Value, CliError> {
    let title = req_str(args, "title")?;
    let description = opt_str(args, "description")?;
    let status = opt_str(args, "status")?.unwrap_or("open");
    let priority = opt_i64(args, "priority")?;
    let due_at = opt_str(args, "dueAt")?;
    let scheduled_for = opt_str(args, "scheduledFor")?;
    let project_id = match opt_str(args, "project")? {
        Some(raw) => Some(resolve_project_id(conn, raw)?),
        None => None,
    };
    let links = parse_links(&str_array(args, "links")?)?;
    let evidence = parse_evidence_refs(&str_array(args, "evidence")?)?;

    let mut created = add_task_value(
        conn,
        &AddTaskArgs {
            title,
            description,
            status,
            priority,
            due_at,
            scheduled_for,
            project_id,
            links,
            evidence,
            assignee_ids: Vec::new(),
        },
    )?;
    if let Some(obj) = created.as_object_mut() {
        obj.remove("assigneeCount");
    }
    Ok(created)
}

fn tool_tasks_update(conn: &mut Connection, args: &Map<String, Value>) -> Result<Value, CliError> {
    let id = req_str(args, "id")?;
    let title = opt_str(args, "title")?;
    let description = opt_raw_str(args, "description")?;
    let status = opt_str(args, "status")?;
    let priority = opt_i64(args, "priority")?;
    let due_at = opt_raw_str(args, "dueAt")?;
    let scheduled_for = opt_raw_str(args, "scheduledFor")?;
    let project_id = match opt_str(args, "project")? {
        Some(raw) => Some(resolve_project_id(conn, raw)?),
        None => None,
    };
    let links = parse_links(&str_array(args, "links")?)?;
    let evidence = parse_evidence_refs(&str_array(args, "evidence")?)?;

    update_task_value(
        conn,
        &UpdateTaskArgs {
            id,
            title,
            description,
            status,
            priority,
            due_at,
            scheduled_for,
            project_id,
            links,
            evidence,
            require_evidence: false,
        },
    )
}

fn tool_tasks_complete(
    conn: &mut Connection,
    args: &Map<String, Value>,
) -> Result<Value, CliError> {
    let id = req_str(args, "id")?;
    let evidence = parse_evidence_refs(&str_array(args, "evidence")?)?;
    complete_task_value(
        conn,
        &CompleteTaskArgs {
            id,
            evidence,
            require_evidence: false,
        },
    )
}

fn tool_remember(conn: &mut Connection, args: &Map<String, Value>) -> Result<Value, CliError> {
    let claim = req_str(args, "claim")?;
    let kind = opt_str(args, "kind")?.unwrap_or("fact");
    if !VALID_MEMORY_KINDS.contains(&kind) {
        return Err(CliError::Runtime(format!(
            "invalid memory kind '{kind}' (expected one of: {})",
            VALID_MEMORY_KINDS.join(", ")
        )));
    }
    let confidence = opt_f64(args, "confidence")?;
    let links = parse_links(&str_array(args, "links")?)?;
    let evidence = parse_evidence_refs(&str_array(args, "evidence")?)?;

    remember_value(
        conn,
        &RememberArgs {
            kind,
            claim,
            confidence,
            links,
            evidence,
        },
    )
}

fn tool_intro_paths(conn: &Connection, args: &Map<String, Value>) -> Result<Value, CliError> {
    let target = req_str(args, "target")?;
    let kind = opt_str(args, "kind")?;
    let max_hops = opt_usize(args, "maxHops")?.unwrap_or(INTRO_DEFAULT_MAX_HOPS);
    let limit = opt_usize(args, "limit")?
        .unwrap_or(INTRO_DEFAULT_LIMIT)
        .clamp(1, 100);
    intro_paths_value(
        conn,
        IntroArgs {
            target,
            kind,
            max_hops,
            limit,
        },
    )
}

fn tool_add_relationship(
    conn: &mut Connection,
    args: &Map<String, Value>,
) -> Result<Value, CliError> {
    let from = req_str(args, "from")?;
    let to = req_str(args, "to")?;
    let kind = req_str(args, "kind")?;
    let direction = opt_str(args, "direction")?;
    let strength = opt_i64(args, "strength")?;
    let confidence = opt_f64(args, "confidence")?;
    let started_on = opt_str(args, "startedOn")?;
    let ended_on = opt_str(args, "endedOn")?;
    let notes = opt_str(args, "notes")?;
    let source_slug = opt_str(args, "source")?;
    let evidence = opt_str(args, "evidence")?;

    add_relationship_value(
        conn,
        AddRelationshipArgs {
            from,
            to,
            kind,
            direction,
            strength,
            confidence,
            started_on,
            ended_on,
            notes,
            source_slug,
            evidence,
        },
    )
}
