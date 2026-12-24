//! The persisted `calendar.v1` setting.

use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;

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
