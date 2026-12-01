//! Provider-key storage in the OS keychain (Plan 08 privacy boundary).
//!
//! Provider keys belong in the OS keychain, never in a `settings` row. On macOS
//! (the launch target) we call Security.framework directly via
//! `security-framework` so secrets never cross process arguments (`ps` / audit
//! logs) and `$PATH` / flag injection is impossible. The key is read into
//! memory only when a model call is about to be made; existence checks
//! (`keychain_has`) query item metadata without `kSecReturnData`.
//!
//! The service is the app identifier; the account is the provider id (e.g.
//! `anthropic`), so multiple providers can each hold a key.

#[cfg(target_os = "macos")]
use security_framework::item::{ItemClass, ItemSearchOptions};
#[cfg(target_os = "macos")]
use security_framework::passwords::{
    delete_generic_password, get_generic_password, set_generic_password,
};

use crate::error::{AppError, AppResult};

#[cfg(target_os = "macos")]
const SERVICE: &str = "app.localbrain.desktop";

/// macOS `OSStatus` for `errSecItemNotFound` — the only error status that means
/// "no such item" rather than a real keychain failure (locked, denied, …).
#[cfg(any(target_os = "macos", test))]
const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;

/// Validate a keychain account identifier. Rejects empty, whitespace-only, or
/// control-character-bearing strings.
fn validate_account(account: &str) -> AppResult<&str> {
    if account.trim().is_empty() {
        return Err(AppError::parse("keychain account must not be empty"));
    }
    if account.chars().any(char::is_control) {
        return Err(AppError::parse(
            "keychain account must not contain control characters",
        ));
    }
    Ok(account)
}

#[cfg(any(target_os = "macos", test))]
fn decode_secret_bytes(bytes: Vec<u8>) -> AppResult<Option<String>> {
    let secret = String::from_utf8(bytes)
        .map_err(|err| AppError::parse(format!("keychain secret is not valid UTF-8: {err}")))?;
    Ok(if secret.is_empty() {
        None
    } else {
        Some(secret)
    })
}

#[cfg(any(target_os = "macos", test))]
fn map_get_error(code: i32, message: &str) -> AppResult<Option<String>> {
    if code == ERR_SEC_ITEM_NOT_FOUND {
        Ok(None)
    } else {
        // A locked keychain or denied access must surface, not look like "no key".
        Err(AppError::io(format!("keychain read failed: {message}")))
    }
}

#[cfg(any(target_os = "macos", test))]
fn map_has_error(code: i32, message: &str) -> AppResult<bool> {
    if code == ERR_SEC_ITEM_NOT_FOUND {
        Ok(false)
    } else {
        Err(AppError::io(format!("keychain lookup failed: {message}")))
    }
}

#[cfg(any(target_os = "macos", test))]
fn map_delete_error(code: i32, message: &str) -> AppResult<()> {
    if code == ERR_SEC_ITEM_NOT_FOUND {
        // Nothing was stored — leaves the account with no key.
        Ok(())
    } else {
        // A real failure (locked, denied) would leave the secret behind; surface it
        // so a "Clear key" action can't silently appear to succeed.
        Err(AppError::io(format!("keychain delete failed: {message}")))
    }
}

fn keychain_set_blocking(account: &str, secret: &str) -> AppResult<()> {
    let account = validate_account(account)?;
    #[cfg(target_os = "macos")]
    {
        set_generic_password(SERVICE, account, secret.as_bytes())
            .map_err(|err| AppError::io(format!("keychain write failed: {err}")))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (account, secret);
        Err(AppError::io(
            "keychain storage is only implemented on macOS",
        ))
    }
}

