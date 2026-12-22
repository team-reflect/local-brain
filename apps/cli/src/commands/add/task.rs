//! `brain add task` — create a task and wire its links: people, organizations,
//! documents, and interactions go through typed join tables. A task's project is
//! the direct `tasks.project_id` association because launch tasks belong to at
//! most one project.
//!
//! Shared `*_value` functions also back the `brain mcp` write tools so CLI and
//! MCP share one validation, link-wiring, and chunk-indexing path.

use std::collections::HashSet;

use rusqlite::{params, types::Value as SqlValue, Connection};
use serde_json::{json, Value};

use super::links::{insert_chunks, insert_evidence_refs, replace_chunks};
use super::text::{normalize_optional, normalize_title};
use crate::commands::record_ref::require_record;
use crate::commands::{now_iso, EvidenceRef, LinkKind, LinkRef};
use crate::error::CliError;
use crate::id::new_id;
use crate::output::print_json;

/// Format a task's searchable text projection (`title` plus optional
/// `description`) for universal `content_chunks`.
pub(crate) fn task_chunk_body(title: &str, description: Option<&str>) -> String {
    let title = title.trim();
    match description.map(str::trim).filter(|d| !d.is_empty()) {
        Some(desc) if !title.is_empty() => format!("{title}\n\n{desc}"),
        Some(desc) => desc.to_string(),
        None => title.to_string(),
    }
}

pub struct AddTaskArgs<'a> {
    pub title: &'a str,
    pub description: Option<&'a str>,
    pub status: &'a str,
    pub priority: Option<i64>,
    pub due_at: Option<&'a str>,
    pub scheduled_for: Option<&'a str>,
    pub project_id: Option<String>,
    pub links: Vec<LinkRef>,
    pub evidence: Vec<EvidenceRef>,
    pub assignee_ids: Vec<String>,
}

pub struct UpdateTaskArgs<'a> {
    pub id: &'a str,
    pub title: Option<&'a str>,
    pub description: Option<&'a str>,
    pub status: Option<&'a str>,
    pub priority: Option<i64>,
    pub due_at: Option<&'a str>,
    pub scheduled_for: Option<&'a str>,
    pub project_id: Option<String>,
    pub links: Vec<LinkRef>,
    pub evidence: Vec<EvidenceRef>,
    pub require_evidence: bool,
}

pub struct CompleteTaskArgs<'a> {
    pub id: &'a str,
    pub evidence: Vec<EvidenceRef>,
    pub require_evidence: bool,
}

/// Normalize and validate a task status string (`open`, `in_progress`,
/// `waiting`, `blocked`, `done`, `cancelled`).
pub(crate) fn normalize_task_status(raw: &str) -> Result<String, CliError> {
    let status = raw.trim().to_lowercase();
    match status.as_str() {
        "open" | "in_progress" | "waiting" | "blocked" | "done" | "cancelled" => Ok(status),
        _ => Err(CliError::Runtime(format!(
            "invalid task status '{raw}' (expected open, in_progress, waiting, blocked, done, or cancelled)"
        ))),
    }
}

fn validate_task_links(
    links: &[LinkRef],
    explicit_project_id: Option<&str>,
) -> Result<Option<String>, CliError> {
    let mut linked_project: Option<&str> = None;
    for link in links {
        if link.kind == LinkKind::Project {
            if linked_project.is_some() {
                return Err(CliError::Runtime(
                    "a task can link to only one project".into(),
                ));
            }
            linked_project = Some(link.id.as_str());
        }
    }
    if let (Some(explicit), Some(linked)) = (explicit_project_id, linked_project) {
        if explicit != linked {
            return Err(CliError::Runtime(
                "cannot specify both project and a different project link on the same task".into(),
            ));
        }
    }
    Ok(explicit_project_id
        .map(ToOwned::to_owned)
        .or_else(|| linked_project.map(ToOwned::to_owned)))
}

fn insert_task_link(conn: &Connection, task_id: &str, link: &LinkRef) -> Result<(), CliError> {
    if link.kind != LinkKind::Task {
        require_record(conn, link.kind.as_str(), &link.id)?;
    }
    match link.kind {
        LinkKind::Person => {
            conn.execute(
                "INSERT OR IGNORE INTO task_people (id, task_id, person_id) VALUES (?1,?2,?3)",
                params![new_id(), task_id, link.id],
            )?;
        }
        LinkKind::Organization => {
            conn.execute(
                "INSERT OR IGNORE INTO task_organizations (id, task_id, organization_id)
                 VALUES (?1,?2,?3)",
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
                "INSERT OR IGNORE INTO task_documents (id, task_id, document_id)
                 VALUES (?1,?2,?3)",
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
                "INSERT OR IGNORE INTO task_interactions (id, task_id, interaction_id)
                 VALUES (?1,?2,?3)",
                params![new_id(), task_id, link.id],
            )?;
        }
    }
    Ok(())
}

