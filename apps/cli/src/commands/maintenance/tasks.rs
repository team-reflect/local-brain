//! Task backlog maintenance commands:
//! - `brain maintenance stale-tasks`
//! - `brain maintenance index-tasks`

use rusqlite::{params, params_from_iter, types::Value as SqlValue, Connection};
use serde_json::{json, Value};

use super::round1;
use crate::commands::add::{delete_record_chunks_and_vectors, insert_chunks, task_chunk_body};
use crate::commands::{now_iso, ACTIVE_TASK_STATUSES_SQL};
use crate::error::CliError;
use crate::id::new_id;
use crate::output::print_json;
use crate::text::chunk_text;

pub struct StaleTasksArgs<'a> {
    pub older_than_days: u32,
    pub include_with_due: bool,
    pub project: Option<&'a str>,
    pub archive: bool,
    pub reason: Option<&'a str>,
    pub dry_run: bool,
}

/// List (and optionally archive with provenance) open tasks that have not been
/// updated within `older_than_days`. Unless `include_with_due` is set, tasks with a
/// due date, or scheduled for later than that cutoff, are left out.
pub fn stale_tasks(
    conn: &mut Connection,
    json_output: bool,
    args: StaleTasksArgs<'_>,
) -> Result<(), CliError> {
    let modifier = format!("-{} days", args.older_than_days);
    let mut sql = format!(
        "SELECT t.id, t.title, t.status, t.due_at, t.updated_at,
                t.project_id, p.name AS project_name,
                julianday('now') - julianday(t.updated_at) AS days_stale,
                t.description
         FROM tasks t
         LEFT JOIN projects p ON p.id = t.project_id
         WHERE t.archived_at IS NULL
           AND t.status IN {ACTIVE_TASK_STATUSES_SQL}
           AND t.updated_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?1)",
    );
    let mut query_params: Vec<SqlValue> = vec![SqlValue::from(modifier)];
    if !args.include_with_due {
        sql.push_str(
            " AND t.due_at IS NULL
              AND (t.scheduled_for IS NULL
                   OR substr(t.scheduled_for, 1, 10) < date('now', 'localtime', ?1))",
        );
    }
    if let Some(project) = args.project.map(str::trim).filter(|p| !p.is_empty()) {
        sql.push_str(" AND (t.project_id = ?2 OR lower(COALESCE(p.name, '')) = lower(?2))");
        query_params.push(SqlValue::from(project.to_string()));
    }
    sql.push_str(" ORDER BY t.updated_at ASC, t.id ASC");

    struct StaleRow {
        id: String,
        title: String,
        status: String,
        due_at: Option<String>,
        updated_at: String,
        project_id: Option<String>,
        project_name: Option<String>,
        days_stale: f64,
        description: Option<String>,
    }

    let rows: Vec<StaleRow> = {
        let mut stmt = conn.prepare(&sql)?;
        let iter = stmt.query_map(params_from_iter(query_params), |row| {
            Ok(StaleRow {
                id: row.get(0)?,
                title: row.get(1)?,
                status: row.get(2)?,
                due_at: row.get(3)?,
                updated_at: row.get(4)?,
                project_id: row.get(5)?,
                project_name: row.get(6)?,
                days_stale: row.get::<_, Option<f64>>(7)?.unwrap_or(0.0).max(0.0),
                description: row.get(8)?,
            })
        })?;
        iter.collect::<rusqlite::Result<Vec<_>>>()?
    };

    let reason = args
        .reason
        .map(str::trim)
        .filter(|r| !r.is_empty())
        .map(ToOwned::to_owned);
    let mut archived_count = 0usize;
    if args.archive && !args.dry_run && !rows.is_empty() {
        let tx = conn.transaction()?;
        let now = now_iso(&tx)?;
        let prov_meta = json!({
            "reason": reason.as_deref().unwrap_or("stale task maintenance"),
            "olderThanDays": args.older_than_days,
        })
        .to_string();
        for row in &rows {
            let updated_description = match (&row.description, &reason) {
                (Some(desc), Some(r)) if !desc.trim().is_empty() => {
                    Some(format!("{}\n\n[Archived: {r}]", desc.trim_end()))
                }
                (_, Some(r)) => Some(format!("[Archived: {r}]")),
                (existing, None) => existing.clone(),
            };
            archived_count += tx.execute(
                "UPDATE tasks
                 SET status = 'cancelled',
                     description = ?2,
                     archived_at = ?3,
                     updated_at = ?3
                 WHERE id = ?1",
                params![row.id, updated_description, &now],
            )?;
            tx.execute(
                "INSERT INTO record_provenance
                   (id, record_type, record_id, provenance_kind, metadata_json, imported_at)
                 VALUES (?1, 'task', ?2, 'archived', ?3, ?4)",
                params![new_id(), row.id, &prov_meta, &now],
            )?;
            delete_record_chunks_and_vectors(&tx, "task", &row.id, true)?;
        }
        tx.commit()?;
    }

    let task_values: Vec<Value> = rows
        .iter()
        .map(|row| {
            json!({
                "id": row.id,
                "title": row.title,
                "status": if args.archive && !args.dry_run { "cancelled" } else { row.status.as_str() },
                "dueAt": row.due_at,
                "updatedAt": row.updated_at,
                "daysStale": round1(row.days_stale),
                "projectId": row.project_id,
                "projectName": row.project_name,
            })
        })
        .collect();

    let report = json!({
        "olderThanDays": args.older_than_days,
        "includeWithDue": args.include_with_due,
        "project": args.project,
        "archive": args.archive,
        "dryRun": args.dry_run,
        "reason": reason,
        "count": task_values.len(),
        "archivedCount": archived_count,
        "tasks": task_values,
    });
    if json_output {
        print_json(&report)
    } else {
        if task_values.is_empty() {
            println!("(no stale tasks)");
        } else {
            for row in &rows {
                println!(
                    "{}\t{}d\t{}\t{}",
                    row.id,
                    row.days_stale.round() as i64,
                    row.status,
                    row.title
                );
            }
            if args.archive {
                let verb = if args.dry_run {
                    "would archive"
                } else {
                    "archived"
                };
                println!(
                    "{verb} {} stale task(s)",
                    if args.dry_run {
                        rows.len()
                    } else {
                        archived_count
                    }
                );
            }
        }
        Ok(())
    }
}

