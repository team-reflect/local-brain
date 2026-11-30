//! Native window appearance and macOS vibrancy controls for the desktop shell.
//!
//! Keeps the native `NSWindow` appearance (`light` | `dark` | OS default) and
//! macOS `NSVisualEffectView` backdrop translucency synchronized with the
//! frontend theme and surface preferences.

use tauri::{Theme, WebviewWindow};

use crate::{AppError, AppResult};

/// Parse a frontend window theme string into a `tauri::Theme` override.
///
/// `None` and `"system"` return `Ok(None)` so the window follows the OS
/// appearance. `"light"` and `"dark"` force the respective native appearance.
pub(crate) fn parse_window_theme(theme: Option<&str>) -> AppResult<Option<Theme>> {
    match theme {
        None | Some("system") => Ok(None),
        Some("light") => Ok(Some(Theme::Light)),
        Some("dark") => Ok(Some(Theme::Dark)),
        Some(other) => Err(AppError::parse(format!(
            "unknown window theme: {other} (expected \"system\", \"light\", or \"dark\")"
        ))),
    }
}

/// Synchronize the calling window's native theme and macOS backdrop vibrancy.
///
/// On macOS, toggling `translucent` adds or removes the tagged behind-window
/// `NSVisualEffectView` (`HudWindow`, `FollowsWindowActiveState`). On other
/// platforms, only `set_theme` is applied and translucency is a clean no-op.
#[tauri::command]
pub fn set_window_appearance(
    window: WebviewWindow,
    theme: Option<String>,
    translucent: bool,
) -> AppResult<()> {
    let parsed_theme = parse_window_theme(theme.as_deref())?;
    window
        .set_theme(parsed_theme)
        .map_err(|err| AppError::unknown(format!("could not set window theme: {err}")))?;

    #[cfg(target_os = "macos")]
    apply_macos_translucency(&window, translucent)?;

    #[cfg(not(target_os = "macos"))]
    let _ = translucent;

    Ok(())
}

/// Apply or remove the macOS `NSVisualEffectView` vibrancy backdrop on the main thread.
///
/// Uses `window_vibrancy` directly rather than `window.set_effects(...)` because
/// Tauri 2.11's `set_effects(None)` is a no-op on macOS and repeated
/// `set_effects(Some(...))` calls stack duplicate `NSVisualEffectView` subviews.
/// Clearing first in a single main-thread dispatch guarantees idempotent toggles.
#[cfg(target_os = "macos")]
fn apply_macos_translucency(window: &WebviewWindow, translucent: bool) -> AppResult<()> {
    use window_vibrancy::{NSVisualEffectMaterial, NSVisualEffectState};

    let handle = window.clone();
    window
        .run_on_main_thread(move || {
            // Drain all tagged blur subviews (including the one created from
            // `tauri.conf.json` `windowEffects` at launch) so toggles never stack.
            while matches!(window_vibrancy::clear_vibrancy(&handle), Ok(true)) {}

            if translucent {
                if let Err(err) = window_vibrancy::apply_vibrancy(
                    &handle,
                    NSVisualEffectMaterial::HudWindow,
                    Some(NSVisualEffectState::FollowsWindowActiveState),
                    None,
                ) {
                    eprintln!("Could not apply macOS window vibrancy: {err}");
                }
            }
        })
        .map_err(|err| AppError::unknown(format!("could not update window vibrancy: {err}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_window_theme_accepts_none_and_system() {
        assert_eq!(parse_window_theme(None).unwrap(), None);
        assert_eq!(parse_window_theme(Some("system")).unwrap(), None);
    }

    #[test]
    fn parse_window_theme_accepts_light_and_dark() {
        assert_eq!(
            parse_window_theme(Some("light")).unwrap(),
            Some(Theme::Light)
        );
        assert_eq!(parse_window_theme(Some("dark")).unwrap(), Some(Theme::Dark));
    }

    #[test]
    fn parse_window_theme_rejects_unknown_values() {
        let err = parse_window_theme(Some("sepia")).unwrap_err();
        assert!(matches!(err, AppError::Parse { .. }));

        let empty = parse_window_theme(Some("")).unwrap_err();
        assert!(matches!(empty, AppError::Parse { .. }));

        let uppercase = parse_window_theme(Some("Dark")).unwrap_err();
        assert!(matches!(uppercase, AppError::Parse { .. }));
    }
}
