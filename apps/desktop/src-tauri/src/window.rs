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
/// `NSVisualEffectView` (`Popover`, `Active`). On other platforms, only
/// `set_theme` is applied and translucency is a clean no-op.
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

#[cfg(target_os = "macos")]
const MACOS_VIBRANCY_MATERIAL: window_vibrancy::NSVisualEffectMaterial =
    window_vibrancy::NSVisualEffectMaterial::Popover;

#[cfg(target_os = "macos")]
const MACOS_VIBRANCY_STATE: window_vibrancy::NSVisualEffectState =
    window_vibrancy::NSVisualEffectState::Active;

/// Apply or remove the macOS `NSVisualEffectView` vibrancy backdrop on the main thread.
///
/// Uses `window_vibrancy` directly rather than `window.set_effects(...)` because
/// Tauri 2.11's `set_effects(None)` is a no-op on macOS and repeated
/// `set_effects(Some(...))` calls stack duplicate `NSVisualEffectView` subviews.
/// Clearing first in a single main-thread dispatch guarantees idempotent toggles.
///
/// Uses `Popover` + `Active` rather than `Sidebar` + `FollowsWindowActiveState`
/// because macOS 26/27 renders `Sidebar` nearly opaque behind webviews and drops
/// `FollowsWindowActiveState` to flat grey whenever the window loses focus
/// (unfocused dimming is already handled in CSS via `data-window-focused`).
#[cfg(target_os = "macos")]
fn apply_macos_translucency(window: &WebviewWindow, translucent: bool) -> AppResult<()> {
    let handle = window.clone();
    window
        .run_on_main_thread(move || {
            // Drain all tagged blur subviews (including the one created from
            // `tauri.conf.json` `windowEffects` at launch) so toggles never stack.
            while matches!(window_vibrancy::clear_vibrancy(&handle), Ok(true)) {}

            if translucent {
                if let Err(err) = window_vibrancy::apply_vibrancy(
                    &handle,
                    MACOS_VIBRANCY_MATERIAL,
                    Some(MACOS_VIBRANCY_STATE),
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

    #[test]
    fn tauri_conf_window_effects_match_runtime_vibrancy() {
        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json"))
            .expect("valid tauri.conf.json");
        let window_effects = &config["app"]["windows"][0]["windowEffects"];
        #[cfg(target_os = "macos")]
        {
            assert_eq!(
                MACOS_VIBRANCY_MATERIAL,
                window_vibrancy::NSVisualEffectMaterial::Popover
            );
            assert_eq!(
                MACOS_VIBRANCY_STATE,
                window_vibrancy::NSVisualEffectState::Active
            );
        }
        assert_eq!(window_effects["effects"], serde_json::json!(["popover"]));
        assert_eq!(window_effects["state"], serde_json::json!("active"));
    }

    /// Chat renders model output, so a remote image URL in it would send data out
    /// without a click.
    #[test]
    fn tauri_conf_csp_blocks_remote_images() {
        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json"))
            .expect("valid tauri.conf.json");
        let csp = config["app"]["security"]["csp"].as_str().unwrap();
        let img_src = csp
            .split(';')
            .map(str::trim)
            .find_map(|directive| directive.strip_prefix("img-src "))
            .expect("img-src directive");
        assert_eq!(img_src, "'self' blob: data: asset:");
    }
}
