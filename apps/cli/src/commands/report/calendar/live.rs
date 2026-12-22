//! Live macOS EventKit events, with attendees resolved to people in the brain.

use std::collections::{HashMap, HashSet};

use brain_calendar::{CalendarAttendee, CalendarAttendeeStatus, CalendarEvent};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use super::settings::CalendarSettings;
use crate::commands::is_date_only;
use crate::commands::report::{clip_text, INTERACTION_EXCERPT_CHARS};
use crate::error::CliError;

fn attendee_status_label(status: CalendarAttendeeStatus) -> &'static str {
    match status {
        CalendarAttendeeStatus::Accepted => "accepted",
        CalendarAttendeeStatus::Declined => "declined",
        CalendarAttendeeStatus::Tentative => "tentative",
        CalendarAttendeeStatus::Pending => "pending",
        CalendarAttendeeStatus::Unknown => "unknown",
    }
}

/// Parse a `YYYY-MM-DD` (in local time) or ISO-8601 date/time bound into Unix
/// epoch milliseconds using SQLite's `unixepoch(..., 'subsec')`.
pub(super) fn parse_bound_to_epoch_ms(
    conn: &Connection,
    value: &str,
    upper_bound: bool,
) -> Result<f64, CliError> {
    let seconds: Option<f64> = if is_date_only(value) {
        let local_bound = if upper_bound {
            format!("{value}T23:59:59.999")
        } else {
            format!("{value}T00:00:00.000")
        };
        conn.query_row(
            "SELECT unixepoch(?1, 'utc', 'subsec')",
            params![&local_bound],
            |row| row.get(0),
        )?
    } else {
        conn.query_row("SELECT unixepoch(?1, 'subsec')", params![value], |row| {
            row.get(0)
        })?
    };
    seconds
        .map(|s| s * 1000.0)
        .ok_or_else(|| CliError::Runtime(format!("invalid date or timestamp '{value}'")))
}

/// Format Unix epoch milliseconds as an ISO-8601 UTC timestamp (`YYYY-MM-DDTHH:MM:SS.fffZ`).
pub(super) fn format_epoch_ms_iso(ms: f64) -> String {
    let total_ms = ms.round() as i64;
    let total_secs = total_ms.div_euclid(1000);
    let millis = total_ms.rem_euclid(1000);
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    // Howard Hinnant's civil-from-days algorithm (days since 1970-01-01).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let mut year = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    if month <= 2 {
        year += 1;
    }

    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

/// The key attendees are matched on: their email, trimmed and ASCII-lowercased.
fn attendee_email_key(attendee: &CalendarAttendee) -> Option<String> {
    attendee
        .email
        .as_deref()
        .map(|e| e.trim().to_ascii_lowercase())
        .filter(|e| !e.is_empty())
}

#[derive(Debug, Clone)]
struct ResolvedPerson {
    id: String,
    full_name: String,
}

