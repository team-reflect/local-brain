//! MCP resource handlers (`brain://today`, `brain://projects`, `brain://health`).

use std::path::Path;

use rusqlite::Connection;
use serde_json::{json, Value};

use super::{jsonrpc_error, jsonrpc_ok};
use crate::commands::maintenance::health_value;
use crate::commands::report::daily_brief_value;
use crate::commands::ACTIVE_TASK_STATUSES_SQL;
use crate::error::CliError;

pub(super) fn handle_resource_read(
    conn: &Connection,
    db_path: &Path,
    id: Value,
    params: &Value,
) -> Value {
    let Some(uri) = params.get("uri").and_then(Value::as_str) else {
        return jsonrpc_error(id, -32602, "missing resource uri");
    };
    let result = match uri {
        "brain://today" => daily_brief_value(conn),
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
    let mut stmt = conn.prepare(&format!(
        "SELECT p.id, p.name, p.status, p.kind, p.summary, p.target_date,
                COUNT(CASE
                  WHEN t.archived_at IS NULL
                   AND t.status IN {ACTIVE_TASK_STATUSES_SQL}
                  THEN 1
                END) AS open_tasks
         FROM projects p
         LEFT JOIN tasks t ON t.project_id = p.id
         WHERE p.archived_at IS NULL AND p.completed_on IS NULL
         GROUP BY p.id
         ORDER BY (p.status = 'active') DESC, p.updated_at DESC, p.name ASC",
    ))?;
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
