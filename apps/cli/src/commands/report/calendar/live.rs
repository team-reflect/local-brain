//! Live macOS EventKit events, with attendees resolved to people in the brain.

use std::collections::{HashMap, HashSet};

use brain_calendar::{CalendarAttendee, CalendarAttendeeStatus, CalendarEvent};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use super::range::{format_epoch_ms_iso, local_day_of, CalendarRange};
use super::settings::CalendarSettings;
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

/// The key attendees are matched on: their email, trimmed and lowercased.
fn attendee_email_key(attendee: &CalendarAttendee) -> Option<String> {
    attendee
        .email
        .as_deref()
        .map(|e| e.trim().to_lowercase())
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
        |opt: Option<&str>| opt.is_some_and(|text| text.to_lowercase().contains(query_lower));
    if event.title.to_lowercase().contains(query_lower)
        || contains(event.location.as_deref())
        || contains(event.notes.as_deref())
        || event.calendar_title.to_lowercase().contains(query_lower)
        || event.calendar_source.to_lowercase().contains(query_lower)
    {
        return true;
    }
    if let Some(org) = &event.organizer {
        if org.name.to_lowercase().contains(query_lower) || contains(org.email.as_deref()) {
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
        .map(str::to_lowercase);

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
        // An all-day event runs from local midnight, which as a UTC instant can fall
        // on another date. Report local dates, as stored all-day events do.
        let (occurred_at, ended_at) = if event.all_day {
            let last_ms = (event.ends_at - 1.0).max(event.starts_at);
            (
                local_day_of(conn, event.starts_at)?,
                local_day_of(conn, last_ms)?,
            )
        } else {
            (
                format_epoch_ms_iso(event.starts_at),
                format_epoch_ms_iso(event.ends_at),
            )
        };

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
    range: &CalendarRange,
    query: Option<&str>,
    limit: usize,
    compact_upcoming: bool,
) -> Result<Vec<Value>, CliError> {
    let calendar_ids = resolve_live_calendar_ids(settings)?;
    let mut raw_events =
        brain_calendar::list_events(range.start_ms, range.end_ms, &calendar_ids)
            .map_err(|err| CliError::Runtime(format!("failed to query EventKit events: {err}")))?;
    // EventKit also returns events that end exactly at the start of the window.
    raw_events.retain(|event| event.ends_at > range.start_ms || event.starts_at >= range.start_ms);
    format_live_calendar_events(conn, &raw_events, query, limit, compact_upcoming)
}