fn resolve_people_by_email(
    conn: &Connection,
    emails: &HashSet<String>,
) -> Result<HashMap<String, ResolvedPerson>, CliError> {
    let mut map = HashMap::new();
    if emails.is_empty() {
        return Ok(map);
    }
    let mut stmt = conn.prepare(
        "SELECT p.id, p.full_name
         FROM people p
         WHERE p.archived_at IS NULL
           AND (
             lower(COALESCE(p.primary_email, '')) = ?1
             OR EXISTS (
               SELECT 1
               FROM person_emails pe
               WHERE pe.person_id = p.id
                 AND (pe.normalized_email = ?1 OR lower(pe.email) = ?1)
             )
           )
         ORDER BY p.is_self DESC, p.updated_at DESC
         LIMIT 1",
    )?;
    for normalized in emails {
        if let Some((id, full_name)) = stmt
            .query_row(params![normalized], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .optional()?
        {
            map.insert(normalized.clone(), ResolvedPerson { id, full_name });
        }
    }
    Ok(map)
}

fn resolve_attendee_value(
    attendee: &CalendarAttendee,
    role: &str,
    people_by_email: &HashMap<String, ResolvedPerson>,
) -> Value {
    let resolved = attendee_email_key(attendee).and_then(|email| people_by_email.get(&email));
    let (person_id, display_name) = match resolved {
        Some(person) => (Some(person.id.as_str()), person.full_name.as_str()),
        None => (None, attendee.name.as_str()),
    };
    json!({
        "id": person_id,
        "name": display_name,
        "role": role,
        "handle": attendee.email,
        "status": attendee_status_label(attendee.status),
        "isCurrentUser": attendee.is_current_user,
    })
}

fn is_user_declined(event: &CalendarEvent) -> bool {
    event.attendees.iter().any(|attendee| {
        attendee.is_current_user && attendee.status == CalendarAttendeeStatus::Declined
    })
}

fn live_event_matches_query(
    event: &CalendarEvent,
    participants: &[Value],
    query_lower: &str,
) -> bool {
    let contains =
        |opt: Option<&str>| opt.is_some_and(|text| text.to_ascii_lowercase().contains(query_lower));
    if event.title.to_ascii_lowercase().contains(query_lower)
        || contains(event.location.as_deref())
        || contains(event.notes.as_deref())
        || event
            .calendar_title
            .to_ascii_lowercase()
            .contains(query_lower)
        || event
            .calendar_source
            .to_ascii_lowercase()
            .contains(query_lower)
    {
        return true;
    }
    if let Some(org) = &event.organizer {
        if org.name.to_ascii_lowercase().contains(query_lower) || contains(org.email.as_deref()) {
            return true;
        }
    }
    participants
        .iter()
        .any(|p| contains(p["name"].as_str()) || contains(p["handle"].as_str()))
}

/// Filter, CRM-resolve, and format live EventKit events into the CLI/MCP JSON
/// event shape. Exposed internally for deterministic unit testing.
pub(super) fn format_live_calendar_events(
    conn: &Connection,
    raw_events: &[CalendarEvent],
    query: Option<&str>,
    limit: usize,
    compact_upcoming: bool,
) -> Result<Vec<Value>, CliError> {
    let active_events: Vec<&CalendarEvent> = raw_events
        .iter()
        .filter(|event| !event.canceled && !is_user_declined(event))
        .collect();

    let unique_emails: HashSet<String> = active_events
        .iter()
        .flat_map(|event| event.organizer.iter().chain(&event.attendees))
        .filter_map(attendee_email_key)
        .collect();
    let people_by_email = resolve_people_by_email(conn, &unique_emails)?;
    let query_lower = query
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);

    let mut formatted = Vec::new();
    for event in active_events {
        let organizer_email = event.organizer.as_ref().and_then(attendee_email_key);

        let mut participants: Vec<Value> = Vec::new();
        let mut organizer_included = false;
        let mut has_other_person = false;

        for attendee in event.attendees.iter().filter(|a| a.is_person) {
            let is_org = match (
                &event.organizer,
                &organizer_email,
                &attendee_email_key(attendee),
            ) {
                (Some(_), Some(oe), Some(ae)) if oe == ae => true,
                (Some(org), _, _) if org.is_current_user && attendee.is_current_user => true,
                _ => false,
            };
            if is_org {
                organizer_included = true;
            }
            if !attendee.is_current_user {
                has_other_person = true;
            }
            let role = if is_org { "organizer" } else { "attendee" };
            participants.push(resolve_attendee_value(attendee, role, &people_by_email));
        }

        if let Some(org) = &event.organizer {
            if org.is_person && !organizer_included {
                if !org.is_current_user {
                    has_other_person = true;
                }
                participants.insert(
                    0,
                    resolve_attendee_value(org, "organizer", &people_by_email),
                );
            }
        }

        if let Some(q) = query_lower.as_deref() {
            if !live_event_matches_query(event, &participants, q) {
                continue;
            }
        }

        let kind = if has_other_person { "meeting" } else { "event" };
        let occurred_at = format_epoch_ms_iso(event.starts_at);
        let ended_at = format_epoch_ms_iso(event.ends_at);

        if compact_upcoming {
            formatted.push(json!({
                "id": event.id,
                "kind": kind,
                "title": event.title,
                "occurredAt": occurred_at,
                "endedAt": ended_at,
                "location": event.location,
                "participants": participants,
                "eventSubtype": Value::Null,
                "confirmationCode": Value::Null,
                "calendarId": event.calendar_id,
                "calendarTitle": event.calendar_title,
                "calendarSource": event.calendar_source,
                "calendarColor": event.calendar_color,
                "allDay": event.all_day,
                "recurring": event.recurring,
            }));
        } else {
            let organizer_json = event
                .organizer
                .as_ref()
                .map(|org| resolve_attendee_value(org, "organizer", &people_by_email));
            let clipped_notes = clip_text(event.notes.clone(), INTERACTION_EXCERPT_CHARS);
            formatted.push(json!({
                "id": event.id,
                "kind": kind,
                "title": event.title,
                "occurredAt": occurred_at,
                "endedAt": ended_at,
                "location": event.location,
                "originalUrl": event.url,
                "participants": participants,
                "summary": clipped_notes,
                "excerpt": clipped_notes,
                "eventSubtype": Value::Null,
                "confirmationCode": Value::Null,
                "eventDetails": {
                    "isAllDay": event.all_day,
                    "recurring": event.recurring,
                    "availability": event.availability,
                },
                "booking": Value::Null,
                "lodgingStay": Value::Null,
                "flightSegments": [],
                "calendarId": event.calendar_id,
                "calendarTitle": event.calendar_title,
                "calendarSource": event.calendar_source,
                "calendarColor": event.calendar_color,
                "allDay": event.all_day,
                "recurring": event.recurring,
                "availability": event.availability,
                "organizer": organizer_json,
            }));
        }

        if formatted.len() >= limit {
            break;
        }
    }

    Ok(formatted)
}

