//! Live read-only Apple Calendar (EventKit) access for Local Brain.
//!
//! macOS Calendar aggregates iCloud, Google, Microsoft/Exchange, and CalDAV
//! accounts locally with zero OAuth credentials. Both the Local Brain desktop
//! shell and the `brain` CLI read live calendar data through this crate so
//! upcoming schedules never go stale in SQLite.
//!
//! Non-macOS targets compile cleanly with explicit `Unsupported` stubs.

use std::fmt;

use serde::{Deserialize, Serialize};

/// EventKit authorization state for calendar events. Only `FullAccess` allows
/// reading calendars and events.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CalendarAuthorizationStatus {
    NotDetermined,
    Restricted,
    Denied,
    FullAccess,
    WriteOnly,
    Unsupported,
}

/// EventKit calendar account/backing type (`EKCalendarType`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CalendarType {
    Local,
    CalDav,
    Exchange,
    Subscription,
    Birthday,
    Unknown,
}

/// A calendar exposed by macOS Calendar across all configured Internet Accounts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarInfo {
    /// Stable EventKit calendar identifier stored in user settings.
    pub id: String,
    pub title: String,
    /// Owning account name (e.g. `"iCloud"`, `"Google"`, `"On My Mac"`).
    pub source: String,
    /// Display color formatted as `#rrggbb` in sRGB when available.
    pub color: Option<String>,
    pub is_subscribed: bool,
    pub allows_content_modifications: bool,
    pub calendar_type: CalendarType,
}

/// An attendee's response status to a calendar invite.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CalendarAttendeeStatus {
    Accepted,
    Declined,
    Tentative,
    Pending,
    Unknown,
}

/// One participant (organizer or attendee) on a calendar event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarAttendee {
    /// Display name, falling back to email or participant URL string.
    pub name: String,
    /// Extracted email address when the participant URL uses `mailto:`.
    pub email: Option<String>,
    pub is_current_user: bool,
    /// Whether the participant is a person (as opposed to a room or resource).
    pub is_person: bool,
    pub status: CalendarAttendeeStatus,
}

/// How an event blocks the user's free/busy availability.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CalendarAvailability {
    Busy,
    Free,
    Tentative,
    Unavailable,
    NotSupported,
}

/// A single event occurrence within a queried time range.
///
/// Occurrences of a recurring event share an `id`; consumers needing a unique
/// key should combine `id` and `starts_at`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarEvent {
    pub id: String,
    pub calendar_id: String,
    pub calendar_title: String,
    pub calendar_source: String,
    pub calendar_color: Option<String>,
    pub title: String,
    /// Start timestamp as Unix epoch milliseconds.
    pub starts_at: f64,
    /// End timestamp as Unix epoch milliseconds.
    pub ends_at: f64,
    pub all_day: bool,
    pub recurring: bool,
    pub availability: CalendarAvailability,
    pub canceled: bool,
    pub location: Option<String>,
    pub url: Option<String>,
    pub notes: Option<String>,
    pub organizer: Option<CalendarAttendee>,
    pub attendees: Vec<CalendarAttendee>,
}

/// Errors returned by live EventKit operations.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CalendarError {
    /// EventKit is unavailable on this platform.
    Unsupported(String),
    /// EventKit calendar access failed or could not complete.
    Runtime(String),
}

impl fmt::Display for CalendarError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            CalendarError::Unsupported(message) | CalendarError::Runtime(message) => {
                write!(f, "{message}")
            }
        }
    }
}

impl std::error::Error for CalendarError {}

/// Return the smart default calendar IDs to include when the user has not
/// explicitly selected calendars: writable, non-subscribed calendars excluding
/// birthdays and subscriptions.
pub fn default_selected_calendar_ids(calendars: &[CalendarInfo]) -> Vec<String> {
    calendars
        .iter()
        .filter(|calendar| {
            calendar.allows_content_modifications
                && !calendar.is_subscribed
                && calendar.calendar_type != CalendarType::Birthday
                && calendar.calendar_type != CalendarType::Subscription
        })
        .map(|calendar| calendar.id.clone())
        .collect()
}

/// Extract an email address from a participant URL string (e.g. `mailto:alice@example.com`).
#[cfg(any(target_os = "macos", test))]
pub(crate) fn extract_mailto_email(address: &str) -> Option<String> {
    let trimmed = address.trim();
    if trimmed
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("mailto:"))
    {
        let email = trimmed[7..].trim();
        if !email.is_empty() {
            return Some(email.to_string());
        }
    }
    None
}

