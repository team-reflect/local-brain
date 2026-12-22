//! Chronological calendar/event queries, live macOS EventKit reads, attendee
//! CRM resolution, structured booking/lodging/flight hydration, and overlapping
//! calendar-event deduplication (`brain calendar` and `upcomingEvents` in
//! `brain today` / `brain report daily`).

mod db;
mod dedupe;
mod live;
mod settings;
#[cfg(test)]
mod tests;

use brain_calendar::CalendarAuthorizationStatus;
use rusqlite::Connection;
use serde_json::{json, Value};

use super::soon_cutoff;
use crate::commands::{inclusive_upper_bound, today};
use crate::error::CliError;
use crate::output::print_json;

use live::{fetch_live_events, local_soon_cutoff, local_today};
pub use settings::read_calendar_settings;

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

fn warn_live_fallback(err: &CliError) {
    eprintln!("brain calendar: live EventKit query failed, falling back to database: {err}");
}

/// Upcoming events/meetings over the next 14 days for `brain today` /
/// `brain report daily`, preferring live EventKit when enabled and authorized.
/// Returns the events and which source they came from.
pub(super) fn upcoming_events(
    conn: &Connection,
    limit: i64,
) -> Result<(Vec<Value>, &'static str), CliError> {
    let settings = read_calendar_settings(conn);
    if settings.enabled
        && brain_calendar::authorization_status() == CalendarAuthorizationStatus::FullAccess
    {
        let after = local_today(conn)?;
        let before = local_soon_cutoff(conn, 14)?;
        match fetch_live_events(
            conn,
            &settings,
            &after,
            &before,
            None,
            limit.max(0) as usize,
            true,
        ) {
            Ok(events) => return Ok((events, "eventkit")),
            Err(err) => {
                warn_live_fallback(&err);
            }
        }
    }

    Ok((db::upcoming_events(conn, limit)?, "database"))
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

    let explicit_after = args.after.map(str::trim).filter(|s| !s.is_empty());
    let explicit_before = args.before.map(str::trim).filter(|s| !s.is_empty());

    if use_live {
        let live_after = match explicit_after {
            Some(v) => v.to_string(),
            None => local_today(conn)?,
        };
        let live_before = match explicit_before {
            Some(v) => v.to_string(),
            None => local_soon_cutoff(conn, 14)?,
        };
        match fetch_live_events(
            conn,
            &settings,
            &live_after,
            &live_before,
            query,
            limit,
            false,
        ) {
            Ok(events) => {
                return Ok(json!({
                    "after": live_after,
                    "before": live_before,
                    "query": query,
                    "calendarSource": "eventkit",
                    "count": events.len(),
                    "events": events,
                }));
            }
            Err(err) if args.source == CalendarSource::Live => return Err(err),
            Err(err) => {
                warn_live_fallback(&err);
            }
        }
    }

    let after = match explicit_after {
        Some(v) => v.to_string(),
        None => today(conn)?,
    };
    let before = match explicit_before {
        Some(v) => v.to_string(),
        None => soon_cutoff(conn, 14)?,
    };
    let events = db::calendar_events(conn, &after, inclusive_upper_bound(&before), query, limit)?;
    Ok(json!({
        "after": after,
        "before": before,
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
