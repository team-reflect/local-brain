//! Daily brief, task planning, recent-changes, and import-context commands:
//! - `brain today` / `brain report daily`
//! - `brain tasks plan-day`
//! - `brain changes`
//! - `brain import-context`

use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use super::calendar::upcoming_events;
use super::{
    clip_text, event_instant_sql, excerpt_or_preview, interaction_excerpts_batch,
    interaction_participants_batch, soon_cutoff, INTERACTION_EXCERPT_CHARS,
};
use crate::commands::add::get_daily_brief_value;
use crate::commands::maintenance::health_summary_for_today;
use crate::commands::{now_iso, today, utc_timestamp_arg, ACTIVE_TASK_STATUSES_SQL};
use crate::error::CliError;
use crate::output::print_json;
use crate::text::truncate_to_char_boundary;

const RECENT_CHANGE_DAYS: i64 = 2;

struct TaskRow {
    id: String,
    title: String,
    status: String,
    due_at: Option<String>,
    scheduled_for: Option<String>,
    priority: Option<i64>,
    project_id: Option<String>,
}

struct InteractionRow {
    id: String,
    title: Option<String>,
    kind: String,
    occurred_at: Option<String>,
    summary: Option<String>,
    body_preview: Option<String>,
}

fn fetch_open_tasks(conn: &Connection) -> Result<Vec<TaskRow>, CliError> {
    let mut stmt = conn.prepare(&format!(
        "SELECT id, title, status, due_at, scheduled_for, priority, project_id
         FROM tasks
         WHERE archived_at IS NULL AND status IN {ACTIVE_TASK_STATUSES_SQL}
         ORDER BY due_at ASC",
    ))?;
    let rows = stmt.query_map([], |row| {
        Ok(TaskRow {
            id: row.get(0)?,
            title: row.get(1)?,
            status: row.get(2)?,
            due_at: row.get(3)?,
            scheduled_for: row.get(4)?,
            priority: row.get(5)?,
            project_id: row.get(6)?,
        })
    })?;
    rows.collect::<Result<Vec<_>, _>>().map_err(CliError::from)
}

/// Load all task assignees (`role = 'assignee'`) in one query, keyed by `task_id`.
fn fetch_task_assignees(conn: &Connection) -> Result<HashMap<String, Vec<Value>>, CliError> {
    let mut stmt = conn.prepare(
        "SELECT tp.task_id, tp.person_id, p.full_name
         FROM task_people tp
         JOIN people p ON p.id = tp.person_id
         WHERE tp.role = 'assignee' AND p.archived_at IS NULL
         ORDER BY p.full_name ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
        ))
    })?;
    let mut map: HashMap<String, Vec<Value>> = HashMap::new();
    for row in rows {
        let (task_id, person_id, name) = row?;
        map.entry(task_id)
            .or_default()
            .push(json!({ "id": person_id, "name": name }));
    }
    Ok(map)
}

/// `overdue | today | soon | scheduled | open` for a task, given today's date and
/// a soon window. Mirrors core `bucketFor`: a task scheduled for today or earlier
/// is `today` even when it is due later, and one scheduled for a future day is
/// `scheduled` (ranked with `soon`), not generic `open`.
fn bucket_for(task: &TaskRow, today: &str, soon_cutoff: &str) -> &'static str {
    let due = task.due_at.as_deref().map(day_of);
    let scheduled = task.scheduled_for.as_deref().map(day_of);
    if due.is_some_and(|due| due < today) {
        "overdue"
    } else if due == Some(today) || scheduled.is_some_and(|day| day <= today) {
        "today"
    } else if due.is_some_and(|due| due <= soon_cutoff) {
        "soon"
    } else if scheduled.is_some() {
        "scheduled"
    } else {
        "open"
    }
}

fn day_of(value: &str) -> &str {
    truncate_to_char_boundary(value, 10)
}

fn task_json(task: &TaskRow, bucket: &str, assignees: &[Value]) -> Value {
    json!({
        "id": task.id,
        "title": task.title,
        "status": task.status,
        "dueAt": task.due_at,
        "scheduledFor": task.scheduled_for,
        "priority": task.priority,
        "projectId": task.project_id,
        "bucket": bucket,
        "assignees": assignees,
    })
}

