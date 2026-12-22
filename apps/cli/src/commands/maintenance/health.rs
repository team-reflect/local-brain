//! Database health metrics, source freshness classification, and compact
//! today-brief health summaries (`brain maintenance health`).

use std::path::Path;

use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};

use super::{db_file_bytes, round1};
use crate::commands::report::read_calendar_settings;
use crate::error::CliError;
use crate::output::print_json;

/// Policy table: non-recurring / internal source slugs that should never
/// trigger `staleSources` alerts even when no new records have arrived recently.
const NON_RECURRING_SOURCE_SLUGS: &[&str] = &[
    "manual",
    "agent",
    "file",
    "ai_extraction",
    "public_web",
    "daily_review",
    "daily_import_review",
    "google_drive",
    "apple_calendar",
];

fn is_non_recurring_source_slug(slug: &str) -> bool {
    NON_RECURRING_SOURCE_SLUGS.contains(&slug)
}

/// A recurring source quieter than this is stale.
const STALE_SOURCE_DAYS: f64 = 2.0;

/// A source silent for longer than this is abandoned rather than behind. Keep in
/// step with `ACTIVE_SOURCE_WINDOW_DAYS` in core's `domains/maintenance/health.ts`.
const ACTIVE_SOURCE_WINDOW_DAYS: f64 = 90.0;

struct RawSourceRow {
    slug: String,
    count: i64,
    latest_at: Option<String>,
    days_stale: Option<f64>,
}

/// Per-source volume and freshness. A record dated in the future (an upcoming
/// event) says nothing about how fresh the source is, so its last import counts
/// instead, as in core.
fn load_source_health(conn: &Connection) -> Result<Vec<Value>, CliError> {
    let raw_sources: Vec<RawSourceRow> = {
        let mut stmt = conn.prepare(
            "WITH source_latest AS (
               SELECT s.slug,
                      COUNT(*) AS cnt,
                      MAX(COALESCE(
                        CASE WHEN ei.entity_type = 'interaction' THEN
                          CASE WHEN julianday(i.occurred_at) > julianday('now')
                               THEN i.updated_at
                               ELSE COALESCE(i.occurred_at, i.created_at) END
                        END,
                        CASE WHEN ei.entity_type = 'document' THEN
                          CASE WHEN julianday(COALESCE(d.occurred_at, d.authored_at)) > julianday('now')
                               THEN d.updated_at
                               ELSE COALESCE(d.occurred_at, d.authored_at, d.created_at) END
                        END,
                        ei.created_at
                      )) AS latest_at
               FROM external_identities ei
               JOIN sources s ON s.id = ei.source_id
               LEFT JOIN interactions i ON ei.entity_type = 'interaction' AND i.id = ei.entity_id
               LEFT JOIN documents d ON ei.entity_type = 'document' AND d.id = ei.entity_id
               WHERE (ei.entity_type != 'interaction' OR (i.id IS NOT NULL AND i.archived_at IS NULL))
                 AND (ei.entity_type != 'document' OR (d.id IS NOT NULL AND d.archived_at IS NULL))
               GROUP BY s.slug
             )
             SELECT slug,
                    cnt,
                    latest_at,
                    julianday('now') - julianday(latest_at) AS days_stale
             FROM source_latest
             ORDER BY latest_at DESC, slug ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            let raw_days: Option<f64> = row.get(3)?;
            Ok(RawSourceRow {
                slug: row.get(0)?,
                count: row.get(1)?,
                latest_at: row.get(2)?,
                days_stale: raw_days.map(|d| round1(d.max(0.0))),
            })
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };

    Ok(raw_sources
        .iter()
        .map(|row| {
            let active = !is_non_recurring_source_slug(&row.slug);
            json!({
                "slug": row.slug,
                "count": row.count,
                "latestAt": row.latest_at,
                "daysStale": row.days_stale,
                "active": active,
            })
        })
        .collect())
}

