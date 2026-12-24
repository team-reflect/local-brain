//! Off-thread execution for commands that touch disk, SQLite, or subprocesses.

use crate::error::{AppError, AppResult};

/// Run `f` on the blocking thread pool and return its result, reporting a
/// panicked worker as an `io` error that names `task`.
pub(crate) async fn run_blocking<T, F>(task: &str, f: F) -> AppResult<T>
where
    F: FnOnce() -> AppResult<T> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|err| AppError::io(format!("{task} task panicked: {err}")))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn returns_the_closure_result_and_names_a_panicked_task() {
        let ok = tauri::async_runtime::block_on(run_blocking("demo", || Ok(7)));
        assert_eq!(ok.unwrap(), 7);

        let err = tauri::async_runtime::block_on(run_blocking("demo", || {
            Err::<(), _>(AppError::parse("bad input"))
        }))
        .unwrap_err();
        assert!(matches!(err, AppError::Parse { ref message } if message == "bad input"));

        let err = tauri::async_runtime::block_on(run_blocking("demo", || -> AppResult<()> {
            panic!("boom")
        }))
        .unwrap_err();
        assert!(
            matches!(err, AppError::Io { ref message } if message.starts_with("demo task panicked: "))
        );
    }
}