/// Core task creation shared by `brain add task` and MCP `brain_tasks_add`.
pub(crate) fn add_task_value(
    conn: &mut Connection,
    args: &AddTaskArgs<'_>,
) -> Result<Value, CliError> {
    let title = normalize_title(Some(args.title))
        .ok_or_else(|| CliError::Runtime("a task title cannot be blank".into()))?;
    let description = normalize_optional(args.description);
    let due_at = normalize_optional(args.due_at);
    let scheduled_for = normalize_optional(args.scheduled_for);
    let status = normalize_task_status(args.status)?;
    let effective_project_id = validate_task_links(&args.links, args.project_id.as_deref())?;
    let assignee_set: HashSet<&str> = args.assignee_ids.iter().map(String::as_str).collect();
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
            &title,
            description.as_deref(),
            &status,
            args.priority,
            effective_project_id.as_deref(),
            due_at.as_deref(),
            scheduled_for.as_deref(),
            completed_at.as_deref(),
        ],
    )?;
    // Insert assignees first so idempotent generic links preserve their role.
    for assignee_id in &assignee_set {
        require_record(&tx, "person", assignee_id)?;
        tx.execute(
            "INSERT INTO task_people (id, task_id, person_id, role) VALUES (?1,?2,?3,'assignee')",
            params![new_id(), &id, assignee_id],
        )?;
    }
    for link in &args.links {
        insert_task_link(&tx, &id, link)?;
    }
    let chunk_body = task_chunk_body(&title, description.as_deref());
    if !chunk_body.is_empty() {
        insert_chunks(&tx, "task", &id, &chunk_body)?;
    }
    insert_evidence_refs(&tx, "task", &id, &args.evidence)?;
    tx.commit()?;

    Ok(json!({
        "kind": "task",
        "id": id,
        "title": title,
        "status": status,
        "projectId": effective_project_id,
        "links": args.links.len(),
        "evidence": args.evidence.len(),
        "assigneeCount": assignee_set.len(),
    }))
}

pub fn add_task(conn: &mut Connection, json: bool, args: AddTaskArgs) -> Result<(), CliError> {
    let created = add_task_value(conn, &args)?;
    let id = created["id"].as_str().unwrap_or("");
    if json {
        print_json(&json!({
            "kind": "task",
            "id": id,
            "evidence": created["evidence"],
            "assigneeCount": created["assigneeCount"],
        }))
    } else {
        println!("task {id}");
        Ok(())
    }
}

struct TaskFieldPatch {
    title: Option<String>,
    description: Option<Option<String>>,
    status: Option<String>,
    priority: Option<i64>,
    due_at: Option<Option<String>>,
    scheduled_for: Option<Option<String>>,
    project_id: Option<String>,
}

fn update_task_fields(conn: &Connection, id: &str, patch: TaskFieldPatch) -> Result<(), CliError> {
    let mut set_clauses = Vec::new();
    let mut params = Vec::new();
    if let Some(title) = patch.title {
        set_clauses.push(format!("title = ?{}", params.len() + 1));
        params.push(SqlValue::from(title));
    }
    if let Some(description) = patch.description {
        set_clauses.push(format!("description = ?{}", params.len() + 1));
        params.push(description.map(SqlValue::from).unwrap_or(SqlValue::Null));
    }
    if let Some(status) = patch.status {
        let is_done = status == "done";
        set_clauses.push(format!("status = ?{}", params.len() + 1));
        params.push(SqlValue::from(status));
        set_clauses.push(format!("completed_at = ?{}", params.len() + 1));
        params.push(if is_done {
            SqlValue::from(now_iso(conn)?)
        } else {
            SqlValue::Null
        });
    }
    if let Some(priority) = patch.priority {
        set_clauses.push(format!("priority = ?{}", params.len() + 1));
        params.push(SqlValue::from(priority));
    }
    if let Some(due_at) = patch.due_at {
        set_clauses.push(format!("due_at = ?{}", params.len() + 1));
        params.push(due_at.map(SqlValue::from).unwrap_or(SqlValue::Null));
    }
    if let Some(scheduled_for) = patch.scheduled_for {
        set_clauses.push(format!("scheduled_for = ?{}", params.len() + 1));
        params.push(scheduled_for.map(SqlValue::from).unwrap_or(SqlValue::Null));
    }
    if let Some(project_id) = patch.project_id {
        set_clauses.push(format!("project_id = ?{}", params.len() + 1));
        params.push(SqlValue::from(project_id));
    }
    set_clauses.push("updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')".to_string());
    params.push(SqlValue::from(id.to_string()));
    let sql = format!(
        "UPDATE tasks SET {} WHERE id = ?{}",
        set_clauses.join(", "),
        params.len()
    );
    conn.execute(&sql, rusqlite::params_from_iter(params))?;
    Ok(())
}

