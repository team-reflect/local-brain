//! Reporting/automation commands: `brain today`, `brain report daily`,
//! `brain tasks plan-day`, `brain changes`.
//! These mirror the app's `reports/` endpoints so a daily automation produces
//! the same structured context from the terminal as the Today surface shows.

use std::collections::HashMap;
use std::path::Path;

use rusqlite::{params, params_from_iter, types::Value as SqlValue, Connection, OptionalExtension};
use serde_json::{json, Value};

use super::add::get_daily_brief_value;
use super::maintenance::health_summary_for_today;
use super::{now_iso, to_like_pattern_lower, today};
use crate::error::CliError;
use crate::output::print_json;

const INTERACTION_EXCERPT_CHARS: usize = 900;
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
    let mut stmt = conn.prepare(
        "SELECT id, title, status, due_at, scheduled_for, priority, project_id
         FROM tasks
         WHERE archived_at IS NULL AND status IN ('open','in_progress','waiting','blocked')
         ORDER BY due_at ASC",
    )?;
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

/// Load all task assignees (role='assignee') in one query, keyed by task_id.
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
/// a soon window. Mirrors core `bucketFor`: a task scheduled for a future day is
/// `scheduled` (ranked with `soon`), not generic `open`.
fn bucket_for(task: &TaskRow, today: &str, soon_cutoff: &str) -> &'static str {
    if let Some(due) = &task.due_at {
        let due = &due[..due.len().min(10)];
        if due < today {
            return "overdue";
        }
        if due == today {
            return "today";
        }
        if due <= soon_cutoff {
            return "soon";
        }
    }
    if let Some(sched) = &task.scheduled_for {
        let sched = &sched[..sched.len().min(10)];
        if sched <= today {
            return "today";
        }
        return "scheduled";
    }
    "open"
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

/// Soon cutoff = today + `days`, computed by SQLite to avoid date math here.
fn soon_cutoff(conn: &Connection, days: i64) -> Result<String, CliError> {
    Ok(conn.query_row(
        "SELECT date('now', ?1)",
        params![format!("+{days} days")],
        |row| row.get(0),
    )?)
}

