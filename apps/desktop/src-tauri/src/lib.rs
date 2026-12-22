//! The Local Brain desktop shell (Tauri 2). Rust owns the durable SQLite
//! connection, the brain registry, the embedding runtime, and the local CLI AI
//! runner; the React frontend reaches them only through the `#[tauri::command]`
//! handlers registered in [`run`]. The same `brain-schema` crate backs both this
//! shell and the `brain` CLI sidecar, so the desktop writer and CLI reader never
//! skew on schema or SQLite version.

mod blocking;
mod brains;
mod calendar;
mod cli;
mod cli_ai;
mod commands;
mod db;
mod devtools;
mod embed;
mod error;
mod fs;
mod onboarding;
mod skill;
mod window;

pub use error::{AppError, AppResult};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Resolve which brain root to open: `$BRAIN_ROOT`, then the registry's last
    // active root. If neither exists we start without a database and let the
    // chooser drive the first open, matching Reflect Open's startup lifecycle.
    let brains = brains::BrainState::load();
    let db_state = if let Some(active_root) = brains.active_root_candidate() {
        match brains::open_root_for_brain(&brains, &active_root) {
            Ok((paths, conn)) => {
                if let Err(err) = brains.register_active(&paths.root_path, None) {
                    eprintln!(
                        "Could not register active brain {} at startup: {err}",
                        paths.root_path.display()
                    );
                }
                db::DbState::new(conn, paths)
            }
            Err(err) => db::DbState::empty_with_startup_error(format!(
                "Could not open the remembered brain at {}: {err}",
                active_root.display()
            )),
        }
    } else {
        db::DbState::empty()
    };
    if let Err(err) = skill::sync_brain_manifest(&db_state, &brains) {
        eprintln!("Could not sync agent skill brain manifest at startup: {err}");
    }

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init());

    // Auto-update is desktop-only: the updater verifies payloads against the
    // minisign public key in tauri.conf.json, and process handles relaunch.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init());

    builder
        .manage(db_state)
        .manage(brains)
        .manage(embed::EmbedState::default())
        .manage(cli_ai::CliAiState::default())
        .invoke_handler(tauri::generate_handler![
            commands::app_version,
            commands::database_path,
            devtools::toggle_devtools,
            window::set_window_appearance,
            cli::cli_status,
            cli::cli_install,
            cli::cli_uninstall,
            cli_ai::cli_ai_detect,
            cli_ai::cli_ai_start,
            cli_ai::cli_ai_cancel,
            skill::skill_status,
            skill::skill_install,
            skill::skill_uninstall,
            db::active_database_identity,
            db::db_query,
            db::db_execute,
            db::db_batch,
            onboarding::setup_environment,
            onboarding::sync_run_report,
            brains::list_brains,
            brains::active_brain,
            brains::open_brain,
            brains::create_brain,
            brains::rename_brain,
            brains::set_brain_color,
            brains::forget_brain,
            brains::reveal_brain,
            embed::embed_status,
            embed::embed_database_identity,
            embed::embed_ensure,
            embed::embed_query,
            embed::embed_chunks,
            embed::embed_delete,
            embed::embed_clear,
            fs::read_text_file,
            fs::read_text_folder,
            calendar::calendar_authorization_status,
            calendar::calendar_request_access,
            calendar::calendar_list_calendars,
            calendar::calendar_list_events,
            calendar::calendar_open_system_settings,
        ])
        .run(tauri::generate_context!())
        .expect("error while running the Local Brain application");
}
