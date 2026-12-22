//! Reporting and automation commands:
//! - `brain today` / `brain report daily`
//! - `brain calendar`
//! - `brain tasks plan-day`
//! - `brain changes`
//! - `brain import-context`
//!
//! These mirror the app's `reports/` endpoints so daily automations produce
//! the same structured context from the terminal as the Today surface shows.

mod calendar;
mod today;

use std::collections::HashMap;

use rusqlite::{params, Connection};
use serde_json::{json, Value};

use crate::commands::add::text::squish as compact_text;
use crate::error::CliError;
use crate::output::print_json;

pub use calendar::{
    calendar, calendar_value, list_calendars as calendar_list_calendars, read_calendar_settings,
    CalendarArgs, CalendarSource,
};
pub use today::{changes, daily_brief_value, import_context, plan_day, report_daily, today_brief};

pub(super) const INTERACTION_EXCERPT_CHARS: usize = 900;

/// Soon cutoff = local today + `days`, computed by SQLite to avoid date math here.
pub(super) fn soon_cutoff(conn: &Connection, days: i64) -> Result<String, CliError> {
    Ok(conn.query_row(
        "SELECT date('now', 'localtime', ?1)",
        params![format!("+{days} days")],
        |row| row.get(0),
    )?)
}

/// SQL for the instant (Julian day) a stored event date refers to. A date without
/// a time means local midnight; one SQLite cannot parse counts as its date.
pub(super) fn event_instant_sql(expr: &str) -> String {
    format!(
        "CASE WHEN length({expr}) = 10 OR julianday({expr}) IS NULL
              THEN julianday(substr({expr}, 1, 10), 'utc')
              ELSE julianday({expr})
         END"
    )
}

pub(super) fn clip_text(value: Option<String>, limit: usize) -> Option<String> {
    let compact = compact_text(value.as_deref()?);
    if compact.is_empty() {
        return None;
    }
    if compact.chars().count() <= limit {
        return Some(compact);
    }
    let mut clipped = compact
        .chars()
        .take(limit.saturating_sub(1))
        .collect::<String>();
    clipped = clipped.trim_end().to_string();
    clipped.push('…');
    Some(clipped)
}

pub(super) fn interaction_excerpts_batch(
    conn: &Connection,
    interaction_ids: &[&str],
) -> Result<HashMap<String, Vec<String>>, CliError> {
    let mut map: HashMap<String, Vec<String>> = HashMap::new();
    if interaction_ids.is_empty() {
        return Ok(map);
    }
    let ids_json = serde_json::to_string(interaction_ids)?;
    let mut stmt = conn.prepare(
        "SELECT record_id, text FROM content_chunks
         WHERE record_type = 'interaction'
           AND record_id IN (SELECT value FROM json_each(?1))
         ORDER BY record_id ASC, chunk_index ASC",
    )?;
    let rows = stmt.query_map(params![ids_json], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    for row in rows {
        let (record_id, text) = row?;
        let entry = map.entry(record_id).or_default();
        if entry.len() < 2 {
            entry.push(text);
        }
    }
    Ok(map)
}

pub(super) fn interaction_participants_batch(
    conn: &Connection,
    interaction_ids: &[&str],
) -> Result<HashMap<String, Vec<Value>>, CliError> {
    let mut map: HashMap<String, Vec<Value>> = HashMap::new();
    if interaction_ids.is_empty() {
        return Ok(map);
    }
    let ids_json = serde_json::to_string(interaction_ids)?;
    let mut stmt = conn.prepare(
        "SELECT ip.interaction_id,
                ip.person_id,
                COALESCE(p.full_name, ip.display_name, ip.handle, 'Unknown participant') AS name,
                ip.role,
                ip.handle
         FROM interaction_participants ip
         LEFT JOIN people p ON p.id = ip.person_id
         WHERE ip.interaction_id IN (SELECT value FROM json_each(?1))
         ORDER BY ip.interaction_id ASC, ip.created_at ASC",
    )?;
    let rows = stmt.query_map(params![ids_json], |row| {
        Ok((
            row.get::<_, String>(0)?,
            json!({
                "id": row.get::<_, Option<String>>(1)?,
                "name": row.get::<_, String>(2)?,
                "role": row.get::<_, Option<String>>(3)?,
                "handle": row.get::<_, Option<String>>(4)?,
            }),
        ))
    })?;
    for row in rows {
        let (interaction_id, participant) = row?;
        let entry = map.entry(interaction_id).or_default();
        if entry.len() < 8 {
            entry.push(participant);
        }
    }
    Ok(map)
}

pub(super) fn interaction_excerpt(
    conn: &Connection,
    interaction_id: &str,
    body_preview: Option<String>,
) -> Result<Option<String>, CliError> {
    let mut stmt = conn.prepare(
        "SELECT text FROM content_chunks
         WHERE record_type = 'interaction' AND record_id = ?1
         ORDER BY chunk_index ASC LIMIT 2",
    )?;
    let chunks = stmt
        .query_map(params![interaction_id], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);
    let text = if chunks.is_empty() {
        body_preview
    } else {
        Some(chunks.join("\n\n"))
    };
    Ok(clip_text(text, INTERACTION_EXCERPT_CHARS))
}

pub(super) fn interaction_participants(
    conn: &Connection,
    interaction_id: &str,
) -> Result<Vec<Value>, CliError> {
    let mut stmt = conn.prepare(
        "SELECT ip.person_id,
                COALESCE(p.full_name, ip.display_name, ip.handle, 'Unknown participant') AS name,
                ip.role,
                ip.handle
         FROM interaction_participants ip
         LEFT JOIN people p ON p.id = ip.person_id
         WHERE ip.interaction_id = ?1
         ORDER BY ip.created_at ASC
         LIMIT 8",
    )?;
    let rows = stmt.query_map(params![interaction_id], |row| {
        Ok(json!({
            "id": row.get::<_, Option<String>>(0)?,
            "name": row.get::<_, String>(1)?,
            "role": row.get::<_, Option<String>>(2)?,
            "handle": row.get::<_, Option<String>>(3)?,
        }))
    })?;
    rows.collect::<rusqlite::Result<_>>()
        .map_err(CliError::from)
}

/// Emit a report payload either as compact JSON (stdout data) or pretty-printed
/// JSON for human inspection.
pub(super) fn emit(json: bool, value: &Value) -> Result<(), CliError> {
    if json {
        return print_json(value);
    }
    println!("{}", serde_json::to_string_pretty(value)?);
    Ok(())
}