/// Filter recurring sources that are behind: quiet for more than two days, but seen
/// within the active window.
fn stale_sources_summary(sources: &[Value]) -> Vec<Value> {
    sources
        .iter()
        .filter(|src| {
            let is_active = src["active"].as_bool().unwrap_or(false);
            let days_stale = src["daysStale"].as_f64().unwrap_or(0.0);
            is_active && days_stale > STALE_SOURCE_DAYS && days_stale <= ACTIVE_SOURCE_WINDOW_DAYS
        })
        .cloned()
        .collect()
}

/// Compute comprehensive DB health metrics. Shared by `brain maintenance health`,
/// `brain today`, `brain report daily`, and `brain mcp`.
pub fn health_value(conn: &Connection, db_path: Option<&Path>) -> Result<Value, CliError> {
    let db_bytes = db_file_bytes(conn, db_path)?;
    let count =
        |sql: &str| -> Result<i64, CliError> { Ok(conn.query_row(sql, [], |row| row.get(0))?) };

    let total_chunks_i64 = count("SELECT COUNT(*) FROM content_chunks")?;
    let counts = json!({
        "people": count("SELECT COUNT(*) FROM people WHERE archived_at IS NULL")?,
        "organizations": count("SELECT COUNT(*) FROM organizations WHERE archived_at IS NULL")?,
        "projects": count("SELECT COUNT(*) FROM projects WHERE archived_at IS NULL")?,
        "tasks": count("SELECT COUNT(*) FROM tasks WHERE archived_at IS NULL")?,
        "openTasks": count(
            "SELECT COUNT(*) FROM tasks
             WHERE archived_at IS NULL AND status IN ('open', 'in_progress', 'waiting', 'blocked')"
        )?,
        "documents": count("SELECT COUNT(*) FROM documents WHERE archived_at IS NULL")?,
        "interactions": count("SELECT COUNT(*) FROM interactions WHERE archived_at IS NULL")?,
        "aiNotes": count("SELECT COUNT(*) FROM ai_notes")?,
        "memories": count("SELECT COUNT(*) FROM memories WHERE archived_at IS NULL")?,
        "extractedFacts": count("SELECT COUNT(*) FROM extracted_facts WHERE archived_at IS NULL")?,
        "assets": count("SELECT COUNT(*) FROM assets WHERE archived_at IS NULL")?,
        "contentChunks": total_chunks_i64,
    });

    let live_calendar_enabled = read_calendar_settings(conn).enabled;
    let sources = load_source_health(conn)?;

    let total_chunks = total_chunks_i64.max(0) as u64;
    let embedded_chunks = count(
        "SELECT COUNT(DISTINCT cc.id)
         FROM content_chunks cc
         JOIN chunk_embeddings ce
           ON ce.chunk_id = cc.id
          AND (cc.content_hash IS NULL OR ce.content_hash = cc.content_hash)",
    )?
    .max(0) as u64;
    let unembedded_chunks = total_chunks.saturating_sub(embedded_chunks);
    let coverage_pct = if total_chunks == 0 {
        100.0
    } else {
        round1((embedded_chunks as f64 / total_chunks as f64) * 100.0)
    };

    let duplicate_ai_notes = count(
        "SELECT COALESCE(SUM(cnt - 1), 0) FROM (
           SELECT COUNT(*) AS cnt
           FROM ai_notes
           GROUP BY COALESCE(interaction_id, ''),
                    COALESCE(document_id, ''),
                    COALESCE(subject_type, ''),
                    COALESCE(subject_id, ''),
                    kind,
                    COALESCE(trim(title), ''),
                    content
           HAVING COUNT(*) > 1
         )",
    )?;

    let stale_tasks_30d = count(
        "SELECT COUNT(*)
         FROM tasks
         WHERE archived_at IS NULL
           AND status IN ('open', 'in_progress', 'waiting', 'blocked')
           AND due_at IS NULL
           AND (scheduled_for IS NULL
                OR substr(scheduled_for, 1, 10) < date('now', 'localtime', '-30 days'))
           AND updated_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days')",
    )?;

    let unresolved_participants = count(
        "SELECT COUNT(*)
         FROM interaction_participants ip
         JOIN interactions i ON i.id = ip.interaction_id
         WHERE ip.person_id IS NULL AND i.archived_at IS NULL",
    )?;

    let latest_daily_brief_at: Option<String> = conn
        .query_row(
            "SELECT MAX(COALESCE(generated_at, created_at))
             FROM ai_notes
             WHERE kind = 'daily_brief'",
            [],
            |row| row.get(0),
        )
        .optional()?
        .flatten();

    Ok(json!({
        "dbBytes": db_bytes,
        "counts": counts,
        "sources": sources,
        "liveCalendarEnabled": live_calendar_enabled,
        "embeddings": {
            "totalChunks": total_chunks,
            "embeddedChunks": embedded_chunks,
            "unembeddedChunks": unembedded_chunks,
            "coveragePct": coverage_pct,
        },
        "duplicateAiNotes": duplicate_ai_notes,
        "staleTasks30d": stale_tasks_30d,
        "unresolvedParticipants": unresolved_participants,
        "latestDailyBriefAt": latest_daily_brief_at,
    }))
}

