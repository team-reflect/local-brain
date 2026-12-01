//! Apple Calendar capability commands (read-only macOS EventKit).
//!
//! Thin Tauri command wrappers around `brain_calendar`. Rust owns the native
//! EventKit capability and `EKEventStoreChangedNotification` forwarding;
//! calendar selection persistence, attendee CRM enrichment, and presentation
//! live in `@local-brain/core` and the desktop UI.

use brain_calendar::{CalendarAuthorizationStatus, CalendarError, CalendarEvent, CalendarInfo};

use crate::error::{AppError, AppResult};

fn map_calendar_error(err: CalendarError) -> AppError {
    AppError::unknown(err.to_string())
}

/// Command: return the current EventKit authorization state for calendar events.
#[tauri::command]
pub fn calendar_authorization_status() -> AppResult<CalendarAuthorizationStatus> {
    Ok(brain_calendar::authorization_status())
}

/// Command: trigger the macOS Calendar permission prompt (first call only; the
/// OS remembers the answer) and resolve with whether full access was granted.
/// Runs off the main thread because completion waits on user interaction.
#[tauri::command]
pub async fn calendar_request_access() -> AppResult<bool> {
    tauri::async_runtime::spawn_blocking(brain_calendar::request_access)
        .await
        .map_err(|err| AppError::unknown(format!("calendar access task failed: {err}")))?
        .map_err(map_calendar_error)
}

/// Command: list every event calendar known to macOS Calendar across all
/// configured accounts. Also installs the `EKEventStoreChangedNotification`
/// observer once per process so the UI can refetch on `calendar:changed`.
#[tauri::command]
pub async fn calendar_list_calendars(app: tauri::AppHandle) -> AppResult<Vec<CalendarInfo>> {
    ensure_change_observer(&app);
    tauri::async_runtime::spawn_blocking(brain_calendar::list_calendars)
        .await
        .map_err(|err| AppError::unknown(format!("calendar list task failed: {err}")))?
        .map_err(map_calendar_error)
}

/// Command: list event occurrences from `calendar_ids` overlapping
/// `[start, end]` (Unix epoch milliseconds). Also installs the change observer.
#[tauri::command]
pub async fn calendar_list_events(
    app: tauri::AppHandle,
    start: f64,
    end: f64,
    calendar_ids: Vec<String>,
) -> AppResult<Vec<CalendarEvent>> {
    ensure_change_observer(&app);
    tauri::async_runtime::spawn_blocking(move || {
        brain_calendar::list_events(start, end, &calendar_ids)
    })
    .await
    .map_err(|err| AppError::unknown(format!("calendar events task failed: {err}")))?
    .map_err(map_calendar_error)
}

/// Command: open macOS System Settings directly to Privacy & Security → Calendars.
#[tauri::command]
pub fn calendar_open_system_settings() -> AppResult<()> {
    brain_calendar::open_system_settings().map_err(map_calendar_error)
}

#[cfg(target_os = "macos")]
fn ensure_change_observer(app: &tauri::AppHandle) {
    use std::sync::atomic::{AtomicBool, Ordering};
    use tauri::Emitter;

    static OBSERVER_INSTALLED: AtomicBool = AtomicBool::new(false);

    if OBSERVER_INSTALLED.swap(true, Ordering::SeqCst) {
        return;
    }
    let handle = app.clone();
    let scheduled = app.run_on_main_thread(move || {
        brain_calendar::install_change_observer(move || {
            let _ = handle.emit("calendar:changed", ());
        });
    });
    // A failed dispatch (e.g. mid-shutdown) must not mark the observer
    // installed, or the next read would never retry attaching it.
    if scheduled.is_err() {
        OBSERVER_INSTALLED.store(false, Ordering::SeqCst);
    }
}

#[cfg(not(target_os = "macos"))]
fn ensure_change_observer(_app: &tauri::AppHandle) {}
