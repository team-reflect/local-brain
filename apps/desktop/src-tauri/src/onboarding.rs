//! Read-only setup hints and optional agent-written run status. No scheduler access.
use crate::db::DbState;
use crate::error::{AppError, AppResult};
use serde::Serialize;
use std::io::{ErrorKind, Read};
use std::path::Path;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupEnvironment {
    home: Option<String>,
    antigravity_installed: bool,
}

/// Discover the user's home and standard macOS app locations without opening any app.
#[tauri::command]
pub fn setup_environment() -> AppResult<SetupEnvironment> {
    let home = dirs::home_dir();
    let installed = Path::new("/Applications/Antigravity.app").is_dir()
        || home
            .as_ref()
            .is_some_and(|dir| dir.join("Applications/Antigravity.app").is_dir());
    Ok(SetupEnvironment {
        home: home.and_then(|dir| dir.to_str().map(str::to_owned)),
        antigravity_installed: installed,
    })
}

/// Read only the active brain's small, optional status file. The webview validates its fields.
#[tauri::command]
pub async fn sync_run_report(
    db: tauri::State<'_, DbState>,
    root_path: String,
) -> AppResult<Option<String>> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let root = db.active_root_path()?;
        if root != Path::new(&root_path) {
            return Err(AppError::stale("The active brain changed."));
        }
        let report = read_report(&root)?;
        if root != db.active_root_path()? {
            return Err(AppError::stale("The active brain changed."));
        }
        Ok(report)
    })
    .await
    .map_err(|err| AppError::io(err.to_string()))?
}

fn read_report(root: &Path) -> AppResult<Option<String>> {
    const LIMIT: u64 = 32 * 1024;
    let path = root.join(".local-brain/sync-report.json");
    let resolved = match path.canonicalize() {
        Ok(path) => path,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(AppError::io(err.to_string())),
    };
    if resolved != path || !resolved.is_file() {
        return Err(AppError::traversal(
            "Expected a regular sync report inside the brain.",
        ));
    }
    let mut text = String::new();
    std::fs::File::open(resolved)
        .and_then(|file| file.take(LIMIT + 1).read_to_string(&mut text))
        .map_err(|err| AppError::io(err.to_string()))?;
    if text.len() as u64 > LIMIT {
        return Err(AppError::parse("Sync report exceeds 32 KiB."));
    }
    Ok(Some(text))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn report_is_optional_bounded_and_local() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        assert_eq!(read_report(&root).unwrap(), None);
        let dir = root.join(".local-brain");
        std::fs::create_dir(&dir).unwrap();
        let file = dir.join("sync-report.json");
        std::fs::write(&file, "{}").unwrap();
        assert_eq!(read_report(&root).unwrap().as_deref(), Some("{}"));
        std::fs::write(&file, vec![b'a'; 32769]).unwrap();
        assert!(read_report(&root).is_err());
        #[cfg(unix)]
        {
            std::fs::remove_file(&file).unwrap();
            std::fs::write(root.join("other"), "{}").unwrap();
            std::os::unix::fs::symlink(root.join("other"), file).unwrap();
            assert!(read_report(&root).is_err());
        }
    }
}