/// Compact health summary embedded in `brain today` / `brain report daily`.
pub fn health_summary_for_today(
    conn: &Connection,
    db_path: Option<&Path>,
) -> Result<Value, CliError> {
    let full = health_value(conn, db_path)?;
    let stale_sources =
        stale_sources_summary(full["sources"].as_array().map(Vec::as_slice).unwrap_or(&[]));
    Ok(json!({
        "staleSources": stale_sources,
        "staleSourceCount": stale_sources.len(),
        "unembeddedChunks": full["embeddings"]["unembeddedChunks"],
        "embeddingCoveragePct": full["embeddings"]["coveragePct"],
        "staleTasks30d": full["staleTasks30d"],
        "duplicateAiNotes": full["duplicateAiNotes"],
        "unresolvedParticipants": full["unresolvedParticipants"],
    }))
}

/// CLI entrypoint for `brain maintenance health`.
pub fn health(
    conn: &Connection,
    db_path: Option<&Path>,
    json_output: bool,
) -> Result<(), CliError> {
    let value = health_value(conn, db_path)?;
    if json_output {
        print_json(&value)
    } else {
        println!("{}", serde_json::to_string_pretty(&value)?);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn health_reports_expected_fields_on_empty_and_populated_db() {
        let conn = brain_schema::open_in_memory().unwrap();
        let h = health_value(&conn, None).unwrap();
        assert_eq!(h["embeddings"]["totalChunks"], 0);
        assert_eq!(h["embeddings"]["coveragePct"], 100.0);
        assert_eq!(h["duplicateAiNotes"], 0);
        assert_eq!(h["staleTasks30d"], 0);
        assert_eq!(h["unresolvedParticipants"], 0);
        assert!(h["latestDailyBriefAt"].is_null());
    }

    #[test]
    fn stale_sources_ignore_future_dates_and_abandoned_sources() {
        let conn = brain_schema::open_in_memory().unwrap();
        // Days since each source was last heard from: the calendar and drive hold a
        // record dated ahead, so only their last import counts.
        conn.execute_batch(
            "INSERT INTO interactions (id, title, occurred_at, updated_at) VALUES
               ('cal', 'Summit', '2099-03-01T00:00:00Z',
                strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-82 days')),
               ('zoom', 'Old call', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-400 days'), '2020-01-01');
             INSERT INTO documents (id, title, occurred_at, updated_at) VALUES
               ('doc', 'Plan', '2099-03-01T00:00:00Z',
                strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-10 days'));
             INSERT INTO external_identities (id, entity_type, entity_id, source_id, external_id)
             VALUES ('e1', 'interaction', 'cal', 'source_google_calendar', '1'),
                    ('e2', 'interaction', 'zoom', 'source_zoom', '1'),
                    ('e3', 'document', 'doc', 'source_granola', '1');",
        )
        .unwrap();
        let today = health_summary_for_today(&conn, None).unwrap();
        let stale: Vec<(&str, f64)> = today["staleSources"]
            .as_array()
            .unwrap()
            .iter()
            .map(|source| {
                (
                    source["slug"].as_str().unwrap(),
                    source["daysStale"].as_f64().unwrap(),
                )
            })
            .collect();
        assert_eq!(stale, [("granola", 10.0), ("google_calendar", 82.0)]);
    }
}