/// Core task update shared by `brain tasks update` and MCP `brain_tasks_update`.
pub(crate) fn update_task_value(
    conn: &mut Connection,
    args: &UpdateTaskArgs<'_>,
) -> Result<Value, CliError> {
    if args.require_evidence && args.evidence.is_empty() {
        return Err(CliError::Runtime(
            "tasks update requires at least one --evidence reference".into(),
        ));
    }
    validate_task_links(&args.links, args.project_id.as_deref())?;

    let title = args
        .title
        .map(|raw| {
            normalize_title(Some(raw))
                .ok_or_else(|| CliError::Runtime("a task title cannot be blank".into()))
        })
        .transpose()?;
    let description = args.description.map(|raw| normalize_optional(Some(raw)));
    let status = args.status.map(normalize_task_status).transpose()?;
    let due_at = args.due_at.map(|raw| normalize_optional(Some(raw)));
    let scheduled_for = args.scheduled_for.map(|raw| normalize_optional(Some(raw)));

    let tx = conn.transaction()?;
    require_record(&tx, "task", args.id)?;
    update_task_fields(
        &tx,
        args.id,
        TaskFieldPatch {
            title,
            description,
            status,
            priority: args.priority,
            due_at,
            scheduled_for,
            project_id: args.project_id.clone(),
        },
    )?;
    for link in &args.links {
        insert_task_link(&tx, args.id, link)?;
    }
    let (cur_title, cur_desc): (String, Option<String>) = tx.query_row(
        "SELECT title, description FROM tasks WHERE id = ?1",
        params![args.id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    replace_chunks(
        &tx,
        "task",
        args.id,
        &task_chunk_body(&cur_title, cur_desc.as_deref()),
    )?;
    insert_evidence_refs(&tx, "task", args.id, &args.evidence)?;
    tx.commit()?;

    Ok(json!({
        "kind": "task",
        "id": args.id,
        "updated": true,
        "links": args.links.len(),
        "evidence": args.evidence.len(),
    }))
}

pub fn update_task(
    conn: &mut Connection,
    json: bool,
    args: UpdateTaskArgs,
) -> Result<(), CliError> {
    update_task_value(conn, &args)?;
    if json {
        print_json(&json!({
            "kind": "task",
            "id": args.id,
            "links": args.links.len(),
            "evidence": args.evidence.len(),
        }))
    } else {
        println!("task {} updated", args.id);
        Ok(())
    }
}

/// Core task completion shared by `brain tasks complete` and MCP
/// `brain_tasks_complete`.
pub(crate) fn complete_task_value(
    conn: &mut Connection,
    args: &CompleteTaskArgs<'_>,
) -> Result<Value, CliError> {
    if args.require_evidence && args.evidence.is_empty() {
        return Err(CliError::Runtime(
            "tasks complete requires at least one --evidence reference".into(),
        ));
    }
    let tx = conn.transaction()?;
    require_record(&tx, "task", args.id)?;
    let completed_at = now_iso(&tx)?;
    tx.execute(
        "UPDATE tasks
         SET status = 'done', completed_at = ?1, updated_at = ?1
         WHERE id = ?2",
        params![&completed_at, args.id],
    )?;
    insert_evidence_refs(&tx, "task", args.id, &args.evidence)?;
    tx.commit()?;

    Ok(json!({
        "kind": "task",
        "id": args.id,
        "status": "done",
        "completedAt": completed_at,
        "evidence": args.evidence.len(),
    }))
}

pub fn complete_task(
    conn: &mut Connection,
    json: bool,
    args: CompleteTaskArgs,
) -> Result<(), CliError> {
    complete_task_value(conn, &args)?;
    if json {
        print_json(&json!({
            "kind": "task",
            "id": args.id,
            "status": "done",
            "evidence": args.evidence.len(),
        }))
    } else {
        println!("task {} completed", args.id);
        Ok(())
    }
}
