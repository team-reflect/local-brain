//! Chronological calendar/event queries, live macOS EventKit reads, attendee
//! CRM resolution, structured booking/lodging/flight hydration, and overlapping
//! calendar-event deduplication (`brain calendar` and `upcomingEvents` in
//! `brain today` / `brain report daily`).

use std::collections::{HashMap, HashSet};

use brain_calendar::{
    CalendarAttendee, CalendarAttendeeStatus, CalendarAuthorizationStatus, CalendarEvent,
};
use rusqlite::{params, params_from_iter, types::Value as SqlValue, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

use super::{
    clip_text, event_instant_sql, interaction_excerpts_batch, interaction_participants_batch,
    INTERACTION_EXCERPT_CHARS,
};
use crate::commands::{to_like_pattern_lower, today, utc_timestamp_arg};
use crate::error::CliError;
use crate::output::print_json;

const CALENDAR_SETTINGS_KEY: &str = "calendar.v1";

/// Persisted calendar configuration in `settings['calendar.v1']`.
#[derive(Debug, Default, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarSettings {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub selected_calendar_ids: Option<Vec<String>>,
}

/// Source selector for `brain calendar` and `brain_calendar` MCP.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum CalendarSource {
    /// Use live EventKit when `settings['calendar.v1'].enabled == true` and
    /// macOS calendar permission is `fullAccess`; otherwise fall back to SQLite.
    #[default]
    Auto,
    /// Require live macOS EventKit (fails if unauthorized or unsupported).
    Live,
    /// Always read historical/imported calendar interactions from SQLite.
    Db,
}

impl CalendarSource {
    /// Parse `"auto"`, `"live"`, or `"db"` (case-insensitive).
    pub fn parse(raw: &str) -> Result<Self, CliError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "auto" => Ok(Self::Auto),
            "live" | "eventkit" => Ok(Self::Live),
            "db" | "database" => Ok(Self::Db),
            other => Err(CliError::Runtime(format!(
                "invalid calendar source '{other}' (expected auto, live, or db)"
            ))),
        }
    }
}

#[derive(Default)]
pub struct CalendarArgs<'a> {
    pub after: Option<&'a str>,
    pub before: Option<&'a str>,
    pub limit: usize,
    pub query: Option<&'a str>,
    pub source: CalendarSource,
}

/// Read `settings['calendar.v1']`, falling back safely to disabled defaults if
/// missing or malformed.
pub fn read_calendar_settings(conn: &Connection) -> CalendarSettings {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value_json FROM settings WHERE key = ?1 LIMIT 1",
            params![CALENDAR_SETTINGS_KEY],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten();
    let Some(raw) = raw else {
        return CalendarSettings::default();
    };
    serde_json::from_str::<CalendarSettings>(&raw).unwrap_or_default()
}

fn authorization_status_label(status: CalendarAuthorizationStatus) -> &'static str {
    match status {
        CalendarAuthorizationStatus::NotDetermined => "notDetermined",
        CalendarAuthorizationStatus::Restricted => "restricted",
        CalendarAuthorizationStatus::Denied => "denied",
        CalendarAuthorizationStatus::FullAccess => "fullAccess",
        CalendarAuthorizationStatus::WriteOnly => "writeOnly",
        CalendarAuthorizationStatus::Unsupported => "unsupported",
    }
}

fn attendee_status_label(status: CalendarAttendeeStatus) -> &'static str {
    match status {
        CalendarAttendeeStatus::Accepted => "accepted",
        CalendarAttendeeStatus::Declined => "declined",
        CalendarAttendeeStatus::Tentative => "tentative",
        CalendarAttendeeStatus::Pending => "pending",
        CalendarAttendeeStatus::Unknown => "unknown",
    }
}

fn is_date_only(value: &str) -> bool {
    value.len() == 10
        && value.as_bytes().get(4) == Some(&b'-')
        && value.as_bytes().get(7) == Some(&b'-')
}

/// `day` (`YYYY-MM-DD`) moved by whole calendar days.
fn shift_day(conn: &Connection, day: &str, days: i64) -> Result<String, CliError> {
    Ok(conn.query_row(
        "SELECT date(?1, ?2)",
        params![day, format!("{days:+} days")],
        |row| row.get(0),
    )?)
}

/// The local calendar day containing an instant in Unix epoch milliseconds.
fn local_day_of(conn: &Connection, ms: f64) -> Result<String, CliError> {
    Ok(conn.query_row(
        "SELECT date(?1, 'unixepoch', 'localtime')",
        params![ms / 1000.0],
        |row| row.get(0),
    )?)
}