fn resolve_live_calendar_ids(settings: &CalendarSettings) -> Result<Vec<String>, CliError> {
    if let Some(selected) = &settings.selected_calendar_ids {
        return Ok(selected.clone());
    }
    let calendars = brain_calendar::list_calendars()
        .map_err(|err| CliError::Runtime(format!("failed to list EventKit calendars: {err}")))?;
    Ok(brain_calendar::default_selected_calendar_ids(&calendars))
}

pub(super) fn fetch_live_events(
    conn: &Connection,
    settings: &CalendarSettings,
    after: &str,
    before: &str,
    query: Option<&str>,
    limit: usize,
    compact_upcoming: bool,
) -> Result<Vec<Value>, CliError> {
    let start_ms = parse_bound_to_epoch_ms(conn, after, false)?;
    let end_ms = parse_bound_to_epoch_ms(conn, before, true)?;
    let calendar_ids = resolve_live_calendar_ids(settings)?;
    let raw_events = brain_calendar::list_events(start_ms, end_ms, &calendar_ids)
        .map_err(|err| CliError::Runtime(format!("failed to query EventKit events: {err}")))?;
    format_live_calendar_events(conn, &raw_events, query, limit, compact_upcoming)
}

/// Today's date in the user's time zone, which is what EventKit days mean.
pub(super) fn local_today(conn: &Connection) -> Result<String, CliError> {
    Ok(conn.query_row("SELECT date('now', 'localtime')", [], |row| row.get(0))?)
}

pub(super) fn local_soon_cutoff(conn: &Connection, days: i64) -> Result<String, CliError> {
    let modifier = format!("+{days} days");
    Ok(conn.query_row(
        "SELECT date('now', 'localtime', ?1)",
        params![modifier],
        |row| row.get(0),
    )?)
}