fn keychain_get_blocking(account: &str) -> AppResult<Option<String>> {
    let account = validate_account(account)?;
    #[cfg(target_os = "macos")]
    {
        match get_generic_password(SERVICE, account) {
            Ok(bytes) => decode_secret_bytes(bytes),
            Err(err) => map_get_error(err.code(), &err.to_string()),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = account;
        Ok(None)
    }
}

fn keychain_has_blocking(account: &str) -> AppResult<bool> {
    let account = validate_account(account)?;
    #[cfg(target_os = "macos")]
    {
        // Metadata-only lookup: `load_attributes(true)` without `load_data(true)`
        // checks existence via `SecItemCopyMatching` without `kSecReturnData`, so
        // secret bytes are never loaded into memory.
        match ItemSearchOptions::new()
            .class(ItemClass::generic_password())
            .service(SERVICE)
            .account(account)
            .load_attributes(true)
            .limit(1)
            .search()
        {
            Ok(results) => Ok(!results.is_empty()),
            Err(err) => map_has_error(err.code(), &err.to_string()),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = account;
        Ok(false)
    }
}

fn keychain_delete_blocking(account: &str) -> AppResult<()> {
    let account = validate_account(account)?;
    #[cfg(target_os = "macos")]
    {
        match delete_generic_password(SERVICE, account) {
            Ok(()) => Ok(()),
            Err(err) => map_delete_error(err.code(), &err.to_string()),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = account;
        Ok(())
    }
}

/// Store (or replace) a provider key in the OS keychain.
#[tauri::command]
pub async fn keychain_set(account: String, secret: String) -> AppResult<()> {
    tauri::async_runtime::spawn_blocking(move || keychain_set_blocking(&account, &secret))
        .await
        .map_err(|err| AppError::io(format!("keychain write task panicked: {err}")))?
}

/// Read a provider key. Returns `None` when no key is stored for the account.
#[tauri::command]
pub async fn keychain_get(account: String) -> AppResult<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || keychain_get_blocking(&account))
        .await
        .map_err(|err| AppError::io(format!("keychain read task panicked: {err}")))?
}

/// Whether a key is stored for the account (metadata-only lookup on macOS).
#[tauri::command]
pub async fn keychain_has(account: String) -> AppResult<bool> {
    tauri::async_runtime::spawn_blocking(move || keychain_has_blocking(&account))
        .await
        .map_err(|err| AppError::io(format!("keychain lookup task panicked: {err}")))?
}

/// Delete a provider key. Succeeds even if no key was stored.
#[tauri::command]
pub async fn keychain_delete(account: String) -> AppResult<()> {
    tauri::async_runtime::spawn_blocking(move || keychain_delete_blocking(&account))
        .await
        .map_err(|err| AppError::io(format!("keychain delete task panicked: {err}")))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_account_rejects_empty_whitespace_and_control_chars() {
        for invalid in [
            "",
            "   ",
            "\t\n",
            "anthropic\n",
            "open\0ai",
            "key\rname",
            "bad\x1bseq",
        ] {
            let err = validate_account(invalid).unwrap_err();
            assert!(
                matches!(err, AppError::Parse { .. }),
                "expected Parse error for {invalid:?}, got {err:?}"
            );
        }
    }

    #[test]
    fn validate_account_accepts_valid_provider_ids() {
        for valid in [
            "anthropic",
            "openai",
            "google-gemini",
            "provider.v1:default",
            "-hyphen-safe",
        ] {
            assert_eq!(validate_account(valid).unwrap(), valid);
        }
    }

    #[test]
    fn blocking_entrypoints_reject_invalid_accounts_before_keychain_access() {
        assert!(matches!(
            keychain_set_blocking("", "secret"),
            Err(AppError::Parse { .. })
        ));
        assert!(matches!(
            keychain_get_blocking("   "),
            Err(AppError::Parse { .. })
        ));
        assert!(matches!(
            keychain_has_blocking("bad\naccount"),
            Err(AppError::Parse { .. })
        ));
        assert!(matches!(
            keychain_delete_blocking("\0"),
            Err(AppError::Parse { .. })
        ));
    }

    #[test]
    fn decode_secret_bytes_preserves_trailing_spaces_and_handles_empty_or_invalid_utf8() {
        assert_eq!(decode_secret_bytes(Vec::new()).unwrap(), None);
        assert_eq!(
            decode_secret_bytes(b"sk-test-123  ".to_vec()).unwrap(),
            Some("sk-test-123  ".to_string())
        );
        assert!(matches!(
            decode_secret_bytes(vec![0xff, 0xfe]),
            Err(AppError::Parse { .. })
        ));
    }

    #[test]
    fn error_mappers_distinguish_not_found_from_keychain_failures() {
        assert_eq!(
            map_get_error(ERR_SEC_ITEM_NOT_FOUND, "not found").unwrap(),
            None
        );
        assert!(matches!(
            map_get_error(-25293, "auth failed"),
            Err(AppError::Io { .. })
        ));

        assert!(!map_has_error(ERR_SEC_ITEM_NOT_FOUND, "not found").unwrap());
        assert!(matches!(
            map_has_error(-25293, "auth failed"),
            Err(AppError::Io { .. })
        ));

        map_delete_error(ERR_SEC_ITEM_NOT_FOUND, "not found").unwrap();
        assert!(matches!(
            map_delete_error(-25293, "auth failed"),
            Err(AppError::Io { .. })
        ));
    }
}