/// Backfill `content_chunks` for active tasks that do not yet have search
/// chunks.
pub fn index_tasks(
    conn: &mut Connection,
    json_output: bool,
    dry_run: bool,
) -> Result<(), CliError> {
    let missing: Vec<(String, String, Option<String>)> = {
        let mut stmt = conn.prepare(
            "SELECT t.id, t.title, t.description
             FROM tasks t
             WHERE t.archived_at IS NULL
               AND NOT EXISTS (
                 SELECT 1 FROM content_chunks cc
                 WHERE cc.record_type = 'task' AND cc.record_id = t.id
               )
             ORDER BY t.created_at ASC, t.id ASC",
        )?;
        let iter = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
        iter.collect::<rusqlite::Result<Vec<_>>>()?
    };

    let mut indexed_tasks = 0usize;
    let mut chunks_created = 0usize;

    if dry_run {
        for (_id, title, description) in &missing {
            let body = task_chunk_body(title, description.as_deref());
            let count = chunk_text(&body).len();
            if count > 0 {
                indexed_tasks += 1;
                chunks_created += count;
            }
        }
    } else if !missing.is_empty() {
        let tx = conn.transaction()?;
        for (id, title, description) in &missing {
            let body = task_chunk_body(title, description.as_deref());
            if body.is_empty() {
                continue;
            }
            let count = insert_chunks(&tx, "task", id, &body)?;
            if count > 0 {
                indexed_tasks += 1;
                chunks_created += count;
            }
        }
        tx.commit()?;
    }

    let report = json!({
        "dryRun": dry_run,
        "indexedTasks": indexed_tasks,
        "chunksCreated": chunks_created,
    });
    if json_output {
        print_json(&report)
    } else {
        let mode = if dry_run { "dry-run" } else { "applied" };
        println!("index-tasks ({mode}): {indexed_tasks} task(s), {chunks_created} chunk(s)");
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stale_tasks_filters_and_archives_with_provenance() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        let old_id = new_id();
        let due_id = new_id();
        let fresh_id = new_id();
        conn.execute(
            "INSERT INTO tasks (id, title, status, updated_at)
             VALUES (?1, 'Old undated', 'open', '2025-01-01T00:00:00.000Z')",
            params![old_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO tasks (id, title, status, due_at, updated_at)
             VALUES (?1, 'Old with due', 'open', '2026-12-31', '2025-01-01T00:00:00.000Z')",
            params![due_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO tasks (id, title, status) VALUES (?1, 'Fresh task', 'open')",
            params![fresh_id],
        )
        .unwrap();

        stale_tasks(
            &mut conn,
            true,
            StaleTasksArgs {
                older_than_days: 30,
                include_with_due: false,
                project: None,
                archive: true,
                reason: Some("backlog cleanup"),
                dry_run: false,
            },
        )
        .unwrap();

        let (status, archived_at, desc): (String, Option<String>, Option<String>) = conn
            .query_row(
                "SELECT status, archived_at, description FROM tasks WHERE id = ?1",
                params![old_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(status, "cancelled");
        assert!(archived_at.is_some());
        assert!(desc.unwrap().contains("backlog cleanup"));

        let due_status: String = conn
            .query_row(
                "SELECT status FROM tasks WHERE id = ?1",
                params![due_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(due_status, "open");
    }

    #[test]
    fn stale_tasks_leave_work_scheduled_ahead_alone() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        conn.execute_batch(
            "INSERT INTO tasks (id, title, scheduled_for, updated_at) VALUES
               ('future', 'Renew passport', '2099-03-01', '2025-01-01T00:00:00.000Z'),
               ('recent', 'Call Ann', date('now', '-5 days'), '2025-01-01T00:00:00.000Z'),
               ('past', 'Old errand', '2025-02-01T09:00:00Z', '2025-01-01T00:00:00.000Z');",
        )
        .unwrap();
        let health = super::super::health::health_value(&conn, None).unwrap();
        assert_eq!(health["staleTasks30d"], 1);
        stale_tasks(
            &mut conn,
            true,
            StaleTasksArgs {
                older_than_days: 30,
                include_with_due: false,
                project: None,
                archive: true,
                reason: None,
                dry_run: false,
            },
        )
        .unwrap();
        let mut stmt = conn
            .prepare("SELECT id FROM tasks WHERE archived_at IS NOT NULL")
            .unwrap();
        let archived: Vec<String> = stmt
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(archived, ["past"]);
    }
}