/// Current EventKit authorization status for calendar events.
pub fn authorization_status() -> CalendarAuthorizationStatus {
    platform::authorization_status()
}

/// Request full read access to macOS Calendar events. Blocks until the user
/// responds to the OS permission dialog (or returns immediately if already
/// decided). Call off the main thread in GUI apps.
pub fn request_access() -> Result<bool, CalendarError> {
    platform::request_access()
}

/// List all event calendars known to macOS Calendar across all accounts.
pub fn list_calendars() -> Result<Vec<CalendarInfo>, CalendarError> {
    platform::list_calendars()
}

/// List all event occurrences overlapping `[start_ms, end_ms]` (Unix epoch ms)
/// across the specified EventKit calendar identifiers.
///
/// Unknown/stale calendar identifiers are silently skipped so a removed or
/// renamed account never blocks the remaining calendars.
pub fn list_events(
    start_ms: f64,
    end_ms: f64,
    calendar_ids: &[String],
) -> Result<Vec<CalendarEvent>, CalendarError> {
    platform::list_events(start_ms, end_ms, calendar_ids)
}

/// Open macOS System Settings directly to Privacy & Security → Calendars.
pub fn open_system_settings() -> Result<(), CalendarError> {
    platform::open_system_settings()
}

/// Register a process-lifetime observer for `EKEventStoreChangedNotification`
/// on macOS. Must be invoked on the main thread when used inside a GUI app.
///
/// Both the observing `EKEventStore` and the `NSNotificationCenter` token are
/// intentionally leaked so change notifications continue firing for the life of
/// the process.
pub fn install_change_observer<F>(on_change: F)
where
    F: Fn() + Send + Sync + 'static,
{
    platform::install_change_observer(on_change);
}

#[cfg(target_os = "macos")]
mod platform {
    use std::collections::HashSet;
    use std::process::Command;
    use std::ptr::NonNull;
    use std::sync::mpsc;