/// Parse a `YYYY-MM-DD` (in local time) or ISO-8601 date/time bound into Unix
/// epoch milliseconds. A timestamp without an offset is local time. Date-only
/// upper bounds cover the whole day.
fn parse_bound_to_epoch_ms(
    conn: &Connection,
    name: &str,
    value: &str,
    upper_bound: bool,
) -> Result<f64, CliError> {
    let utc = utc_timestamp_arg(conn, name, value)?;
    let local_time = if is_date_only(value) {
        let day = if upper_bound {
            shift_day(conn, value, 1)?
        } else {
            value.to_string()
        };
        Some(day)
    } else {
        let time = &value[10..];
        let has_offset = time.ends_with(['Z', 'z']) || time.contains(['+', '-']);
        (!has_offset).then(|| value.to_string())
    };
    let seconds: f64 = match local_time {
        Some(local) => conn.query_row(
            "SELECT unixepoch(?1, 'utc', 'subsec')",
            params![local],
            |row| row.get(0),
        )?,
        None => conn.query_row("SELECT unixepoch(?1, 'subsec')", params![utc], |row| {
            row.get(0)
        })?,
    };
    let ms = seconds * 1000.0;
    Ok(if upper_bound && is_date_only(value) {
        ms - 1.0
    } else {
        ms
    })
}

/// Resolved calendar window. `after`/`before` are the labels reported back.
struct CalendarRange {
    after: String,
    before: String,
    start_ms: f64,
    end_ms: f64,
}

const DEFAULT_RANGE_DAYS: i64 = 14;

/// Resolve optional calendar bounds: the twin of core's
/// `resolveCalendarDateRange`, except that long spans are not clamped. A missing
/// bound is derived from the one given, so the window always contains it.
fn resolve_calendar_range(
    conn: &Connection,
    after: Option<&str>,
    before: Option<&str>,
) -> Result<CalendarRange, CliError> {
    let clean = |raw: Option<&str>| {
        raw.map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };
    let (after, before) = match (clean(after), clean(before)) {
        (Some(after), Some(before)) => (after, before),
        (Some(after), None) => {
            let start = parse_bound_to_epoch_ms(conn, "after", &after, false)?;
            let before = shift_day(conn, &local_day_of(conn, start)?, DEFAULT_RANGE_DAYS)?;
            (after, before)
        }
        (None, before) => {
            let today = today(conn)?;
            match before {
                None => {
                    let before = shift_day(conn, &today, DEFAULT_RANGE_DAYS)?;
                    (today, before)
                }
                Some(before) => {
                    let end = parse_bound_to_epoch_ms(conn, "before", &before, true)?;
                    let end_day = local_day_of(conn, end)?;
                    let after = if end_day >= today {
                        today
                    } else {
                        shift_day(conn, &end_day, -DEFAULT_RANGE_DAYS)?
                    };
                    (after, before)
                }
            }
        }
    };
    let start_ms = parse_bound_to_epoch_ms(conn, "after", &after, false)?;
    let end_ms = parse_bound_to_epoch_ms(conn, "before", &before, true)?;
    if end_ms < start_ms {
        return Err(CliError::Runtime(format!(
            "calendar 'before' ({before}) must be on or after 'after' ({after})"
        )));
    }
    Ok(CalendarRange {
        after,
        before,
        start_ms,
        end_ms,
    })
}

impl CalendarRange {
    /// Values for `?1`..`?4` of [`stored_event_window_sql`].
    fn sql_params(&self, conn: &Connection) -> Result<Vec<SqlValue>, CliError> {
        Ok(vec![
            SqlValue::from(local_day_of(conn, self.start_ms)?),
            SqlValue::from(local_day_of(conn, self.end_ms)?),
            SqlValue::from(format_epoch_ms_iso(self.start_ms)),
            SqlValue::from(format_epoch_ms_iso(self.end_ms)),
        ])
    }
}

/// SQL predicate for stored events overlapping a [`CalendarRange`], including ones
/// already in progress. The twin of the window in core's
/// `readDatabaseCalendarEvents`: dates without a time compare as local days,
/// timestamps as instants. An event ending exactly at the start is over.
fn stored_event_window_sql() -> &'static str {
    "CASE
       WHEN length(i.occurred_at) = 10 OR julianday(i.occurred_at) IS NULL THEN
         substr(i.occurred_at, 1, 10) <= ?2
         AND COALESCE(
           CASE WHEN length(i.ended_at) = 10 THEN i.ended_at END,
           substr(i.occurred_at, 1, 10)
         ) >= ?1
       ELSE
         julianday(i.occurred_at) <= julianday(?4)
         AND (
           julianday(i.occurred_at) >= julianday(?3)
           OR (length(i.ended_at) > 10 AND julianday(i.ended_at) > julianday(?3))
         )
     END"
}