fn source_value(row: Option<(Option<String>, Option<String>, Option<String>)>) -> Option<Value> {
    let (name, slug, external_kind) = row?;
    if name.is_none() && slug.is_none() && external_kind.is_none() {
        return None;
    }
    Some(json!({
        "name": name,
        "slug": slug,
        "externalKind": external_kind,
    }))
}

fn interaction_source(conn: &Connection, interaction_id: &str) -> Result<Option<Value>, CliError> {
    let mut stmt = conn.prepare(
        "SELECT s.name, s.slug, ei.kind
         FROM external_identities ei
         LEFT JOIN sources s ON s.id = ei.source_id
         WHERE ei.entity_type = 'interaction' AND ei.entity_id = ?1
         ORDER BY ei.created_at ASC",
    )?;
    let identities = stmt.query_map(params![interaction_id], |row| {
        Ok((
            row.get::<_, Option<String>>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, Option<String>>(2)?,
        ))
    })?;
    for identity in identities {
        if let Some(source) = source_value(Some(identity?)) {
            return Ok(Some(source));
        }
    }
    drop(stmt);

    let provenance = conn
        .query_row(
            "SELECT s.name, s.slug, ei.kind
             FROM record_provenance rp
             LEFT JOIN sources s ON s.id = rp.source_id
             LEFT JOIN external_identities ei ON ei.id = rp.external_identity_id
             WHERE rp.record_type = 'interaction' AND rp.record_id = ?1
             ORDER BY rp.imported_at DESC, rp.created_at DESC LIMIT 1",
            params![interaction_id],
            |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .optional()?;
    Ok(source_value(provenance))
}

fn recent_interactions(conn: &Connection, limit: i64) -> Result<Vec<Value>, CliError> {
    let instant = event_instant_sql("COALESCE(occurred_at, created_at)");
    let mut stmt = conn.prepare(&format!(
        "SELECT id, title, kind, occurred_at, summary, substr(body_text, 1, 1200)
         FROM interactions
         WHERE archived_at IS NULL
           AND {instant} <= julianday('now')
         ORDER BY {instant} DESC, updated_at DESC
         LIMIT ?1"
    ))?;
    let rows = stmt
        .query_map(params![limit], |row| {
            Ok(InteractionRow {
                id: row.get(0)?,
                title: row.get(1)?,
                kind: row.get(2)?,
                occurred_at: row.get(3)?,
                summary: row.get(4)?,
                body_preview: row.get(5)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);

    let ids: Vec<&str> = rows.iter().map(|row| row.id.as_str()).collect();
    let mut chunks_by_id = interaction_excerpts_batch(conn, &ids)?;
    let mut participants_by_id = interaction_participants_batch(conn, &ids)?;
    let mut interactions = Vec::with_capacity(rows.len());
    for row in rows {
        let excerpt = excerpt_or_preview(chunks_by_id.remove(&row.id), row.body_preview);
        let source = interaction_source(conn, &row.id)?;
        let participants = participants_by_id.remove(&row.id).unwrap_or_default();
        interactions.push(json!({
            "id": row.id,
            "title": row.title,
            "kind": row.kind,
            "occurredAt": row.occurred_at,
            "summary": clip_text(row.summary, INTERACTION_EXCERPT_CHARS),
            "excerpt": excerpt,
            "source": source,
            "participants": participants,
        }));
    }
    Ok(interactions)
}

fn relationship_context(conn: &Connection, limit: i64) -> Result<Vec<Value>, CliError> {
    let instant = event_instant_sql("i.occurred_at");
    // With a single MAX(), SQLite takes the bare `occurred_at` from the row that
    // holds the maximum, so the date is reported exactly as stored.
    let mut stmt = conn.prepare(&format!(
        "WITH signals AS (
           SELECT p.id,
                  p.full_name,
                  p.headline,
                  MAX(CASE
                    WHEN i.archived_at IS NULL AND {instant} <= julianday('now')
                    THEN {instant}
                  END) AS last_instant,
                  i.occurred_at AS last_occurred_at,
                  COUNT(DISTINCT CASE
                    WHEN i.archived_at IS NULL
                     AND {instant} BETWEEN julianday('now', '-365 days') AND julianday('now')
                    THEN i.id
                  END) AS recent_interactions,
                  COUNT(DISTINCT CASE
                    WHEN t.archived_at IS NULL
                     AND t.status NOT IN ('done', 'cancelled', 'canceled')
                    THEN t.id
                  END) AS open_tasks
           FROM people p
           LEFT JOIN interaction_participants ip ON ip.person_id = p.id
           LEFT JOIN interactions i ON i.id = ip.interaction_id
           LEFT JOIN task_people tp ON tp.person_id = p.id
           LEFT JOIN tasks t ON t.id = tp.task_id
           WHERE p.archived_at IS NULL AND p.is_self = 0
           GROUP BY p.id
         ),
         with_recency AS (
           SELECT id,
                  full_name,
                  headline,
                  last_instant,
                  CASE WHEN last_instant IS NOT NULL THEN last_occurred_at END
                    AS last_interaction_at,
                  recent_interactions,
                  open_tasks,
                  CAST(julianday('now') - last_instant AS INTEGER) AS days_since_last
           FROM signals
         ),
         scores AS (
           SELECT id,
                  full_name,
                  headline,
                  last_instant,
                  last_interaction_at,
                  recent_interactions,
                  open_tasks,
                  min(recent_interactions, 5)
                    + CASE
                        WHEN days_since_last IS NULL THEN 0
                        WHEN days_since_last <= 30 THEN 3
                        WHEN days_since_last <= 90 THEN 2
                        WHEN days_since_last <= 180 THEN 1
                        ELSE 0
                      END
                    + min(open_tasks, 2) AS score
           FROM with_recency
         )
         SELECT id,
                full_name,
                headline,
                last_interaction_at,
                CASE
                  WHEN score >= 8 THEN 5
                  WHEN score >= 6 THEN 4
                  WHEN score >= 4 THEN 3
                  WHEN score >= 2 THEN 2
                  ELSE 1
                END AS relationship_strength,
                recent_interactions,
                open_tasks
         FROM scores
         WHERE recent_interactions > 0 OR open_tasks > 0
         ORDER BY relationship_strength DESC, last_instant DESC
         LIMIT ?1"
    ))?;
    let rows = stmt.query_map(params![limit], |row| {
        Ok(json!({
            "personId": row.get::<_, String>(0)?,
            "name": row.get::<_, String>(1)?,
            "headline": row.get::<_, Option<String>>(2)?,
            "lastInteractionAt": row.get::<_, Option<String>>(3)?,
            "relationshipStrength": row.get::<_, Option<i64>>(4)?,
            "recentInteractions": row.get::<_, i64>(5)?,
            "openTasks": row.get::<_, i64>(6)?,
        }))
    })?;
    rows.collect::<rusqlite::Result<_>>()
        .map_err(CliError::from)
}

fn recent_changes_since(
    conn: &Connection,
    since: &str,
    until: Option<&str>,
    limit: usize,
) -> Result<Vec<Value>, CliError> {
    let mut out: Vec<Value> = Vec::new();
    for (table, title_col, kind) in [
        ("people", "full_name", "person"),
        ("organizations", "name", "organization"),
        ("projects", "name", "project"),
        ("tasks", "title", "task"),
        ("documents", "title", "document"),
        ("interactions", "title", "interaction"),
    ] {
        let sql = format!(
            "SELECT id, {title_col}, updated_at FROM {table}
             WHERE updated_at >= ?1
               AND (?2 IS NULL OR updated_at <= ?2)
               AND archived_at IS NULL"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params![since, until], |row| {
            Ok(json!({
                "kind": kind,
                "id": row.get::<_, String>(0)?,
                "title": row.get::<_, Option<String>>(1)?.unwrap_or_else(|| "(untitled)".into()),
                "updatedAt": row.get::<_, String>(2)?,
            }))
        })?;
        for row in rows {
            out.push(row?);
        }
    }
    out.sort_by(|a, b| {
        b["updatedAt"]
            .as_str()
            .unwrap_or("")
            .cmp(a["updatedAt"].as_str().unwrap_or(""))
    });
    out.truncate(limit);
    Ok(out)
}

fn self_user_name(conn: &Connection) -> Result<Option<String>, CliError> {
    conn.query_row(
        "SELECT COALESCE(NULLIF(trim(preferred_name), ''), full_name)
         FROM people
         WHERE is_self = 1 AND archived_at IS NULL
         LIMIT 1",
        [],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .map_err(CliError::from)
}

fn active_projects(conn: &Connection, limit: i64) -> Result<Vec<Value>, CliError> {
    let mut stmt = conn.prepare(
        "SELECT name, status, kind, summary, target_date
         FROM projects
         WHERE archived_at IS NULL AND completed_on IS NULL
         ORDER BY created_at DESC
         LIMIT ?1",
    )?;
    let rows = stmt.query_map(params![limit], |row| {
        Ok(json!({
            "name": row.get::<_, String>(0)?,
            "status": row.get::<_, String>(1)?,
            "kind": row.get::<_, Option<String>>(2)?,
            "summary": row.get::<_, Option<String>>(3)?,
            "targetDate": row.get::<_, Option<String>>(4)?,
        }))
    })?;
    rows.collect::<rusqlite::Result<_>>()
        .map_err(CliError::from)
}

/// Build the daily brief value shared by `brain today`, `brain report daily`,
/// and `brain mcp`.
pub fn daily_brief_value(conn: &Connection) -> Result<Value, CliError> {
    let generated_at = now_iso(conn)?;
    let today = today(conn)?;
    let cutoff = soon_cutoff(conn, 7)?;
    let (recent_change_since, recent_change_until): (String, String) = conn.query_row(
        "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?1),
                strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
        params![format!("-{RECENT_CHANGE_DAYS} days")],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let tasks = fetch_open_tasks(conn)?;
    let assignee_map = fetch_task_assignees(conn)?;
    let empty: Vec<Value> = vec![];
    let (mut overdue, mut due_today, mut soon, mut open, mut waiting_items) =
        (vec![], vec![], vec![], vec![], vec![]);
    for task in &tasks {
        let bucket = bucket_for(task, &today, &cutoff);
        let assignees = assignee_map.get(&task.id).unwrap_or(&empty);
        let value = task_json(task, bucket, assignees);
        if task.status == "waiting" || task.status == "blocked" {
            waiting_items.push(value.clone());
        }
        match bucket {
            "overdue" => overdue.push(value),
            "today" => due_today.push(value),
            "soon" => soon.push(value),
            _ => open.push(value),
        }
    }
    let interactions = recent_interactions(conn, 5)?;
    let (upcoming, calendar_source) = upcoming_events(conn, 20)?;
    let recent_changes =
        recent_changes_since(conn, &recent_change_since, Some(&recent_change_until), 12)?;
    let relationships = relationship_context(conn, 8)?;
    let user_name = self_user_name(conn)?;
    let active_projects = active_projects(conn, 12)?;
    let latest_daily_brief = get_daily_brief_value(conn, None)?;
    let health = health_summary_for_today(conn)?;
    Ok(json!({
        "generatedAt": generated_at,
        "date": today,
        "userName": user_name,
        "tasks": { "overdue": overdue, "today": due_today, "soon": soon, "open": open },
        "waitingItems": waiting_items,
        "recentInteractions": interactions,
        "calendarSource": calendar_source,
        "upcomingEvents": upcoming,
        "recentChanges": recent_changes,
        "relationshipContext": relationships,
        "activeProjects": active_projects,
        "latestDailyBrief": latest_daily_brief,
        "health": health,
        "counts": {
            "openTasks": tasks.len(),
            "overdueTasks": overdue.len(),
            "dueToday": due_today.len(),
            "waitingItems": waiting_items.len(),
            "recentInteractions": interactions.len(),
            "upcomingEvents": upcoming.len(),
            "recentChanges": recent_changes.len(),
        },
    }))
}

/// `brain today` and `brain report daily`. Like the other report commands here,
/// it prints the same JSON with or without `--json`.
pub fn today_brief(conn: &Connection) -> Result<(), CliError> {
    print_json(&daily_brief_value(conn)?)
}

/// `brain tasks plan-day` — a prioritized todo list (overdue → today → soon → open).
pub fn plan_day(conn: &Connection, limit: usize) -> Result<(), CliError> {
    let today = today(conn)?;
    let cutoff = soon_cutoff(conn, 7)?;
    let mut tasks = fetch_open_tasks(conn)?;
    let assignee_map = fetch_task_assignees(conn)?;
    let empty: Vec<Value> = vec![];
    let rank = |t: &TaskRow| match bucket_for(t, &today, &cutoff) {
        "overdue" => 0,
        "today" => 1,
        "soon" | "scheduled" => 2,
        _ => 3,
    };
    tasks.sort_by(|a, b| {
        rank(a)
            .cmp(&rank(b))
            .then(a.priority.unwrap_or(99).cmp(&b.priority.unwrap_or(99)))
            .then(
                a.due_at
                    .as_deref()
                    .unwrap_or("~")
                    .cmp(b.due_at.as_deref().unwrap_or("~")),
            )
    });
    let plan: Vec<Value> = tasks
        .iter()
        .take(limit)
        .map(|t| {
            let assignees = assignee_map.get(&t.id).unwrap_or(&empty);
            task_json(t, bucket_for(t, &today, &cutoff), assignees)
        })
        .collect();
    print_json(&json!({ "tasks": plan }))
}

/// `brain changes --since <iso>` — records created/updated at or after a timestamp.
pub fn changes(conn: &Connection, since: &str, limit: usize) -> Result<(), CliError> {
    let since_utc = utc_timestamp_arg(conn, "since", since)?;
    let out = recent_changes_since(conn, &since_utc, None, limit)?;
    print_json(&json!({ "since": since, "changes": out }))
}

fn collect_strings(conn: &Connection, sql: &str, id: &str) -> Result<Vec<String>, CliError> {
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map(params![id], |row| row.get::<_, String>(0))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// `brain import-context` — the read-first context an importing agent needs in one
/// call, so it can honor "query before you write" without a dozen separate reads:
///   * `self` — the configured self person + known handles (so participants resolve
///     to the user, and a `configured: false` flags that `brain self set` is needed),
///   * `sources` — registered upstream slugs,
///   * `projects` / `organizations` — existing records to LINK rather than fork
///     (capped by `limit`; compare against `counts` to see if more exist),
///   * `openSuggestions` — pending proposals, so nothing is re-suggested,
///   * `imports` — the latest imported interaction per source (an incremental
///     watermark to resume from),
///   * `counts` — orientation totals.
pub fn import_context(conn: &Connection, limit: usize) -> Result<(), CliError> {
    let limit = limit as i64;

    let self_value = match conn
        .query_row(
            "SELECT id, full_name, primary_email FROM people
             WHERE is_self = 1 AND archived_at IS NULL LIMIT 1",
            [],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .optional()?
    {
        Some((id, full_name, primary_email)) => {
            let emails = collect_strings(
                conn,
                "SELECT email FROM person_emails WHERE person_id = ?1 ORDER BY is_primary DESC, email",
                &id,
            )?;
            let phones = collect_strings(
                conn,
                "SELECT phone FROM person_phones WHERE person_id = ?1 ORDER BY is_primary DESC, phone",
                &id,
            )?;
            let configured = primary_email.is_some() || !emails.is_empty();
            json!({
                "id": id,
                "fullName": full_name,
                "primaryEmail": primary_email,
                "emails": emails,
                "phones": phones,
                "configured": configured,
            })
        }
        None => Value::Null,
    };

    let mut stmt = conn.prepare("SELECT slug, name FROM sources ORDER BY slug")?;
    let sources: Vec<Value> = stmt
        .query_map([], |row| {
            Ok(json!({ "slug": row.get::<_, String>(0)?, "name": row.get::<_, String>(1)? }))
        })?
        .collect::<rusqlite::Result<_>>()?;
    drop(stmt);

    let mut stmt = conn.prepare(
        "SELECT id, name, status FROM projects
         WHERE archived_at IS NULL
         ORDER BY (status = 'active') DESC, name ASC
         LIMIT ?1",
    )?;
    let projects: Vec<Value> = stmt
        .query_map(params![limit], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "name": row.get::<_, String>(1)?,
                "status": row.get::<_, String>(2)?,
            }))
        })?
        .collect::<rusqlite::Result<_>>()?;
    drop(stmt);

    let mut stmt = conn.prepare(
        "SELECT id, name, domain FROM organizations
         WHERE archived_at IS NULL
         ORDER BY updated_at DESC, name ASC
         LIMIT ?1",
    )?;
    let organizations: Vec<Value> = stmt
        .query_map(params![limit], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "name": row.get::<_, String>(1)?,
                "domain": row.get::<_, Option<String>>(2)?,
            }))
        })?
        .collect::<rusqlite::Result<_>>()?;
    drop(stmt);

    let mut stmt = conn.prepare(
        "SELECT id, kind, title FROM suggestions
         WHERE status = 'open'
         ORDER BY created_at DESC, id DESC",
    )?;
    let open_suggestions: Vec<Value> = stmt
        .query_map([], |row| {
            Ok(json!({
                "id": row.get::<_, String>(0)?,
                "kind": row.get::<_, String>(1)?,
                "title": row.get::<_, String>(2)?,
            }))
        })?
        .collect::<rusqlite::Result<_>>()?;
    drop(stmt);

    // Per-source import watermark: the newest imported interaction and how many,
    // so an incremental import knows where to resume (e.g. "gmail newer_than …").
    // Future events must not count, or the next import would skip up to them. The
    // bare date column comes from the MAX() row, as in `relationship_context`.
    let instant = event_instant_sql("COALESCE(i.occurred_at, i.created_at)");
    let mut stmt = conn.prepare(&format!(
        "SELECT slug,
                CASE WHEN latest_instant IS NOT NULL THEN latest END,
                imported
         FROM (
           SELECT s.slug AS slug,
                  MAX(CASE WHEN {instant} <= julianday('now') THEN {instant} END)
                    AS latest_instant,
                  COALESCE(i.occurred_at, i.created_at) AS latest,
                  COUNT(*) AS imported
           FROM external_identities ei
           JOIN sources s ON s.id = ei.source_id
           JOIN interactions i ON i.id = ei.entity_id
           WHERE ei.entity_type = 'interaction' AND i.archived_at IS NULL
           GROUP BY s.slug
         )
         ORDER BY latest_instant DESC"
    ))?;
    let imports: Vec<Value> = stmt
        .query_map([], |row| {
            Ok(json!({
                "source": row.get::<_, String>(0)?,
                "latestAt": row.get::<_, Option<String>>(1)?,
                "count": row.get::<_, i64>(2)?,
            }))
        })?
        .collect::<rusqlite::Result<_>>()?;
    drop(stmt);

    let count =
        |sql: &str| -> Result<i64, CliError> { Ok(conn.query_row(sql, [], |row| row.get(0))?) };
    let counts = json!({
        "people": count("SELECT COUNT(*) FROM people WHERE archived_at IS NULL")?,
        "organizations": count("SELECT COUNT(*) FROM organizations WHERE archived_at IS NULL")?,
        "projects": count("SELECT COUNT(*) FROM projects WHERE archived_at IS NULL")?,
        "interactions": count("SELECT COUNT(*) FROM interactions WHERE archived_at IS NULL")?,
        "documents": count("SELECT COUNT(*) FROM documents WHERE archived_at IS NULL")?,
        "openSuggestions": count("SELECT COUNT(*) FROM suggestions WHERE status = 'open'")?,
    });

    print_json(&json!({
        "self": self_value,
        "sources": sources,
        "projects": projects,
        "organizations": organizations,
        "openSuggestions": open_suggestions,
        "imports": imports,
        "counts": counts,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bucket_for_handles_multibyte_utf8_date_fields_without_panicking() {
        let row = TaskRow {
            id: "t1".into(),
            title: "Task".into(),
            status: "open".into(),
            due_at: Some("日本語テスト日付文字列".into()),
            scheduled_for: Some("🎉😀🚀📅🗓️✨".into()),
            priority: None,
            project_id: None,
        };
        let _ = bucket_for(&row, "2026-06-19", "2026-06-26");
    }

    #[test]
    fn recent_interactions_cap_participants_and_excerpt_chunks_per_interaction() {
        let conn = brain_schema::open_in_memory().unwrap();
        conn.execute_batch(
            "INSERT INTO people (id, full_name) VALUES ('p-maya', 'Maya Chen');
             INSERT INTO interactions (id, kind, title, body_text, occurred_at) VALUES
               ('i-new', 'meeting', 'Crowd', 'unused body', '2026-02-02T10:00:00Z'),
               ('i-old', 'note', 'Body only', '  body   preview ', '2026-01-01T10:00:00Z'),
               ('i-bare', 'note', 'Bare', NULL, '2025-01-01T10:00:00Z');",
        )
        .unwrap();
        for index in 0..3 {
            conn.execute(
                "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text)
                 VALUES (?1, 'interaction', 'i-new', ?2, ?1)",
                params![format!("chunk-{index}"), index],
            )
            .unwrap();
        }
        // One import writes its participants in a single instant, so created_at ties.
        for index in 0..10 {
            conn.execute(
                "INSERT INTO interaction_participants
                   (id, interaction_id, person_id, handle, normalized_handle, role, created_at)
                 VALUES (?1, 'i-new', ?2, ?3, ?1, 'attendee', '2026-02-02T10:00:00.000Z')",
                params![
                    format!("ip-{index}"),
                    (index == 1).then_some("p-maya"),
                    (index != 2).then(|| format!("h{index}")),
                ],
            )
            .unwrap();
        }

        let recent = recent_interactions(&conn, 5).unwrap();
        let ids: Vec<_> = recent.iter().map(|item| item["id"].clone()).collect();
        assert_eq!(ids, ["i-new", "i-old", "i-bare"]);

        assert_eq!(recent[0]["excerpt"], "chunk-0 chunk-1");
        let names: Vec<_> = recent[0]["participants"]
            .as_array()
            .unwrap()
            .iter()
            .map(|person| person["name"].as_str().unwrap())
            .collect();
        assert_eq!(
            names,
            [
                "h0",
                "Maya Chen",
                "Unknown participant",
                "h3",
                "h4",
                "h5",
                "h6",
                "h7"
            ]
        );

        assert_eq!(recent[1]["excerpt"], "body preview");
        assert_eq!(recent[1]["participants"], json!([]));
        assert_eq!(recent[2]["excerpt"], Value::Null);
    }

    #[test]
    fn a_task_scheduled_for_today_is_today_even_when_due_soon() {
        let bucket = |due: Option<&str>, scheduled: Option<&str>| {
            let row = TaskRow {
                id: "t1".into(),
                title: "Task".into(),
                status: "open".into(),
                due_at: due.map(Into::into),
                scheduled_for: scheduled.map(Into::into),
                priority: None,
                project_id: None,
            };
            bucket_for(&row, "2026-06-19", "2026-06-26")
        };
        assert_eq!(bucket(Some("2026-06-22"), Some("2026-06-19")), "today");
        assert_eq!(bucket(Some("2026-06-22"), Some("2026-06-10")), "today");
        assert_eq!(bucket(Some("2026-07-22"), Some("2026-06-19")), "today");
        assert_eq!(bucket(Some("2026-06-18"), Some("2026-06-19")), "overdue");
        assert_eq!(bucket(Some("2026-06-22"), Some("2026-06-20")), "soon");
        assert_eq!(bucket(Some("2026-07-22"), Some("2026-06-20")), "scheduled");
        assert_eq!(bucket(Some("2026-07-22"), None), "open");
    }

    #[test]
    fn recent_activity_compares_instants_not_text() {
        let conn = brain_schema::open_in_memory().unwrap();
        // One hour from now, written with an offset that makes its text look past;
        // and one hour ago, written so that it looks like the future.
        let (future, past): (String, String) = conn
            .query_row(
                "SELECT strftime('%Y-%m-%dT%H:%M:%S', 'now', '+1 hour', '-12 hours') || '-12:00',
                        strftime('%Y-%m-%dT%H:%M:%S', 'now', '-1 hour', '+14 hours') || '+14:00'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        conn.execute_batch(&format!(
            "INSERT INTO people (id, full_name) VALUES ('p1', 'Maya Chen');
             INSERT INTO interactions (id, kind, occurred_at) VALUES
               ('future', 'meeting', '{future}'),
               ('past', 'meeting', '{past}'),
               ('older', 'meeting', '2026-01-01T10:00:00Z');
             INSERT INTO interaction_participants (id, interaction_id, person_id)
               SELECT id, id, 'p1' FROM interactions;"
        ))
        .unwrap();
        let recent = recent_interactions(&conn, 5).unwrap();
        let ids: Vec<&str> = recent.iter().map(|r| r["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["past", "older"]);

        let relationships = relationship_context(&conn, 5).unwrap();
        assert_eq!(relationships.len(), 1);
        assert_eq!(relationships[0]["lastInteractionAt"], past);
    }
}
