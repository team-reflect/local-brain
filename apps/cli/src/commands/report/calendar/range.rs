//! The date window a calendar query covers, resolved to local days and instants.

use rusqlite::{params, types::Value as SqlValue, Connection};

use crate::commands::{is_date_only, today, utc_timestamp_arg};
use crate::error::CliError;

/// `day` (`YYYY-MM-DD`) moved by whole calendar days.
pub(super) fn shift_day(conn: &Connection, day: &str, days: i64) -> Result<String, CliError> {
    Ok(conn.query_row(
        "SELECT date(?1, ?2)",
        params![day, format!("{days:+} days")],
        |row| row.get(0),
    )?)
}

/// The local calendar day containing an instant in Unix epoch milliseconds.
pub(super) fn local_day_of(conn: &Connection, ms: f64) -> Result<String, CliError> {
    Ok(conn.query_row(
        "SELECT date(?1, 'unixepoch', 'localtime')",
        params![ms / 1000.0],
        |row| row.get(0),
    )?)
}

/// Parse a `YYYY-MM-DD` (in local time) or ISO-8601 date/time bound into Unix
/// epoch milliseconds. A timestamp without an offset is local time. Date-only
/// upper bounds cover the whole day.
pub(super) fn parse_bound_to_epoch_ms(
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
pub(super) struct CalendarRange {
    pub(super) after: String,
    pub(super) before: String,
    pub(super) start_ms: f64,
    pub(super) end_ms: f64,
}

const DEFAULT_RANGE_DAYS: i64 = 14;

/// Resolve optional calendar bounds: the twin of core's
/// `resolveCalendarDateRange`, except that long spans are not clamped. A missing
/// bound is derived from the one given, so the window always contains it.
pub(super) fn resolve_calendar_range(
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
    pub(super) fn sql_params(&self, conn: &Connection) -> Result<Vec<SqlValue>, CliError> {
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
pub(super) fn stored_event_window_sql() -> &'static str {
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
