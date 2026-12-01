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

use rusqlite::{params, Connection};
use serde_json::{json, Value};

use crate::error::CliError;
use crate::output::print_json;

pub use calendar::{
    calendar, calendar_value, list_calendars as calendar_list_calendars, CalendarArgs,
    CalendarSource,
};
pub use today::{changes, daily_brief_value, import_context, plan_day, report_daily, today_brief};

pub(super) const INTERACTION_EXCERPT_CHARS: usize = 900;

/// Soon cutoff = today + `days`, computed by SQLite to avoid date math here.
pub(super) fn soon_cutoff(conn: &Connection, days: i64) -> Result<String, CliError> {
    Ok(conn.query_row(
        "SELECT date('now', ?1)",
        params![format!("+{days} days")],
        |row| row.get(0),
    )?)
}

pub(super) fn compact_text(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(super) fn clip_text(value: Option<String>, limit: usize) -> Option<String> {
    let compact = compact_text(value.as_deref()?);
    if compact.is_empty() {
        return None;
    }
    if compact.len() <= limit {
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
