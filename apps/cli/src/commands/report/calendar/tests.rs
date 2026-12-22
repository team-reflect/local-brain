use brain_calendar::{
    CalendarAttendee, CalendarAttendeeStatus, CalendarAvailability, CalendarEvent,
};
use rusqlite::params;

use super::live::{format_epoch_ms_iso, format_live_calendar_events, parse_bound_to_epoch_ms};
use super::settings::CalendarSettings;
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

    let cal = calendar_value(
        &conn,
        CalendarArgs {
            after: Some(&when_day),
            before: Some(&when_day),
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

    let brief = daily_brief_value(&conn).unwrap();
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
    let ms = parse_bound_to_epoch_ms(&conn, "2024-02-29T12:34:56.789Z", false).unwrap();
    assert_eq!(format_epoch_ms_iso(ms), "2024-02-29T12:34:56.789Z");

    let day_start = parse_bound_to_epoch_ms(&conn, "2026-12-01", false).unwrap();
    let day_end = parse_bound_to_epoch_ms(&conn, "2026-12-01", true).unwrap();
    assert_eq!((day_end - day_start).round() as i64, 86_399_999);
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

    let base_start = parse_bound_to_epoch_ms(&conn, "2026-12-02T15:00:00Z", false).unwrap();
    let base_end = parse_bound_to_epoch_ms(&conn, "2026-12-02T15:30:00Z", false).unwrap();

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
fn compact_live_events_keep_their_smaller_shape_and_organizer_rules() {
    let conn = brain_schema::open_in_memory().unwrap();
    let person = |email: &str, is_current_user: bool| CalendarAttendee {
        name: email.into(),
        email: Some(email.into()),
        is_current_user,
        is_person: true,
        status: CalendarAttendeeStatus::Pending,
    };
    let event = |id: &str, organizer, attendees| CalendarEvent {
        id: id.into(),
        calendar_id: "cal".into(),
        calendar_title: "Work".into(),
        calendar_source: "iCloud".into(),
        calendar_color: None,
        title: id.into(),
        starts_at: 0.0,
        ends_at: 60_000.0,
        all_day: false,
        recurring: false,
        availability: CalendarAvailability::Busy,
        canceled: false,
        location: None,
        url: Some("https://example.com".into()),
        notes: Some("Notes".into()),
        organizer,
        attendees,
    };
    let events = vec![
        event("solo", None, vec![person("me@example.com", true)]),
        // The organizer is matched to an attendee by trimmed, case-folded email.
        event(
            "hosted",
            Some(person(" Host@Example.com ", false)),
            vec![
                person("me@example.com", true),
                person("host@example.com", false),
            ],
        ),
        // Only ASCII case is folded, so these stay two people.
        event(
            "accented",
            Some(person("\u{c9}lodie@example.com", false)),
            vec![person("\u{e9}lodie@example.com", false)],
        ),
    ];

    let compact = format_live_calendar_events(&conn, &events, None, 10, true).unwrap();
    let keys: Vec<&String> = compact[0].as_object().unwrap().keys().collect();
    assert_eq!(
        keys,
        [
            "allDay",
            "calendarColor",
            "calendarId",
            "calendarSource",
            "calendarTitle",
            "confirmationCode",
            "endedAt",
            "eventSubtype",
            "id",
            "kind",
            "location",
            "occurredAt",
            "participants",
            "recurring",
            "title",
        ]
    );
    let kinds: Vec<_> = compact.iter().map(|event| &event["kind"]).collect();
    assert_eq!(kinds, ["event", "meeting", "meeting"]);
    let roles = |index: usize| -> Vec<&str> {
        compact[index]["participants"]
            .as_array()
            .unwrap()
            .iter()
            .map(|person| person["role"].as_str().unwrap())
            .collect()
    };
    assert_eq!(roles(0), ["attendee"]);
    assert_eq!(roles(1), ["attendee", "organizer"]);
    assert_eq!(roles(2), ["organizer", "attendee"]);

    let limited = format_live_calendar_events(&conn, &events, None, 2, true).unwrap();
    assert_eq!(limited.len(), 2);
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