    use block2::{DynBlock, RcBlock};
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, Bool};
    use objc2::sel;
    use objc2_app_kit::{NSColor, NSColorSpace};
    use objc2_event_kit::{
        EKAuthorizationStatus, EKCalendar, EKCalendarType, EKEntityType, EKEvent,
        EKEventAvailability, EKEventStatus, EKEventStore, EKEventStoreChangedNotification,
        EKParticipant, EKParticipantStatus, EKParticipantType,
    };
    use objc2_foundation::{
        NSArray, NSDate, NSError, NSNotification, NSNotificationCenter, NSObjectProtocol, NSString,
        NSURL,
    };

    use crate::{
        extract_mailto_email, CalendarAttendee, CalendarAttendeeStatus,
        CalendarAuthorizationStatus, CalendarAvailability, CalendarError, CalendarEvent,
        CalendarInfo, CalendarType,
    };

    /// EventKit caps `predicateForEventsWithStartDate:endDate:calendars:` to a
    /// 4-year span per query. Chunking larger requests at 3 years avoids silent
    /// truncation for multi-year windows.
    const MAX_PREDICATE_WINDOW_MS: f64 = 3.0 * 365.0 * 24.0 * 60.0 * 60.0 * 1000.0;

    pub fn authorization_status() -> CalendarAuthorizationStatus {
        let status = unsafe { EKEventStore::authorizationStatusForEntityType(EKEntityType::Event) };
        match status {
            EKAuthorizationStatus::NotDetermined => CalendarAuthorizationStatus::NotDetermined,
            EKAuthorizationStatus::Restricted => CalendarAuthorizationStatus::Restricted,
            EKAuthorizationStatus::Denied => CalendarAuthorizationStatus::Denied,
            EKAuthorizationStatus::FullAccess => CalendarAuthorizationStatus::FullAccess,
            EKAuthorizationStatus::WriteOnly => CalendarAuthorizationStatus::WriteOnly,
            _ => CalendarAuthorizationStatus::Denied,
        }
    }

    pub fn request_access() -> Result<bool, CalendarError> {
        let store = unsafe { EKEventStore::new() };
        let (sender, receiver) = mpsc::channel::<bool>();
        let handler = RcBlock::new(move |granted: Bool, _error: *mut NSError| {
            let _ = sender.send(granted.as_bool());
        });
        let handler_ptr: *mut DynBlock<dyn Fn(Bool, *mut NSError)> =
            &*handler as *const _ as *mut _;
        unsafe {
            if store.respondsToSelector(sel!(requestFullAccessToEventsWithCompletion:)) {
                store.requestFullAccessToEventsWithCompletion(handler_ptr);
            } else {
                // macOS 13 and earlier, before the full/write-only split.
                #[allow(deprecated)]
                store.requestAccessToEntityType_completion(EKEntityType::Event, handler_ptr);
            }
        }
        receiver
            .recv()
            .map_err(|_| CalendarError::Runtime("calendar access request did not complete".into()))
    }

    pub fn list_calendars() -> Result<Vec<CalendarInfo>, CalendarError> {
        let store = unsafe { EKEventStore::new() };
        let calendars = unsafe { store.calendarsForEntityType(EKEntityType::Event) };
        Ok(calendars
            .iter()
            .map(|calendar| describe_calendar(&calendar))
            .collect())
    }

    pub fn list_events(
        start_ms: f64,
        end_ms: f64,
        calendar_ids: &[String],
    ) -> Result<Vec<CalendarEvent>, CalendarError> {
        if calendar_ids.is_empty()
            || !start_ms.is_finite()
            || !end_ms.is_finite()
            || end_ms < start_ms
        {
            return Ok(Vec::new());
        }
        let store = unsafe { EKEventStore::new() };
        let calendars: Vec<Retained<EKCalendar>> = calendar_ids
            .iter()
            .filter_map(|id| unsafe { store.calendarWithIdentifier(&NSString::from_str(id)) })
            .collect();
        if calendars.is_empty() {
            return Ok(Vec::new());
        }
        let calendar_array = NSArray::from_retained_slice(&calendars);

        let mut results = Vec::new();
        let mut seen: HashSet<(String, i64, String)> = HashSet::new();
        let mut chunk_start = start_ms;
        loop {
            let chunk_end = (chunk_start + MAX_PREDICATE_WINDOW_MS).min(end_ms);
            let start = NSDate::dateWithTimeIntervalSince1970(chunk_start / 1000.0);
            let end = NSDate::dateWithTimeIntervalSince1970(chunk_end / 1000.0);
            let predicate = unsafe {
                store.predicateForEventsWithStartDate_endDate_calendars(
                    &start,
                    &end,
                    Some(&calendar_array),
                )
            };
            let events = unsafe { store.eventsMatchingPredicate(&predicate) };
            for event in events.iter() {
                let described = describe_event(&event);
                let dedupe_key = (
                    described.id.clone(),
                    described.starts_at.round() as i64,
                    described.calendar_id.clone(),
                );
                if seen.insert(dedupe_key) {
                    results.push(described);
                }
            }
            if chunk_end >= end_ms {
                break;
            }
            chunk_start = chunk_end;
        }

        results.sort_by(|a, b| {
            a.starts_at
                .total_cmp(&b.starts_at)
                .then_with(|| a.ends_at.total_cmp(&b.ends_at))
                .then_with(|| a.id.cmp(&b.id))
                .then_with(|| a.calendar_id.cmp(&b.calendar_id))
        });
        Ok(results)
    }

    pub fn open_system_settings() -> Result<(), CalendarError> {
        let status = Command::new("open")
            .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Calendars")
            .status()
            .map_err(|err| {
                CalendarError::Runtime(format!("could not launch System Settings: {err}"))
            })?;
        if status.success() {
            Ok(())
        } else {
            Err(CalendarError::Runtime(format!(
                "System Settings exited with status {status}"
            )))
        }
    }

    pub fn install_change_observer<F>(on_change: F)
    where
        F: Fn() + Send + Sync + 'static,
    {
        let store = unsafe { EKEventStore::new() };
        let store_object: &AnyObject = &store;
        let block = RcBlock::new(move |_notification: NonNull<NSNotification>| {
            on_change();
        });
        let center = NSNotificationCenter::defaultCenter();
        let token = unsafe {
            center.addObserverForName_object_queue_usingBlock(
                Some(EKEventStoreChangedNotification),
                Some(store_object),
                None,
                &block,
            )
        };
        std::mem::forget(token);
        std::mem::forget(store);
    }

    fn describe_calendar(calendar: &EKCalendar) -> CalendarInfo {
        let id: Option<Retained<NSString>> =
            unsafe { objc2::msg_send![calendar, calendarIdentifier] };
        let title: Option<Retained<NSString>> = unsafe { objc2::msg_send![calendar, title] };
        let source = unsafe { calendar.source() }
            .and_then(|src| {
                let src_title: Option<Retained<NSString>> =
                    unsafe { objc2::msg_send![&*src, title] };
                src_title.map(|s| s.to_string())
            })
            .unwrap_or_default();
        let calendar_type = match unsafe { calendar.r#type() } {
            EKCalendarType::Local => CalendarType::Local,
            EKCalendarType::CalDAV => CalendarType::CalDav,
            EKCalendarType::Exchange => CalendarType::Exchange,
            EKCalendarType::Subscription => CalendarType::Subscription,
            EKCalendarType::Birthday => CalendarType::Birthday,
            _ => CalendarType::Unknown,
        };
        CalendarInfo {
            id: id.map(|s| s.to_string()).unwrap_or_default(),
            title: title.map(|s| s.to_string()).unwrap_or_default(),
            source,
            color: calendar_color_hex(calendar),
            is_subscribed: unsafe { calendar.isSubscribed() },
            allows_content_modifications: unsafe { calendar.allowsContentModifications() },
            calendar_type,
        }
    }

    fn calendar_color_hex(calendar: &EKCalendar) -> Option<String> {
        let color: Option<Retained<NSColor>> = unsafe { objc2::msg_send![calendar, color] };
        let color = color?;
        let srgb = color.colorUsingColorSpace(&NSColorSpace::sRGBColorSpace())?;
        let to_byte = |component: f64| (component.clamp(0.0, 1.0) * 255.0).round() as u8;
        Some(format!(
            "#{:02x}{:02x}{:02x}",
            to_byte(srgb.redComponent()),
            to_byte(srgb.greenComponent()),
            to_byte(srgb.blueComponent()),
        ))
    }

    fn describe_event(event: &EKEvent) -> CalendarEvent {
        // Several Objective-C properties are declared non-null in headers but
        // can be nil on synced third-party events in the wild; read them
        // nullably via `msg_send!` rather than risking an objc2 unwrap panic.
        let title: Option<Retained<NSString>> = unsafe { objc2::msg_send![event, title] };
        let identifier = unsafe { event.eventIdentifier() }
            .map(|id| id.to_string())
            .unwrap_or_else(|| {
                let fallback: Option<Retained<NSString>> =
                    unsafe { objc2::msg_send![event, calendarItemIdentifier] };
                fallback.map(|id| id.to_string()).unwrap_or_default()
            });

        let (calendar_id, calendar_title, calendar_source, calendar_color) =
            match unsafe { event.calendar() } {
                Some(calendar) => {
                    let info = describe_calendar(&calendar);
                    (info.id, info.title, info.source, info.color)
                }
                None => (String::new(), String::new(), String::new(), None),
            };

        let start_date: Option<Retained<NSDate>> = unsafe { objc2::msg_send![event, startDate] };
        let end_date: Option<Retained<NSDate>> = unsafe { objc2::msg_send![event, endDate] };
        let starts_at = start_date
            .map(|d| d.timeIntervalSince1970() * 1000.0)
            .unwrap_or(0.0);
        let ends_at = end_date
            .map(|d| d.timeIntervalSince1970() * 1000.0)
            .unwrap_or(starts_at);

        let location: Option<Retained<NSString>> = unsafe { objc2::msg_send![event, location] };
        let location = location
            .map(|s| s.to_string())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let url: Option<Retained<NSURL>> = unsafe { objc2::msg_send![event, URL] };
        let url = url
            .and_then(|u| u.absoluteString())
            .map(|s| s.to_string())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let notes: Option<Retained<NSString>> = unsafe { objc2::msg_send![event, notes] };
        let notes = notes
            .map(|s| s.to_string())
            .filter(|s| !s.trim().is_empty());

        let organizer = unsafe { event.organizer() }.map(|org| describe_attendee(&org));
        let attendees = unsafe { event.attendees() }
            .map(|list| {
                list.iter()
                    .map(|attendee| describe_attendee(&attendee))
                    .collect()
            })
            .unwrap_or_default();

        let availability = match unsafe { event.availability() } {
            EKEventAvailability::Busy => CalendarAvailability::Busy,
            EKEventAvailability::Free => CalendarAvailability::Free,
            EKEventAvailability::Tentative => CalendarAvailability::Tentative,
            EKEventAvailability::Unavailable => CalendarAvailability::Unavailable,
            _ => CalendarAvailability::NotSupported,
        };

        CalendarEvent {
            id: identifier,
            calendar_id,
            calendar_title,
            calendar_source,
            calendar_color,
            title: title.map(|t| t.to_string()).unwrap_or_default(),
            starts_at,
            ends_at,
            all_day: unsafe { event.isAllDay() },
            recurring: unsafe { event.hasRecurrenceRules() },
            availability,
            canceled: unsafe { event.status() } == EKEventStatus::Canceled,
            location,
            url,
            notes,
            organizer,
            attendees,
        }
    }

    fn describe_attendee(attendee: &EKParticipant) -> CalendarAttendee {
        let url: Option<Retained<NSURL>> = unsafe { objc2::msg_send![attendee, URL] };
        let address = url
            .and_then(|u| u.absoluteString())
            .map(|absolute| absolute.to_string());
        let email = address.as_deref().and_then(extract_mailto_email);
        let name = unsafe { attendee.name() }
            .map(|name| name.to_string())
            .filter(|name| !name.trim().is_empty())
            .or_else(|| email.clone())
            .or(address)
            .unwrap_or_default();
        let status = match unsafe { attendee.participantStatus() } {
            EKParticipantStatus::Accepted => CalendarAttendeeStatus::Accepted,
            EKParticipantStatus::Declined => CalendarAttendeeStatus::Declined,
            EKParticipantStatus::Tentative => CalendarAttendeeStatus::Tentative,
            EKParticipantStatus::Pending => CalendarAttendeeStatus::Pending,
            _ => CalendarAttendeeStatus::Unknown,
        };
        CalendarAttendee {
            name,
            email,
            is_current_user: unsafe { attendee.isCurrentUser() },
            is_person: unsafe { attendee.participantType() } == EKParticipantType::Person,
            status,
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use crate::{CalendarAuthorizationStatus, CalendarError, CalendarEvent, CalendarInfo};

    fn unsupported<T>() -> Result<T, CalendarError> {
        Err(CalendarError::Unsupported(
            "calendar integration is only available on macOS".into(),
        ))
    }

    pub fn authorization_status() -> CalendarAuthorizationStatus {
        CalendarAuthorizationStatus::Unsupported
    }

    pub fn request_access() -> Result<bool, CalendarError> {
        unsupported()
    }

    pub fn list_calendars() -> Result<Vec<CalendarInfo>, CalendarError> {
        unsupported()
    }

    pub fn list_events(
        _start_ms: f64,
        _end_ms: f64,
        _calendar_ids: &[String],
    ) -> Result<Vec<CalendarEvent>, CalendarError> {
        unsupported()
    }

    pub fn open_system_settings() -> Result<(), CalendarError> {
        unsupported()
    }

    pub fn install_change_observer<F>(_on_change: F)
    where
        F: Fn() + Send + Sync + 'static,
    {
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn authorization_status_serializes_as_camel_case() {
        assert_eq!(
            serde_json::to_value(CalendarAuthorizationStatus::NotDetermined).unwrap(),
            json!("notDetermined")
        );
        assert_eq!(
            serde_json::to_value(CalendarAuthorizationStatus::Restricted).unwrap(),
            json!("restricted")
        );
        assert_eq!(
            serde_json::to_value(CalendarAuthorizationStatus::Denied).unwrap(),
            json!("denied")
        );
        assert_eq!(
            serde_json::to_value(CalendarAuthorizationStatus::FullAccess).unwrap(),
            json!("fullAccess")
        );
        assert_eq!(
            serde_json::to_value(CalendarAuthorizationStatus::WriteOnly).unwrap(),
            json!("writeOnly")
        );
        assert_eq!(
            serde_json::to_value(CalendarAuthorizationStatus::Unsupported).unwrap(),
            json!("unsupported")
        );
    }

    #[test]
    fn calendar_info_and_event_json_match_shared_contract() {
        let cal = CalendarInfo {
            id: "cal-1".into(),
            title: "Work".into(),
            source: "Google".into(),
            color: Some("#2563eb".into()),
            is_subscribed: false,
            allows_content_modifications: true,
            calendar_type: CalendarType::CalDav,
        };
        assert_eq!(
            serde_json::to_value(&cal).unwrap(),
            json!({
                "id": "cal-1",
                "title": "Work",
                "source": "Google",
                "color": "#2563eb",
                "isSubscribed": false,
                "allowsContentModifications": true,
                "calendarType": "calDav",
            })
        );

        let organizer = CalendarAttendee {
            name: "Alex".into(),
            email: Some("alex@example.com".into()),
            is_current_user: true,
            is_person: true,
            status: CalendarAttendeeStatus::Accepted,
        };
        let event = CalendarEvent {
            id: "evt-1".into(),
            calendar_id: "cal-1".into(),
            calendar_title: "Work".into(),
            calendar_source: "Google".into(),
            calendar_color: Some("#2563eb".into()),
            title: "Design review".into(),
            starts_at: 1_764_590_400_000.0,
            ends_at: 1_764_594_000_000.0,
            all_day: false,
            recurring: true,
            availability: CalendarAvailability::NotSupported,
            canceled: false,
            location: Some("Zoom".into()),
            url: Some("https://zoom.us/j/123".into()),
            notes: Some("Bring mocks".into()),
            organizer: Some(organizer.clone()),
            attendees: vec![organizer],
        };
        let value = serde_json::to_value(&event).unwrap();
        assert_eq!(value["calendarId"], "cal-1");
        assert_eq!(value["calendarTitle"], "Work");
        assert_eq!(value["calendarSource"], "Google");
        assert_eq!(value["calendarColor"], "#2563eb");
        assert_eq!(value["startsAt"], 1_764_590_400_000.0);
        assert_eq!(value["endsAt"], 1_764_594_000_000.0);
        assert_eq!(value["allDay"], false);
        assert_eq!(value["recurring"], true);
        assert_eq!(value["availability"], "notSupported");
        assert_eq!(value["canceled"], false);
        assert_eq!(value["location"], "Zoom");
        assert_eq!(value["url"], "https://zoom.us/j/123");
        assert_eq!(value["notes"], "Bring mocks");
        assert_eq!(value["organizer"]["isCurrentUser"], true);
        assert_eq!(value["organizer"]["isPerson"], true);
        assert_eq!(value["organizer"]["status"], "accepted");
        assert_eq!(value["attendees"][0]["email"], "alex@example.com");

        let roundtrip: CalendarEvent = serde_json::from_value(value).unwrap();
        assert_eq!(roundtrip, event);
    }

    #[test]
    fn default_selected_calendar_ids_excludes_subscribed_readonly_and_birthdays() {
        let calendars = vec![
            CalendarInfo {
                id: "own-work".into(),
                title: "alex@company.com".into(),
                source: "Google".into(),
                color: None,
                is_subscribed: false,
                allows_content_modifications: true,
                calendar_type: CalendarType::CalDav,
            },
            CalendarInfo {
                id: "shared-readonly".into(),
                title: "Partner".into(),
                source: "Google".into(),
                color: None,
                is_subscribed: false,
                allows_content_modifications: false,
                calendar_type: CalendarType::CalDav,
            },
            CalendarInfo {
                id: "holidays".into(),
                title: "US Holidays".into(),
                source: "Subscribed".into(),
                color: None,
                is_subscribed: true,
                allows_content_modifications: true,
                calendar_type: CalendarType::Subscription,
            },
            CalendarInfo {
                id: "birthdays".into(),
                title: "Birthdays".into(),
                source: "Other".into(),
                color: None,
                is_subscribed: false,
                allows_content_modifications: true,
                calendar_type: CalendarType::Birthday,
            },
        ];
        assert_eq!(default_selected_calendar_ids(&calendars), vec!["own-work"]);
    }

    #[test]
    fn extract_mailto_email_handles_case_and_blanks() {
        assert_eq!(
            extract_mailto_email("mailto:alice@example.com"),
            Some("alice@example.com".into())
        );
        assert_eq!(
            extract_mailto_email("MAILTO:Bob@Example.com "),
            Some("Bob@Example.com".into())
        );
        assert_eq!(extract_mailto_email("mailto:"), None);
        assert_eq!(extract_mailto_email("https://example.com"), None);
        assert_eq!(extract_mailto_email("こんにちは@example.com"), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn empty_calendar_list_or_inverted_range_returns_empty() {
        assert_eq!(list_events(1000.0, 2000.0, &[]).unwrap(), Vec::new());
        assert_eq!(
            list_events(2000.0, 1000.0, &["cal-1".into()]).unwrap(),
            Vec::new()
        );
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn non_macos_returns_unsupported() {
        assert_eq!(
            authorization_status(),
            CalendarAuthorizationStatus::Unsupported
        );
        assert!(matches!(
            list_calendars(),
            Err(CalendarError::Unsupported(_))
        ));
        assert!(matches!(
            list_events(1000.0, 2000.0, &[]),
            Err(CalendarError::Unsupported(_))
        ));
    }
}