/// Format Unix epoch milliseconds as an ISO-8601 UTC timestamp (`YYYY-MM-DDTHH:MM:SS.fffZ`).
fn format_epoch_ms_iso(ms: f64) -> String {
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
    let normalized_email = attendee
        .email
        .as_deref()
        .map(|e| e.trim().to_lowercase())
        .filter(|e| !e.is_empty());
    let resolved = normalized_email
        .as_deref()
        .and_then(|email| people_by_email.get(email));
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
fn format_live_calendar_events(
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

    let mut unique_emails = HashSet::new();
    for event in &active_events {
        if let Some(email) = event
            .organizer
            .as_ref()
            .and_then(|o| o.email.as_deref())
            .map(|e| e.trim().to_lowercase())
            .filter(|e| !e.is_empty())
        {
            unique_emails.insert(email);
        }
        for attendee in &event.attendees {
            if let Some(email) = attendee
                .email
                .as_deref()
                .map(|e| e.trim().to_lowercase())
                .filter(|e| !e.is_empty())
            {
                unique_emails.insert(email);
            }
        }
    }
    let people_by_email = resolve_people_by_email(conn, &unique_emails)?;
    let query_lower = query
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);

    let mut formatted = Vec::new();
    for event in active_events {
        let organizer_email = event
            .organizer
            .as_ref()
            .and_then(|o| o.email.as_deref())
            .map(|e| e.trim().to_lowercase())
            .filter(|e| !e.is_empty());

        let mut participants: Vec<Value> = Vec::new();
        let mut organizer_included = false;
        let mut has_other_person = false;

        for attendee in event.attendees.iter().filter(|a| a.is_person) {
            let attendee_email = attendee
                .email
                .as_deref()
                .map(|e| e.trim().to_lowercase())
                .filter(|e| !e.is_empty());
            let is_org = match (&event.organizer, &organizer_email, &attendee_email) {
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

fn fetch_live_events(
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

fn has_non_empty_str(value: &Value) -> bool {
    value.as_str().is_some_and(|s| !s.trim().is_empty())
}

fn has_non_empty_array(value: &Value) -> bool {
    value.as_array().is_some_and(|a| !a.is_empty())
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
    if has_non_empty_array(&event["flightSegments"]) {
        score += 10;
    }
    if has_non_empty_str(&event["location"]) {
        score += 3;
    }
    if has_non_empty_str(&event["endedAt"]) {
        score += 2;
    }
    if has_non_empty_str(&event["summary"]) {
        score += 2;
    }
    if has_non_empty_str(&event["excerpt"]) {
        score += 2;
    }
    if has_non_empty_array(&event["participants"]) {
        score += 2;
    }
    if has_non_empty_str(&event["originalUrl"]) {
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

/// Upcoming events/meetings over the next 14 days for `brain today` /
/// `brain report daily`, preferring live EventKit when enabled and authorized.
pub(super) fn upcoming_events(
    conn: &Connection,
    limit: i64,
) -> Result<(Vec<Value>, &'static str), CliError> {
    let settings = read_calendar_settings(conn);
    let range = resolve_calendar_range(conn, None, None)?;
    if settings.enabled
        && brain_calendar::authorization_status() == CalendarAuthorizationStatus::FullAccess
    {
        match fetch_live_events(conn, &settings, &range, None, limit.max(0) as usize, true) {
            Ok(events) => return Ok((events, "eventkit")),
            Err(err) => {
                eprintln!(
                    "brain calendar: live EventKit query failed, falling back to database: {err}"
                );
            }
        }
    }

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
    let sql = format!(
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
           AND {}
         ORDER BY {} ASC, i.id ASC
         LIMIT ?5",
        stored_event_window_sql(),
        event_instant_sql("i.occurred_at")
    );
    let mut query_params = range.sql_params(conn)?;
    query_params.push(SqlValue::from(fetch_limit));
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map(params_from_iter(query_params), |row| {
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

    let ids: Vec<&str> = rows.iter().map(|row| row.id.as_str()).collect();
    let mut participants_by_id = interaction_participants_batch(conn, &ids)?;
    let mut candidates = Vec::with_capacity(rows.len());
    for row in rows {
        let participants = participants_by_id.remove(&row.id).unwrap_or_default();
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
    Ok((
        dedupe_calendar_events(candidates, limit.max(0) as usize),
        "database",
    ))
}

fn event_lodging_stays_batch(
    conn: &Connection,
    interaction_ids: &[&str],
) -> Result<HashMap<String, Value>, CliError> {
    let mut map = HashMap::new();
    if interaction_ids.is_empty() {
        return Ok(map);
    }
    let ids_json = serde_json::to_string(interaction_ids)?;
    let mut stmt = conn.prepare(
        "SELECT interaction_id, property_name, check_in_local_at, check_out_local_at, nights, room_count, arrival_notes
         FROM interaction_event_lodging_stays
         WHERE interaction_id IN (SELECT value FROM json_each(?1))",
    )?;
    let rows = stmt.query_map(params![ids_json], |row| {
        Ok((
            row.get::<_, String>(0)?,
            json!({
                "propertyName": row.get::<_, Option<String>>(1)?,
                "checkInLocalAt": row.get::<_, Option<String>>(2)?,
                "checkOutLocalAt": row.get::<_, Option<String>>(3)?,
                "nights": row.get::<_, Option<i64>>(4)?,
                "roomCount": row.get::<_, Option<i64>>(5)?,
                "arrivalNotes": row.get::<_, Option<String>>(6)?,
            }),
        ))
    })?;
    for row in rows {
        let (interaction_id, stay) = row?;
        map.insert(interaction_id, stay);
    }
    Ok(map)
}

fn event_flight_segments_batch(
    conn: &Connection,
    interaction_ids: &[&str],
) -> Result<HashMap<String, Vec<Value>>, CliError> {
    let mut map: HashMap<String, Vec<Value>> = HashMap::new();
    if interaction_ids.is_empty() {
        return Ok(map);
    }
    let ids_json = serde_json::to_string(interaction_ids)?;
    let mut stmt = conn.prepare(
        "SELECT interaction_id, segment_index, carrier_name, carrier_code, flight_number, service_class,
                origin_code, origin_name, destination_code, destination_name,
                departure_local_at, arrival_local_at, departure_at, arrival_at,
                duration_minutes, confirmation_reference
         FROM interaction_event_flight_segments
         WHERE interaction_id IN (SELECT value FROM json_each(?1))
         ORDER BY interaction_id ASC, segment_index ASC",
    )?;
    let rows = stmt.query_map(params![ids_json], |row| {
        Ok((
            row.get::<_, String>(0)?,
            json!({
                "segmentIndex": row.get::<_, i64>(1)?,
                "carrierName": row.get::<_, Option<String>>(2)?,
                "carrierCode": row.get::<_, Option<String>>(3)?,
                "flightNumber": row.get::<_, Option<String>>(4)?,
                "serviceClass": row.get::<_, Option<String>>(5)?,
                "originCode": row.get::<_, Option<String>>(6)?,
                "originName": row.get::<_, Option<String>>(7)?,
                "destinationCode": row.get::<_, Option<String>>(8)?,
                "destinationName": row.get::<_, Option<String>>(9)?,
                "departureLocalAt": row.get::<_, Option<String>>(10)?,
                "arrivalLocalAt": row.get::<_, Option<String>>(11)?,
                "departureAt": row.get::<_, Option<String>>(12)?,
                "arrivalAt": row.get::<_, Option<String>>(13)?,
                "durationMinutes": row.get::<_, Option<i64>>(14)?,
                "confirmationReference": row.get::<_, Option<String>>(15)?,
            }),
        ))
    })?;
    for row in rows {
        let (interaction_id, seg) = row?;
        map.entry(interaction_id).or_default().push(seg);
    }
    Ok(map)
}

/// Build the payload for `brain calendar calendars` / `brain calendar --list-calendars`.
pub fn list_calendars_value(conn: &Connection) -> Result<Value, CliError> {
    let settings = read_calendar_settings(conn);
    let status = brain_calendar::authorization_status();
    let calendars = if status == CalendarAuthorizationStatus::FullAccess {
        brain_calendar::list_calendars()
            .map_err(|err| CliError::Runtime(format!("failed to list EventKit calendars: {err}")))?
    } else {
        Vec::new()
    };
    let default_selected = brain_calendar::default_selected_calendar_ids(&calendars);
    Ok(json!({
        "authorizationStatus": status,
        "enabled": settings.enabled,
        "selectedCalendarIds": settings.selected_calendar_ids,
        "defaultSelectedCalendarIds": default_selected,
        "count": calendars.len(),
        "calendars": calendars,
    }))
}

/// CLI entrypoint for `brain calendar calendars` / `brain calendar --list-calendars`.
pub fn list_calendars(conn: &Connection, json_output: bool) -> Result<(), CliError> {
    let value = list_calendars_value(conn)?;
    if json_output {
        return print_json(&value);
    }
    let status = value["authorizationStatus"].as_str().unwrap_or("unknown");
    let enabled = value["enabled"].as_bool().unwrap_or(false);
    println!("authorization: {status}  (settings enabled: {enabled})");
    let Some(calendars) = value["calendars"].as_array() else {
        println!("(no calendars)");
        return Ok(());
    };
    if calendars.is_empty() {
        println!("(no calendars)");
        return Ok(());
    }
    for cal in calendars {
        let title = cal["title"].as_str().unwrap_or("(untitled)");
        let source = cal["source"].as_str().unwrap_or("");
        let cal_type = cal["calendarType"].as_str().unwrap_or("unknown");
        let id = cal["id"].as_str().unwrap_or("");
        let writable = cal["allowsContentModifications"].as_bool().unwrap_or(false);
        let subscribed = cal["isSubscribed"].as_bool().unwrap_or(false);
        let mut flags = Vec::new();
        if !writable {
            flags.push("read-only");
        }
        if subscribed {
            flags.push("subscribed");
        }
        let flag_str = if flags.is_empty() {
            String::new()
        } else {
            format!(" [{}]", flags.join(", "))
        };
        println!("{title} ({source}, {cal_type}){flag_str}  id={id}");
    }
    Ok(())
}

/// Chronological ascending calendar/events payload shared by `brain calendar`
/// and `brain_calendar` MCP.
pub fn calendar_value(conn: &Connection, args: CalendarArgs<'_>) -> Result<Value, CliError> {
    let limit = if args.limit == 0 { 30 } else { args.limit };
    let query = args.query.map(str::trim).filter(|s| !s.is_empty());
    let range = resolve_calendar_range(conn, args.after, args.before)?;

    let settings = read_calendar_settings(conn);
    let auth_status = brain_calendar::authorization_status();
    let use_live = match args.source {
        CalendarSource::Live => {
            if auth_status != CalendarAuthorizationStatus::FullAccess {
                return Err(CliError::Runtime(format!(
                    "live EventKit calendar access is not available (authorizationStatus: {})",
                    authorization_status_label(auth_status)
                )));
            }
            true
        }
        CalendarSource::Db => false,
        CalendarSource::Auto => {
            settings.enabled && auth_status == CalendarAuthorizationStatus::FullAccess
        }
    };

    if use_live {
        match fetch_live_events(conn, &settings, &range, query, limit, false) {
            Ok(events) => {
                return Ok(json!({
                    "after": range.after,
                    "before": range.before,
                    "query": query,
                    "calendarSource": "eventkit",
                    "count": events.len(),
                    "events": events,
                }));
            }
            Err(err) if args.source == CalendarSource::Live => return Err(err),
            Err(err) => {
                eprintln!(
                    "brain calendar: live EventKit query failed, falling back to database: {err}"
                );
            }
        }
    }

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

    let mut sql = format!(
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
           AND {}",
        stored_event_window_sql()
    );
    let mut query_params = range.sql_params(conn)?;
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
    sql.push_str(&format!(
        " ORDER BY {} ASC, i.id ASC LIMIT ?",
        event_instant_sql("i.occurred_at")
    ));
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

    let ids: Vec<&str> = rows.iter().map(|row| row.id.as_str()).collect();
    let mut participants_by_id = interaction_participants_batch(conn, &ids)?;
    let mut chunks_by_id = interaction_excerpts_batch(conn, &ids)?;
    let mut lodging_by_id = event_lodging_stays_batch(conn, &ids)?;
    let mut flights_by_id = event_flight_segments_batch(conn, &ids)?;

    let mut candidates = Vec::with_capacity(rows.len());
    for row in rows {
        let participants = participants_by_id.remove(&row.id).unwrap_or_default();
        let excerpt_text = match chunks_by_id.remove(&row.id) {
            Some(chunks) if !chunks.is_empty() => Some(chunks.join("\n\n")),
            _ => row.body_preview,
        };
        let excerpt = clip_text(excerpt_text, INTERACTION_EXCERPT_CHARS);
        let lodging_stay = lodging_by_id.remove(&row.id);
        let flight_segments = flights_by_id.remove(&row.id).unwrap_or_default();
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
        "after": range.after,
        "before": range.before,
        "query": query,
        "calendarSource": "database",
        "count": events.len(),
        "events": events,
    }))
}

/// CLI entrypoint for `brain calendar`.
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

#[cfg(test)]
mod tests {
    use brain_calendar::CalendarAvailability;

    use super::*;
    use crate::commands::report::daily_brief_value;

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

        // Date bounds are local days, so allow for any offset from the UTC times.
        let cal = calendar_value(
            &conn,
            CalendarArgs {
                after: Some(&shift_day(&conn, &when_day, -1).unwrap()),
                before: Some(&shift_day(&conn, &when_day, 1).unwrap()),
                limit: 10,
                query: None,
                source: CalendarSource::Auto,
            },
        )
        .unwrap();
        assert_eq!(cal["calendarSource"], "database");
        assert_eq!(cal["count"], 2);
        assert_eq!(cal["events"][0]["id"], "ev-rich");
        assert_eq!(cal["events"][0]["confirmationCode"], "BA190XYZ");
        assert_eq!(cal["events"][1]["id"], "ev-dinner");

        let brief = daily_brief_value(&conn, None).unwrap();
        assert_eq!(brief["calendarSource"], "database");
        let upcoming = brief["upcomingEvents"].as_array().unwrap();
        assert_eq!(upcoming.len(), 2);
        assert_eq!(upcoming[0]["id"], "ev-rich");
        assert_eq!(upcoming[1]["id"], "ev-dinner");
    }

    #[test]
    fn read_calendar_settings_parses_persisted_json_and_defaults_safely() {
        let conn = brain_schema::open_in_memory().unwrap();
        assert_eq!(
            read_calendar_settings(&conn),
            CalendarSettings {
                enabled: false,
                selected_calendar_ids: None,
            }
        );

        conn.execute(
            "INSERT INTO settings (key, value_json) VALUES ('calendar.v1', ?1)",
            params![r#"{"enabled":true,"selectedCalendarIds":["cal-a","cal-b"]}"#],
        )
        .unwrap();
        assert_eq!(
            read_calendar_settings(&conn),
            CalendarSettings {
                enabled: true,
                selected_calendar_ids: Some(vec!["cal-a".into(), "cal-b".into()]),
            }
        );

        conn.execute(
            "UPDATE settings SET value_json = 'not-json' WHERE key = 'calendar.v1'",
            [],
        )
        .unwrap();
        assert_eq!(read_calendar_settings(&conn), CalendarSettings::default());
    }

    #[test]
    fn epoch_ms_formatting_and_bound_parsing_roundtrip() {
        let conn = brain_schema::open_in_memory().unwrap();
        assert_eq!(format_epoch_ms_iso(0.0), "1970-01-01T00:00:00.000Z");
        // Leap day 2024-02-29T12:34:56.789Z
        let ms =
            parse_bound_to_epoch_ms(&conn, "after", "2024-02-29T12:34:56.789Z", false).unwrap();
        assert_eq!(format_epoch_ms_iso(ms), "2024-02-29T12:34:56.789Z");

        let day_start = parse_bound_to_epoch_ms(&conn, "after", "2026-12-01", false).unwrap();
        let day_end = parse_bound_to_epoch_ms(&conn, "after", "2026-12-01", true).unwrap();
        assert_eq!((day_end - day_start).round() as i64, 86_399_999);
    }

    fn shifted_today(conn: &Connection, days: i64) -> String {
        shift_day(conn, &today(conn).unwrap(), days).unwrap()
    }

    #[test]
    fn calendar_range_is_anchored_to_the_given_bound() {
        let conn = brain_schema::open_in_memory().unwrap();
        let labels = |after: Option<&str>, before: Option<&str>| {
            let range = resolve_calendar_range(&conn, after, before).unwrap();
            (range.after, range.before)
        };
        let pair = |a: &str, b: &str| (a.to_string(), b.to_string());
        let day = |days| shifted_today(&conn, days);

        assert_eq!(labels(None, None), (day(0), day(14)));
        assert_eq!(
            labels(Some("2027-02-01"), None),
            pair("2027-02-01", "2027-02-15")
        );
        assert_eq!(
            labels(None, Some("2020-11-30")),
            pair("2020-11-16", "2020-11-30")
        );
        assert_eq!(labels(None, Some(&day(40))), (day(0), day(40)));
        assert_eq!(labels(Some(" "), Some(&day(0))), (day(0), day(0)));

        for (after, before) in [
            (Some("2026-06-02"), Some("2026-06-01")),
            (Some("next tuesday"), None),
            (None, Some("2026-02-30")),
        ] {
            assert!(resolve_calendar_range(&conn, after, before).is_err());
        }
    }

    #[test]
    fn timestamp_bound_without_an_offset_is_local_time() {
        let conn = brain_schema::open_in_memory().unwrap();
        let ms = |value| parse_bound_to_epoch_ms(&conn, "after", value, false).unwrap();
        assert_eq!(ms("2026-12-01T00:00:00"), ms("2026-12-01"));
        assert_eq!(ms("2026-12-01T09:00:00+0900"), ms("2026-12-01T00:00:00Z"));
    }

    #[test]
    fn stored_events_overlap_the_window_by_local_day_and_instant() {
        let conn = brain_schema::open_in_memory().unwrap();
        // UTC timestamps for the given local times, as an importer would store them.
        let utc = |local: &str| {
            format_epoch_ms_iso(parse_bound_to_epoch_ms(&conn, "after", local, false).unwrap())
        };
        let add = |id: &str, start: &str, end: Option<&str>| {
            conn.execute(
                "INSERT INTO interactions (id, kind, title, occurred_at, ended_at)
                 VALUES (?1, 'event', ?1, ?2, ?3)",
                params![id, start, end],
            )
            .unwrap();
        };
        add("stay", "2026-12-20", Some("2026-12-27"));
        add("checked-out", "2026-12-15", Some("2026-12-21"));
        add("all-day", "2026-12-22", None);
        add("evening", &utc("2026-12-22T23:30:00"), None);
        add("next-morning", &utc("2026-12-23T00:30:00"), None);
        add(
            "overnight",
            &utc("2026-12-21T22:00:00"),
            Some(&utc("2026-12-22T06:00:00")),
        );
        add(
            "ends-at-midnight",
            &utc("2026-12-21T22:00:00"),
            Some(&utc("2026-12-22T00:00:00")),
        );
        add("odd-zone", "2026-12-22T19:00:00 PST", None);

        let value = calendar_value(
            &conn,
            CalendarArgs {
                after: Some("2026-12-22"),
                before: Some("2026-12-22"),
                source: CalendarSource::Db,
                ..Default::default()
            },
        )
        .unwrap();
        let ids: Vec<&str> = value["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|event| event["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["stay", "overnight", "all-day", "odd-zone", "evening"]);
    }

    #[test]
    fn upcoming_events_include_a_stay_in_progress() {
        let conn = brain_schema::open_in_memory().unwrap();
        conn.execute(
            "INSERT INTO interactions (id, kind, title, occurred_at, ended_at)
             VALUES ('stay', 'event', 'Cabin', ?1, ?2)",
            params![shifted_today(&conn, -2), shifted_today(&conn, 5)],
        )
        .unwrap();
        let (events, source) = upcoming_events(&conn, 10).unwrap();
        assert_eq!(source, "database");
        assert_eq!(events.len(), 1);
    }

    #[test]
    fn live_all_day_events_report_local_dates_and_queries_fold_case() {
        let conn = brain_schema::open_in_memory().unwrap();
        let local = |value, end| parse_bound_to_epoch_ms(&conn, "after", value, end).unwrap();
        let event = CalendarEvent {
            id: "holiday".into(),
            calendar_id: "cal".into(),
            calendar_title: "Personal".into(),
            calendar_source: "iCloud".into(),
            calendar_color: None,
            title: "\u{c9}lise birthday".into(),
            starts_at: local("2026-12-25", false),
            ends_at: local("2026-12-26", true),
            all_day: true,
            recurring: false,
            availability: CalendarAvailability::Free,
            canceled: false,
            location: None,
            url: None,
            notes: None,
            organizer: None,
            attendees: vec![],
        };
        for query in [None, Some("\u{e9}lise"), Some("\u{c9}LISE")] {
            for compact in [true, false] {
                let formatted = format_live_calendar_events(
                    &conn,
                    std::slice::from_ref(&event),
                    query,
                    10,
                    compact,
                )
                .unwrap();
                assert_eq!(formatted.len(), 1, "{query:?}");
                assert_eq!(formatted[0]["occurredAt"], "2026-12-25");
                assert_eq!(formatted[0]["endedAt"], "2026-12-26");
            }
        }
    }

    #[test]
    fn live_event_formatting_filters_canceled_declined_and_resolves_people() {
        let conn = brain_schema::open_in_memory().unwrap();
        conn.execute(
            "INSERT INTO people (id, full_name, primary_email)
             VALUES ('person-maya', 'Maya Chen', 'maya@picardo.health')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO people (id, full_name)
             VALUES ('person-sam', 'Sam Patel')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO person_emails (id, person_id, email, normalized_email)
             VALUES ('pe-sam', 'person-sam', 'Sam.Patel@Example.com', 'sam.patel@example.com')",
            [],
        )
        .unwrap();

        let base_start =
            parse_bound_to_epoch_ms(&conn, "after", "2026-12-02T15:00:00Z", false).unwrap();
        let base_end =
            parse_bound_to_epoch_ms(&conn, "after", "2026-12-02T15:30:00Z", false).unwrap();

        let events = vec![
            CalendarEvent {
                id: "ev-canceled".into(),
                calendar_id: "cal-work".into(),
                calendar_title: "Work".into(),
                calendar_source: "Google".into(),
                calendar_color: Some("#2563eb".into()),
                title: "Canceled standup".into(),
                starts_at: base_start,
                ends_at: base_end,
                all_day: false,
                recurring: false,
                availability: CalendarAvailability::Busy,
                canceled: true,
                location: None,
                url: None,
                notes: None,
                organizer: None,
                attendees: vec![],
            },
            CalendarEvent {
                id: "ev-declined".into(),
                calendar_id: "cal-work".into(),
                calendar_title: "Work".into(),
                calendar_source: "Google".into(),
                calendar_color: Some("#2563eb".into()),
                title: "Optional sync".into(),
                starts_at: base_start,
                ends_at: base_end,
                all_day: false,
                recurring: false,
                availability: CalendarAvailability::Free,
                canceled: false,
                location: None,
                url: None,
                notes: None,
                organizer: None,
                attendees: vec![CalendarAttendee {
                    name: "Alex".into(),
                    email: Some("alex@example.com".into()),
                    is_current_user: true,
                    is_person: true,
                    status: CalendarAttendeeStatus::Declined,
                }],
            },
            CalendarEvent {
                id: "ev-active".into(),
                calendar_id: "cal-work".into(),
                calendar_title: "Work".into(),
                calendar_source: "Google".into(),
                calendar_color: Some("#2563eb".into()),
                title: "Q4 Architecture Review".into(),
                starts_at: base_start,
                ends_at: base_end,
                all_day: false,
                recurring: true,
                availability: CalendarAvailability::Busy,
                canceled: false,
                location: Some("HQ Room 4".into()),
                url: Some("https://meet.google.com/abc".into()),
                notes: Some("Review live EventKit rollout".into()),
                organizer: Some(CalendarAttendee {
                    name: "maya@picardo.health".into(),
                    email: Some("MAYA@picardo.health".into()),
                    is_current_user: false,
                    is_person: true,
                    status: CalendarAttendeeStatus::Accepted,
                }),
                attendees: vec![
                    CalendarAttendee {
                        name: "Conference Room 4".into(),
                        email: Some("room4@resource.calendar.google.com".into()),
                        is_current_user: false,
                        is_person: false,
                        status: CalendarAttendeeStatus::Accepted,
                    },
                    CalendarAttendee {
                        name: "Sam".into(),
                        email: Some("sam.patel@example.com".into()),
                        is_current_user: false,
                        is_person: true,
                        status: CalendarAttendeeStatus::Tentative,
                    },
                ],
            },
        ];

        let formatted = format_live_calendar_events(&conn, &events, None, 10, false).unwrap();
        assert_eq!(formatted.len(), 1);
        let ev = &formatted[0];
        assert_eq!(ev["id"], "ev-active");
        assert_eq!(ev["kind"], "meeting");
        assert_eq!(ev["occurredAt"], "2026-12-02T15:00:00.000Z");
        assert_eq!(ev["endedAt"], "2026-12-02T15:30:00.000Z");
        assert_eq!(ev["calendarTitle"], "Work");
        assert_eq!(ev["originalUrl"], "https://meet.google.com/abc");
        let participants = ev["participants"].as_array().unwrap();
        assert_eq!(participants.len(), 2, "conference room should be excluded");
        assert_eq!(participants[0]["id"], "person-maya");
        assert_eq!(participants[0]["name"], "Maya Chen");
        assert_eq!(participants[0]["role"], "organizer");
        assert_eq!(participants[1]["id"], "person-sam");
        assert_eq!(participants[1]["name"], "Sam Patel");
        assert_eq!(participants[1]["role"], "attendee");

        // Query filtering matches resolved CRM person names too.
        let filtered =
            format_live_calendar_events(&conn, &events, Some("sam patel"), 10, false).unwrap();
        assert_eq!(filtered.len(), 1);
        let missed =
            format_live_calendar_events(&conn, &events, Some("nonexistent"), 10, false).unwrap();
        assert!(missed.is_empty());
    }

    #[test]
    fn calendar_source_parse_and_list_calendars_value() {
        assert_eq!(CalendarSource::parse("auto").unwrap(), CalendarSource::Auto);
        assert_eq!(CalendarSource::parse("LIVE").unwrap(), CalendarSource::Live);
        assert_eq!(CalendarSource::parse("db").unwrap(), CalendarSource::Db);
        assert!(CalendarSource::parse("invalid").is_err());

        let conn = brain_schema::open_in_memory().unwrap();
        let val = list_calendars_value(&conn).unwrap();
        assert!(val["authorizationStatus"].is_string());
        assert_eq!(val["enabled"], false);
        assert!(val["calendars"].is_array());
        assert!(val["defaultSelectedCalendarIds"].is_array());
    }
}