fn compact_text(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn clip_text(value: Option<String>, limit: usize) -> Option<String> {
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

fn interaction_excerpt(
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

fn interaction_participants(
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

fn recent_interactions(conn: &Connection, limit: i64) -> Result<Vec<Value>, CliError> {
    let mut stmt = conn.prepare(
        "SELECT id, title, kind, occurred_at, summary, substr(body_text, 1, 1200)
         FROM interactions
         WHERE archived_at IS NULL
           AND COALESCE(occurred_at, created_at) <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         ORDER BY COALESCE(occurred_at, created_at) DESC, updated_at DESC
         LIMIT ?1",
    )?;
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

    let mut interactions = Vec::with_capacity(rows.len());
    for row in rows {
        let excerpt = interaction_excerpt(conn, &row.id, row.body_preview)?;
        let source = interaction_source(conn, &row.id)?;
        let participants = interaction_participants(conn, &row.id)?;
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

fn inclusive_date_upper_bound(value: &str) -> String {
    if value.len() == 10
        && value.as_bytes().get(4) == Some(&b'-')
        && value.as_bytes().get(7) == Some(&b'-')
    {
        format!("{value}T23:59:59.999Z")
    } else {
        value.to_string()
    }
}

fn normalized_calendar_dedupe_key(
    occurred_at: Option<&str>,
    title: Option<&str>,
) -> Option<(String, String)> {
    let occurred = occurred_at?.trim();
    if occurred.is_empty() {
        return None;
    }
    let time_key: String = occurred.chars().take(16).collect();
    let raw_title = title?.trim().to_lowercase();
    let stripped = raw_title
        .strip_prefix("calendar:")
        .map(str::trim)
        .unwrap_or(raw_title.as_str());
    let collapsed = stripped.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    Some((time_key, collapsed))
}

fn calendar_event_richness(event: &Value) -> usize {
    let mut score = 0usize;
    if !event["eventDetails"].is_null() || event["eventSubtype"].as_str().is_some() {
        score += 10;
    }
    if !event["booking"].is_null() || event["confirmationCode"].as_str().is_some() {
        score += 10;
    }
    if !event["lodgingStay"].is_null() {
        score += 10;
    }
    if event["flightSegments"]
        .as_array()
        .is_some_and(|a| !a.is_empty())
    {
        score += 10;
    }
    if event["location"]
        .as_str()
        .is_some_and(|s| !s.trim().is_empty())
    {
        score += 3;
    }
    if event["endedAt"]
        .as_str()
        .is_some_and(|s| !s.trim().is_empty())
    {
        score += 2;
    }
    if event["summary"]
        .as_str()
        .is_some_and(|s| !s.trim().is_empty())
    {
        score += 2;
    }
    if event["excerpt"]
        .as_str()
        .is_some_and(|s| !s.trim().is_empty())
    {
        score += 2;
    }
    if event["participants"]
        .as_array()
        .is_some_and(|a| !a.is_empty())
    {
        score += 2;
    }
    if event["originalUrl"]
        .as_str()
        .is_some_and(|s| !s.trim().is_empty())
    {
        score += 1;
    }
    score
}

fn has_calendar_title_prefix(title: Option<&str>) -> bool {
    title
        .map(|t| t.trim().to_lowercase().starts_with("calendar:"))
        .unwrap_or(false)
}

/// Deduplicate overlapping calendar events sharing the same normalized
/// `(occurred_at[..16], strip_prefix("calendar:", lower(title)))` key, keeping
/// the richer (and on tie, newer) row while preserving chronological order.
fn dedupe_calendar_events(candidates: Vec<(Value, String)>, limit: usize) -> Vec<Value> {
    struct Winner {
        index: usize,
        richness: usize,
        updated_at: String,
        clean_title: bool,
        value: Value,
    }

    let mut winners: Vec<Option<Winner>> = Vec::with_capacity(candidates.len());
    let mut by_key: HashMap<(String, String), usize> = HashMap::new();

    for (value, updated_at) in candidates {
        let key =
            normalized_calendar_dedupe_key(value["occurredAt"].as_str(), value["title"].as_str());
        let richness = calendar_event_richness(&value);
        let clean_title = !has_calendar_title_prefix(value["title"].as_str());
        if let Some(dedupe_key) = key {
            if let Some(&slot) = by_key.get(&dedupe_key) {
                if let Some(existing) = winners[slot].as_ref() {
                    let candidate_rank = (richness, updated_at.as_str(), clean_title);
                    let existing_rank = (
                        existing.richness,
                        existing.updated_at.as_str(),
                        existing.clean_title,
                    );
                    if candidate_rank > existing_rank {
                        winners[slot] = Some(Winner {
                            index: existing.index,
                            richness,
                            updated_at,
                            clean_title,
                            value,
                        });
                    }
                }
                continue;
            }
            let slot = winners.len();
            by_key.insert(dedupe_key, slot);
            winners.push(Some(Winner {
                index: slot,
                richness,
                updated_at,
                clean_title,
                value,
            }));
        } else {
            let slot = winners.len();
            winners.push(Some(Winner {
                index: slot,
                richness,
                updated_at,
                clean_title,
                value,
            }));
        }
    }

    let mut ordered: Vec<Winner> = winners.into_iter().flatten().collect();
    ordered.sort_by_key(|w| w.index);
    ordered.into_iter().take(limit).map(|w| w.value).collect()
}

fn upcoming_events(conn: &Connection, limit: i64) -> Result<Vec<Value>, CliError> {
    struct UpcomingRow {
        id: String,
        kind: String,
        title: Option<String>,
        occurred_at: Option<String>,
        ended_at: Option<String>,
        location: Option<String>,
        event_subtype: Option<String>,
        confirmation_code: Option<String>,
        updated_at: String,
    }

    let fetch_limit = limit.max(0).saturating_mul(3);
    let mut stmt = conn.prepare(
        "SELECT i.id,
                i.kind,
                i.title,
                i.occurred_at,
                i.ended_at,
                i.location,
                ied.subtype,
                ieb.confirmation_reference,
                i.updated_at
         FROM interactions i
         LEFT JOIN interaction_event_details ied ON ied.interaction_id = i.id
         LEFT JOIN interaction_event_bookings ieb ON ieb.interaction_id = i.id
         WHERE i.archived_at IS NULL
           AND i.kind IN ('event', 'meeting')
           AND i.occurred_at IS NOT NULL
           AND i.occurred_at >= date('now')
           AND i.occurred_at <= date('now', '+14 days') || 'T23:59:59.999Z'
         ORDER BY i.occurred_at ASC, i.id ASC
         LIMIT ?1",
    )?;
    let rows = stmt
        .query_map(params![fetch_limit], |row| {
            Ok(UpcomingRow {
                id: row.get(0)?,
                kind: row.get(1)?,
                title: row.get(2)?,
                occurred_at: row.get(3)?,
                ended_at: row.get(4)?,
                location: row.get(5)?,
                event_subtype: row.get(6)?,
                confirmation_code: row.get(7)?,
                updated_at: row.get(8)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);

    let mut candidates = Vec::with_capacity(rows.len());
    for row in rows {
        let participants = interaction_participants(conn, &row.id)?;
        candidates.push((
            json!({
                "id": row.id,
                "kind": row.kind,
                "title": row.title,
                "occurredAt": row.occurred_at,
                "endedAt": row.ended_at,
                "location": row.location,
                "participants": participants,
                "eventSubtype": row.event_subtype,
                "confirmationCode": row.confirmation_code,
            }),
            row.updated_at,
        ));
    }
    Ok(dedupe_calendar_events(candidates, limit.max(0) as usize))
}

#[derive(Default)]
pub struct CalendarArgs<'a> {
    pub after: Option<&'a str>,
    pub before: Option<&'a str>,
    pub limit: usize,
    pub query: Option<&'a str>,
}

fn event_lodging_stay(conn: &Connection, interaction_id: &str) -> Result<Option<Value>, CliError> {
    conn.query_row(
        "SELECT property_name, check_in_local_at, check_out_local_at, nights, room_count, arrival_notes
         FROM interaction_event_lodging_stays
         WHERE interaction_id = ?1",
        params![interaction_id],
        |row| {
            Ok(json!({
                "propertyName": row.get::<_, Option<String>>(0)?,
                "checkInLocalAt": row.get::<_, Option<String>>(1)?,
                "checkOutLocalAt": row.get::<_, Option<String>>(2)?,
                "nights": row.get::<_, Option<i64>>(3)?,
                "roomCount": row.get::<_, Option<i64>>(4)?,
                "arrivalNotes": row.get::<_, Option<String>>(5)?,
            }))
        },
    )
    .optional()
    .map_err(CliError::from)
}

fn event_flight_segments(conn: &Connection, interaction_id: &str) -> Result<Vec<Value>, CliError> {
    let mut stmt = conn.prepare(
        "SELECT segment_index, carrier_name, carrier_code, flight_number, service_class,
                origin_code, origin_name, destination_code, destination_name,
                departure_local_at, arrival_local_at, departure_at, arrival_at,
                duration_minutes, confirmation_reference
         FROM interaction_event_flight_segments
         WHERE interaction_id = ?1
         ORDER BY segment_index ASC",
    )?;
    let rows = stmt.query_map(params![interaction_id], |row| {
        Ok(json!({
            "segmentIndex": row.get::<_, i64>(0)?,
            "carrierName": row.get::<_, Option<String>>(1)?,
            "carrierCode": row.get::<_, Option<String>>(2)?,
            "flightNumber": row.get::<_, Option<String>>(3)?,
            "serviceClass": row.get::<_, Option<String>>(4)?,
            "originCode": row.get::<_, Option<String>>(5)?,
            "originName": row.get::<_, Option<String>>(6)?,
            "destinationCode": row.get::<_, Option<String>>(7)?,
            "destinationName": row.get::<_, Option<String>>(8)?,
            "departureLocalAt": row.get::<_, Option<String>>(9)?,
            "arrivalLocalAt": row.get::<_, Option<String>>(10)?,
            "departureAt": row.get::<_, Option<String>>(11)?,
            "arrivalAt": row.get::<_, Option<String>>(12)?,
            "durationMinutes": row.get::<_, Option<i64>>(13)?,
            "confirmationReference": row.get::<_, Option<String>>(14)?,
        }))
    })?;
    rows.collect::<rusqlite::Result<_>>()
        .map_err(CliError::from)
}

/// Chronological ascending calendar/events payload shared by `brain calendar`
/// and `brain_calendar` MCP.
pub fn calendar_value(conn: &Connection, args: CalendarArgs<'_>) -> Result<Value, CliError> {
    let after = match args.after.map(str::trim).filter(|s| !s.is_empty()) {
        Some(v) => v.to_string(),
        None => today(conn)?,
    };
    let before = match args.before.map(str::trim).filter(|s| !s.is_empty()) {
        Some(v) => v.to_string(),
        None => soon_cutoff(conn, 14)?,
    };
    let before_bound = inclusive_date_upper_bound(&before);
    let limit = if args.limit == 0 { 30 } else { args.limit };
    let query = args.query.map(str::trim).filter(|s| !s.is_empty());

    struct CalRow {
        id: String,
        kind: String,
        title: Option<String>,
        occurred_at: Option<String>,
        ended_at: Option<String>,
        location: Option<String>,
        original_url: Option<String>,
        summary: Option<String>,
        body_preview: Option<String>,
        details_subtype: Option<String>,
        details_status: Option<String>,
        details_start_local: Option<String>,
        details_start_tz: Option<String>,
        details_end_local: Option<String>,
        details_end_tz: Option<String>,
        details_is_all_day: Option<i64>,
        details_venue: Option<String>,
        details_address: Option<String>,
        details_provider: Option<String>,
        booking_type: Option<String>,
        booking_confirmation: Option<String>,
        booking_channel: Option<String>,
        booking_provider: Option<String>,
        booking_party_count: Option<i64>,
        booking_guest_count: Option<i64>,
        updated_at: String,
    }

    let mut sql = String::from(
        "SELECT i.id,
                i.kind,
                i.title,
                i.occurred_at,
                i.ended_at,
                i.location,
                i.original_url,
                i.summary,
                substr(i.body_text, 1, 1200),
                ied.subtype,
                ied.status,
                ied.start_local_at,
                ied.start_timezone,
                ied.end_local_at,
                ied.end_timezone,
                ied.is_all_day,
                ied.venue_name,
                ied.address,
                ied.provider_name,
                ieb.booking_type,
                ieb.confirmation_reference,
                ieb.booking_channel,
                ieb.provider_name,
                ieb.party_count,
                ieb.guest_count,
                i.updated_at
         FROM interactions i
         LEFT JOIN interaction_event_details ied ON ied.interaction_id = i.id
         LEFT JOIN interaction_event_bookings ieb ON ieb.interaction_id = i.id
         LEFT JOIN interaction_event_lodging_stays iel ON iel.interaction_id = i.id
         WHERE i.archived_at IS NULL
           AND i.kind IN ('event', 'meeting')
           AND i.occurred_at IS NOT NULL
           AND i.occurred_at >= ?
           AND i.occurred_at <= ?",
    );
    let mut query_params = vec![SqlValue::from(after.clone()), SqlValue::from(before_bound)];
    if let Some(like) = query.and_then(to_like_pattern_lower) {
        sql.push_str(
            " AND (
                lower(COALESCE(i.title, '')) LIKE ? ESCAPE '\\'
                OR lower(COALESCE(i.location, '')) LIKE ? ESCAPE '\\'
                OR lower(COALESCE(i.summary, '')) LIKE ? ESCAPE '\\'
                OR lower(COALESCE(i.body_text, '')) LIKE ? ESCAPE '\\'
                OR lower(COALESCE(ied.venue_name, '')) LIKE ? ESCAPE '\\'
                OR lower(COALESCE(ied.address, '')) LIKE ? ESCAPE '\\'
                OR lower(COALESCE(iel.property_name, '')) LIKE ? ESCAPE '\\'
                OR lower(COALESCE(ieb.confirmation_reference, '')) LIKE ? ESCAPE '\\'
                OR EXISTS (
                  SELECT 1 FROM interaction_participants ip
                  LEFT JOIN people p ON p.id = ip.person_id
                  WHERE ip.interaction_id = i.id
                    AND (
                      lower(COALESCE(p.full_name, '')) LIKE ? ESCAPE '\\'
                      OR lower(COALESCE(ip.display_name, '')) LIKE ? ESCAPE '\\'
                    )
                )
              )",
        );
        for _ in 0..10 {
            query_params.push(SqlValue::from(like.clone()));
        }
    }
    let fetch_limit = limit.saturating_mul(3).max(limit);
    sql.push_str(" ORDER BY i.occurred_at ASC, i.id ASC LIMIT ?");
    query_params.push(SqlValue::from(fetch_limit as i64));

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map(params_from_iter(query_params), |row| {
            Ok(CalRow {
                id: row.get(0)?,
                kind: row.get(1)?,
                title: row.get(2)?,
                occurred_at: row.get(3)?,
                ended_at: row.get(4)?,
                location: row.get(5)?,
                original_url: row.get(6)?,
                summary: row.get(7)?,
                body_preview: row.get(8)?,
                details_subtype: row.get(9)?,
                details_status: row.get(10)?,
                details_start_local: row.get(11)?,
                details_start_tz: row.get(12)?,
                details_end_local: row.get(13)?,
                details_end_tz: row.get(14)?,
                details_is_all_day: row.get(15)?,
                details_venue: row.get(16)?,
                details_address: row.get(17)?,
                details_provider: row.get(18)?,
                booking_type: row.get(19)?,
                booking_confirmation: row.get(20)?,
                booking_channel: row.get(21)?,
                booking_provider: row.get(22)?,
                booking_party_count: row.get(23)?,
                booking_guest_count: row.get(24)?,
                updated_at: row.get(25)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);

    let mut candidates = Vec::with_capacity(rows.len());
    for row in rows {
        let participants = interaction_participants(conn, &row.id)?;
        let excerpt = interaction_excerpt(conn, &row.id, row.body_preview)?;
        let lodging_stay = event_lodging_stay(conn, &row.id)?;
        let flight_segments = event_flight_segments(conn, &row.id)?;
        let event_details = row.details_subtype.as_ref().map(|subtype| {
            json!({
                "subtype": subtype,
                "status": row.details_status,
                "startLocalAt": row.details_start_local,
                "startTimezone": row.details_start_tz,
                "endLocalAt": row.details_end_local,
                "endTimezone": row.details_end_tz,
                "isAllDay": row.details_is_all_day.map(|v| v != 0),
                "venueName": row.details_venue,
                "address": row.details_address,
                "providerName": row.details_provider,
            })
        });
        let has_booking = row.booking_type.is_some()
            || row.booking_confirmation.is_some()
            || row.booking_channel.is_some()
            || row.booking_provider.is_some()
            || row.booking_party_count.is_some()
            || row.booking_guest_count.is_some();
        let booking = has_booking.then(|| {
            json!({
                "bookingType": row.booking_type,
                "confirmationReference": row.booking_confirmation,
                "bookingChannel": row.booking_channel,
                "providerName": row.booking_provider,
                "partyCount": row.booking_party_count,
                "guestCount": row.booking_guest_count,
            })
        });
        candidates.push((
            json!({
                "id": row.id,
                "kind": row.kind,
                "title": row.title,
                "occurredAt": row.occurred_at,
                "endedAt": row.ended_at,
                "location": row.location,
                "originalUrl": row.original_url,
                "participants": participants,
                "summary": clip_text(row.summary, INTERACTION_EXCERPT_CHARS),
                "excerpt": excerpt,
                "eventSubtype": row.details_subtype,
                "confirmationCode": row.booking_confirmation,
                "eventDetails": event_details,
                "booking": booking,
                "lodgingStay": lodging_stay,
                "flightSegments": flight_segments,
            }),
            row.updated_at,
        ));
    }

    let events = dedupe_calendar_events(candidates, limit);
    Ok(json!({
        "after": after,
        "before": before,
        "query": query,
        "count": events.len(),
        "events": events,
    }))
}

pub fn calendar(
    conn: &Connection,
    json_output: bool,
    args: CalendarArgs<'_>,
) -> Result<(), CliError> {
    let value = calendar_value(conn, args)?;
    if json_output {
        return print_json(&value);
    }
    let Some(events) = value["events"].as_array() else {
        println!("(no events)");
        return Ok(());
    };
    if events.is_empty() {
        println!("(no events)");
        return Ok(());
    }
    for event in events {
        let when = event["occurredAt"].as_str().unwrap_or("");
        let kind = event["kind"].as_str().unwrap_or("");
        let title = event["title"].as_str().unwrap_or("(untitled)");
        let loc = event["location"].as_str().unwrap_or("");
        if loc.is_empty() {
            println!("{when}  [{kind}]  {title}");
        } else {
            println!("{when}  [{kind}]  {title}  @ {loc}");
        }
    }
    Ok(())
}

fn relationship_context(conn: &Connection, limit: i64) -> Result<Vec<Value>, CliError> {
    let mut stmt = conn.prepare(
        "WITH signals AS (
           SELECT p.id,
                  p.full_name,
                  p.headline,
                  MAX(CASE
                    WHEN i.archived_at IS NULL
                     AND i.occurred_at IS NOT NULL
                     AND i.occurred_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                    THEN i.occurred_at
                  END) AS last_interaction_at,
                  COUNT(DISTINCT CASE
                    WHEN i.archived_at IS NULL
                     AND i.occurred_at IS NOT NULL
                     AND i.occurred_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                     AND i.occurred_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-365 days')
                    THEN i.id
                  END) AS recent_interactions,
                  CAST(julianday('now') - julianday(MAX(CASE
                    WHEN i.archived_at IS NULL
                     AND i.occurred_at IS NOT NULL
                     AND i.occurred_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                    THEN i.occurred_at
                  END)) AS INTEGER) AS days_since_last,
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
         scores AS (
           SELECT id,
                  full_name,
                  headline,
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
           FROM signals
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
         ORDER BY relationship_strength DESC, last_interaction_at DESC
         LIMIT ?1",
    )?;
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
pub fn daily_brief_value(conn: &Connection, db_path: Option<&Path>) -> Result<Value, CliError> {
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
    let upcoming = upcoming_events(conn, 20)?;
    let recent_changes =
        recent_changes_since(conn, &recent_change_since, Some(&recent_change_until), 12)?;
    let relationships = relationship_context(conn, 8)?;
    let user_name = self_user_name(conn)?;
    let active_projects = active_projects(conn, 12)?;
    let latest_daily_brief = get_daily_brief_value(conn, None)?;
    let health = health_summary_for_today(conn, db_path)?;
    Ok(json!({
        "generatedAt": generated_at,
        "date": today,
        "userName": user_name,
        "tasks": { "overdue": overdue, "today": due_today, "soon": soon, "open": open },
        "waitingItems": waiting_items,
        "recentInteractions": interactions,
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

pub fn today_brief(conn: &Connection, json: bool) -> Result<(), CliError> {
    let brief = daily_brief_value(conn, None)?;
    emit(json, &brief)
}

pub fn report_daily(conn: &Connection, json: bool) -> Result<(), CliError> {
    let brief = daily_brief_value(conn, None)?;
    emit(json, &brief)
}

/// `brain tasks plan-day` — a prioritized todo list (overdue → today → soon → open).
pub fn plan_day(conn: &Connection, json: bool, limit: usize) -> Result<(), CliError> {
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
                    .clone()
                    .unwrap_or_else(|| "~".into())
                    .cmp(&b.due_at.clone().unwrap_or_else(|| "~".into())),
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
    emit(json, &json!({ "tasks": plan }))
}

/// `brain changes --since <iso>` — records created/updated at or after a timestamp.
pub fn changes(conn: &Connection, json: bool, since: &str, limit: usize) -> Result<(), CliError> {
    let out = recent_changes_since(conn, since, None, limit)?;
    emit(json, &json!({ "since": since, "changes": out }))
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
pub fn import_context(conn: &Connection, json: bool, limit: usize) -> Result<(), CliError> {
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
    let mut stmt = conn.prepare(
        "SELECT s.slug,
                MAX(COALESCE(i.occurred_at, i.created_at)) AS latest,
                COUNT(*) AS imported
         FROM external_identities ei
         JOIN sources s ON s.id = ei.source_id
         JOIN interactions i ON i.id = ei.entity_id
         WHERE ei.entity_type = 'interaction' AND i.archived_at IS NULL
         GROUP BY s.slug
         ORDER BY latest DESC",
    )?;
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

    emit(
        json,
        &json!({
            "self": self_value,
            "sources": sources,
            "projects": projects,
            "organizations": organizations,
            "openSuggestions": open_suggestions,
            "imports": imports,
            "counts": counts,
        }),
    )
}

/// Emit a brief either as JSON (stdout data) or a compact human summary.
fn emit(json: bool, value: &Value) -> Result<(), CliError> {
    if json {
        return print_json(value);
    }
    println!("{}", serde_json::to_string_pretty(value)?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calendar_and_upcoming_events_deduplicate_overlapping_calendar_prefixed_rows() {
        let conn = brain_schema::open_in_memory().unwrap();
        // Put the duplicate pair 3 days from now so BOTH `calendar_value` and
        // `daily_brief_value()["upcomingEvents"]` include it.
        let when_day: String = conn
            .query_row("SELECT date('now', '+3 days')", [], |r| r.get(0))
            .unwrap();
        let occurred_a = format!("{when_day}T18:55:00Z");
        let occurred_b = format!("{when_day}T18:55:30Z");

        conn.execute(
            "INSERT INTO interactions (id, kind, title, occurred_at, updated_at)
             VALUES ('ev-bare', 'event', 'Calendar: AUS-LHR, British Airways BA190', ?1, '2026-11-01T10:00:00Z')",
            params![occurred_a],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO interactions (id, kind, title, occurred_at, location, summary, updated_at)
             VALUES ('ev-rich', 'event', 'AUS-LHR, British Airways BA190', ?1, 'AUS Terminal 1', 'Direct flight to London Heathrow', '2026-11-28T10:00:00Z')",
            params![occurred_b],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO interaction_event_bookings (interaction_id, booking_type, confirmation_reference)
             VALUES ('ev-rich', 'flight', 'BA190XYZ')",
            [],
        )
        .unwrap();
        // Distinct event on the same day must remain untouched.
        conn.execute(
            "INSERT INTO interactions (id, kind, title, occurred_at, updated_at)
             VALUES ('ev-dinner', 'event', 'Dinner at Dishoom', ?1, '2026-11-28T12:00:00Z')",
            params![format!("{when_day}T20:00:00Z")],
        )
        .unwrap();

        let cal = calendar_value(
            &conn,
            CalendarArgs {
                after: Some(&when_day),
                before: Some(&when_day),
                limit: 10,
                query: None,
            },
        )
        .unwrap();
        assert_eq!(cal["count"], 2);
        assert_eq!(cal["events"][0]["id"], "ev-rich");
        assert_eq!(cal["events"][0]["confirmationCode"], "BA190XYZ");
        assert_eq!(cal["events"][1]["id"], "ev-dinner");

        let brief = daily_brief_value(&conn, None).unwrap();
        let upcoming = brief["upcomingEvents"].as_array().unwrap();
        assert_eq!(upcoming.len(), 2);
        assert_eq!(upcoming[0]["id"], "ev-rich");
        assert_eq!(upcoming[1]["id"], "ev-dinner");
    }
}
