//! Managed local agent skill installer and `brains.json` manifest sync.
//!
//! Submodules:
//! - [`catalog`]: bundled skill sources, paths, and hash/marker classification
//! - [`install`]: atomic file writes, uninstall, and snapshot rollback
//! - [`manifest`]: atomic `brains.json` sync via `brain_schema`

mod catalog;
mod install;
mod manifest;

use std::sync::{Mutex, MutexGuard};

use tauri::State;

use crate::blocking::run_blocking;
use crate::brains::{self, BrainState};
use crate::db::DbState;
use crate::error::{AppError, AppResult};
use catalog::status_for;
use install::{install_and_sync_locked, uninstall_for};

pub use catalog::SkillStatus;
pub(crate) use catalog::{runtime_paths, SkillPaths};
pub(crate) use manifest::sync_brain_manifest;

/// Serializes all skill file mutations and `brains.json` manifest syncs so
/// concurrent switches, renames, installs, and uninstalls never race.
///
/// Never acquire `DbState` or `BrainState` locks while holding `SKILL_LOCK`.
static SKILL_LOCK: Mutex<()> = Mutex::new(());

/// Held from reading the brain list until `brains.json` is written, so an older
/// list can never be written last.
///
/// Outermost lock: take it before `DbState`, `BrainState`, or `SKILL_LOCK`,
/// never while holding one of them.
static MANIFEST_LOCK: Mutex<()> = Mutex::new(());

pub(super) fn lock_manifest() -> AppResult<MutexGuard<'static, ()>> {
    MANIFEST_LOCK
        .lock()
        .map_err(|_| AppError::io("the brain manifest lock was poisoned by an earlier panic"))
}

pub(super) fn lock_skill_io() -> AppResult<MutexGuard<'static, ()>> {
    SKILL_LOCK
        .lock()
        .map_err(|_| AppError::io("the skill installer lock was poisoned by an earlier panic"))
}

#[tauri::command]
pub async fn skill_status() -> AppResult<SkillStatus> {
    run_blocking("skill status", || {
        let _guard = lock_skill_io()?;
        status_for(&runtime_paths())
    })
    .await
}

#[tauri::command]
pub async fn skill_install(
    db: State<'_, DbState>,
    brains: State<'_, BrainState>,
) -> AppResult<SkillStatus> {
    let db = db.inner().clone();
    let brains = brains.inner().clone();
    run_blocking("skill install", move || {
        // Query the brain catalogue before acquiring SKILL_LOCK so skill IO
        // never nests with DB/registry locks.
        let _manifest = lock_manifest()?;
        let infos = brains::list_brain_infos(&db, &brains)?;
        let paths = runtime_paths();
        let _guard = lock_skill_io()?;
        install_and_sync_locked(&paths, &infos)
    })
    .await
}

#[tauri::command]
pub async fn skill_uninstall() -> AppResult<SkillStatus> {
    run_blocking("skill uninstall", || {
        let paths = runtime_paths();
        let _guard = lock_skill_io()?;
        uninstall_for(&paths)
    })
    .await
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};

    use brain_schema::{read_brains_manifest, sha256_hex};
    use tempfile::TempDir;

    use super::catalog::{
        brain_manifest_target, classify_install, insert_marker, install_dir, install_target,
        managed_script_content, managed_skill_by_id, managed_skill_content, script_target,
        source_hash, status_for, ManagedSkill, SkillInstallState, SkillPaths,
        BRAIN_BACKFILL_SKILL_SOURCE, BRAIN_SKILL_SOURCE, BRAIN_SYNC_SKILL_SOURCE,
        TASK_REVIEW_SCRIPT_SOURCE,
    };
    use super::install::{
        install_and_sync_locked, install_for, restore_file_snapshot, snapshot_install_files,
        uninstall_for,
    };
    use super::manifest::{sync_brain_manifest_from_infos, sync_listed_brain_manifest};
    use super::runtime_paths;
    use crate::brains::BrainInfo;

    fn paths_for(root: &Path) -> SkillPaths {
        SkillPaths {
            supported: true,
            skills_root: root.join(".agents").join("skills"),
        }
    }

    fn brain_skill() -> &'static ManagedSkill {
        managed_skill_by_id("brain").unwrap()
    }

    fn backfill_skill() -> &'static ManagedSkill {
        managed_skill_by_id("brain-backfill").unwrap()
    }

    fn sync_skill() -> &'static ManagedSkill {
        managed_skill_by_id("brain-sync").unwrap()
    }

    fn review_skill() -> &'static ManagedSkill {
        managed_skill_by_id("brain-task-review").unwrap()
    }

    fn review_script_target(paths: &SkillPaths) -> PathBuf {
        script_target(paths, review_skill(), &review_skill().scripts[0])
    }

    fn brain_info(root: &Path, name: &str, is_active: bool) -> BrainInfo {
        BrainInfo {
            root_path: root.display().to_string(),
            database_path: root.join("brain.sqlite").display().to_string(),
            assets_path: root.join("assets").display().to_string(),
            name: name.to_string(),
            color: "indigo".to_string(),
            created_ms: 1,
            last_opened_ms: 2,
            is_active,
            schema_version: if is_active { Some(13) } else { None },
        }
    }

    #[test]
    fn runtime_manifest_target_matches_brain_schema_manifest_path() {
        let paths = runtime_paths();
        if let Some(expected) = brain_schema::brains_manifest_path() {
            assert!(paths.supported);
            assert_eq!(brain_manifest_target(&paths, brain_skill()), expected);
        }
    }

    #[test]
    fn classifies_missing_install() {
        assert_eq!(
            classify_install(
                None,
                &source_hash(brain_skill()),
                &managed_skill_content(brain_skill()),
                true
            ),
            SkillInstallState::Missing
        );
    }

    #[test]
    fn classifies_current_managed_skill() {
        let content = managed_skill_content(brain_skill());

        assert_eq!(
            classify_install(
                Some(&content),
                &source_hash(brain_skill()),
                &managed_skill_content(brain_skill()),
                true
            ),
            SkillInstallState::Current
        );
    }

    #[test]
    fn classifies_stale_managed_skill() {
        let content = insert_marker("# old skill\n", &sha256_hex(b"# old skill\n"));

        assert_eq!(
            classify_install(
                Some(&content),
                &source_hash(brain_skill()),
                &managed_skill_content(brain_skill()),
                true
            ),
            SkillInstallState::Stale
        );
    }

    #[test]
    fn classifies_user_edit_as_conflict_even_with_current_marker() {
        let mut content = managed_skill_content(brain_skill());
        content.push_str("\nUser edit\n");

        assert_eq!(
            classify_install(
                Some(&content),
                &source_hash(brain_skill()),
                &managed_skill_content(brain_skill()),
                true
            ),
            SkillInstallState::Conflict
        );
    }

    #[test]
    fn preserves_edited_skill_even_when_bundled_version_changed() {
        let content = format!(
            "{}\nUser edit\n",
            insert_marker("# old skill\n", &sha256_hex(b"# old skill\n"))
        );
        assert_eq!(
            classify_install(
                Some(&content),
                &source_hash(review_skill()),
                &managed_skill_content(review_skill()),
                true,
            ),
            SkillInstallState::Conflict
        );
    }

    #[test]
    fn classifies_unmanaged_skill_as_conflict() {
        assert_eq!(
            classify_install(
                Some(BRAIN_SKILL_SOURCE),
                &source_hash(brain_skill()),
                &managed_skill_content(brain_skill()),
                true
            ),
            SkillInstallState::Conflict
        );
    }

    #[test]
    fn installs_missing_skills() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());

        let status = install_for(&paths).unwrap();

        assert_eq!(status.install_state, SkillInstallState::Current);
        let ids: Vec<&str> = status.skills.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["brain", "brain-backfill", "brain-sync", "brain-task-review"]
        );
        assert_eq!(
            fs::read_to_string(install_target(&paths, brain_skill())).unwrap(),
            managed_skill_content(brain_skill())
        );
        assert_eq!(
            fs::read_to_string(install_target(&paths, backfill_skill())).unwrap(),
            managed_skill_content(backfill_skill())
        );
        assert_eq!(
            fs::read_to_string(install_target(&paths, sync_skill())).unwrap(),
            managed_skill_content(sync_skill())
        );
        assert_eq!(
            fs::read_to_string(install_target(&paths, review_skill())).unwrap(),
            managed_skill_content(review_skill())
        );
        let script = review_script_target(&paths);
        assert_eq!(
            fs::read_to_string(&script).unwrap(),
            managed_script_content(TASK_REVIEW_SCRIPT_SOURCE)
        );
        let output = std::process::Command::new("python3")
            .arg(script)
            .arg("--help")
            .output()
            .unwrap();
        assert!(output.status.success());
        assert!(String::from_utf8_lossy(&output.stdout).contains("snapshot"));
    }

    #[test]
    fn install_and_sync_installs_skills_and_writes_schema_manifest() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        let infos = vec![brain_info(&temp.path().join("Work"), "Work", true)];

        let status = install_and_sync_locked(&paths, &infos).unwrap();
        assert_eq!(status.install_state, SkillInstallState::Current);

        let manifest = read_brains_manifest(&brain_manifest_target(&paths, brain_skill())).unwrap();
        assert_eq!(manifest.version, brain_schema::BRAINS_MANIFEST_VERSION);
        assert_eq!(manifest.brains.len(), 1);
        assert_eq!(manifest.brains[0].name, "Work");
        assert!(manifest.brains[0].is_active);
    }

    #[test]
    fn repairs_missing_or_stale_review_script() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        install_for(&paths).unwrap();
        let target = review_script_target(&paths);

        fs::remove_file(&target).unwrap();
        assert_eq!(
            status_for(&paths).unwrap().install_state,
            SkillInstallState::Stale
        );
        assert_eq!(
            install_for(&paths).unwrap().install_state,
            SkillInstallState::Current
        );

        fs::write(&target, managed_script_content("# old version\n")).unwrap();
        assert_eq!(
            status_for(&paths).unwrap().install_state,
            SkillInstallState::Stale
        );
        install_for(&paths).unwrap();
        assert_eq!(
            fs::read_to_string(target).unwrap(),
            managed_script_content(TASK_REVIEW_SCRIPT_SOURCE)
        );
    }

    #[test]
    fn preserves_custom_review_scripts_during_install_and_uninstall() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        let target = review_script_target(&paths);
        for content in [
            "# my unmanaged script\n".to_string(),
            format!(
                "{}# user edit\n",
                managed_script_content(TASK_REVIEW_SCRIPT_SOURCE)
            ),
            format!("{}# user edit\n", managed_script_content("# old version\n")),
        ] {
            fs::create_dir_all(target.parent().unwrap()).unwrap();
            fs::write(&target, &content).unwrap();
            assert_eq!(
                status_for(&paths).unwrap().install_state,
                SkillInstallState::Conflict
            );
            assert!(install_for(&paths).is_err());
            assert!(uninstall_for(&paths).is_err());
            assert_eq!(fs::read_to_string(&target).unwrap(), content);
            assert!(!install_target(&paths, brain_skill()).exists());
        }
    }

    #[test]
    fn rollback_restores_review_script_bytes() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        install_for(&paths).unwrap();
        let target = review_script_target(&paths);
        let old = managed_script_content("# old version\n");
        fs::write(&target, &old).unwrap();
        let snapshot = snapshot_install_files(&paths).unwrap();
        install_for(&paths).unwrap();
        restore_file_snapshot(&snapshot).unwrap();
        assert_eq!(fs::read_to_string(target).unwrap(), old);
    }

    #[test]
    fn uninstalls_review_script_when_skill_document_is_missing() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        install_for(&paths).unwrap();
        fs::remove_file(install_target(&paths, review_skill())).unwrap();
        assert_eq!(
            uninstall_for(&paths).unwrap().install_state,
            SkillInstallState::Missing
        );
        assert!(!review_script_target(&paths).exists());
    }

    #[test]
    fn syncs_brain_manifest_next_to_managed_skill() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        fs::create_dir_all(install_dir(&paths, brain_skill())).unwrap();
        fs::write(
            install_target(&paths, brain_skill()),
            managed_skill_content(brain_skill()),
        )
        .unwrap();

        let infos = vec![brain_info(&temp.path().join("Personal"), "Personal", true)];

        assert!(sync_brain_manifest_from_infos(&paths, &infos).unwrap());

        let manifest_path = brain_manifest_target(&paths, brain_skill());
        let raw = fs::read_to_string(&manifest_path).unwrap();
        assert!(raw.contains("\"version\": 1"));
        assert!(raw.contains("\"name\": \"Personal\""));
        assert!(raw.contains("\"isActive\": true"));

        let parsed = read_brains_manifest(&manifest_path).unwrap();
        assert_eq!(parsed.brains.len(), 1);
        assert_eq!(parsed.brains[0].name, "Personal");
    }

    #[test]
    fn concurrent_sync_brain_manifest_writes_valid_atomic_json() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        fs::create_dir_all(install_dir(&paths, brain_skill())).unwrap();
        fs::write(
            install_target(&paths, brain_skill()),
            managed_skill_content(brain_skill()),
        )
        .unwrap();

        let manifest_path = brain_manifest_target(&paths, brain_skill());
        let root_a = temp.path().join("BrainA");
        let root_b = temp.path().join("BrainB");

        std::thread::scope(|scope| {
            for worker in 0..8 {
                let paths = paths.clone();
                let infos = vec![if worker % 2 == 0 {
                    brain_info(&root_a, "BrainA", true)
                } else {
                    brain_info(&root_b, "BrainB", true)
                }];
                scope.spawn(move || {
                    for _ in 0..25 {
                        assert!(sync_brain_manifest_from_infos(&paths, &infos).unwrap());
                    }
                });
            }
        });

        let parsed = read_brains_manifest(&manifest_path).unwrap();
        assert_eq!(parsed.brains.len(), 1);
        assert!(parsed.brains[0].name == "BrainA" || parsed.brains[0].name == "BrainB");
        // No leftover `.json.tmp` temp files.
        assert!(!manifest_path.with_extension("json.tmp").exists());
    }

    #[test]
    fn skips_brain_manifest_for_unmanaged_skill() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        fs::create_dir_all(install_dir(&paths, brain_skill())).unwrap();
        fs::write(install_target(&paths, brain_skill()), BRAIN_SKILL_SOURCE).unwrap();

        let infos = vec![brain_info(&temp.path().join("Personal"), "Personal", true)];

        assert!(!sync_brain_manifest_from_infos(&paths, &infos).unwrap());
        assert!(!brain_manifest_target(&paths, brain_skill()).exists());
    }

    #[test]
    fn repairs_stale_managed_skill() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        fs::create_dir_all(install_dir(&paths, brain_skill())).unwrap();
        fs::write(
            install_target(&paths, brain_skill()),
            insert_marker("# old skill\n", &sha256_hex(b"# old skill\n")),
        )
        .unwrap();
        fs::create_dir_all(install_dir(&paths, backfill_skill())).unwrap();
        fs::write(
            install_target(&paths, backfill_skill()),
            managed_skill_content(backfill_skill()),
        )
        .unwrap();

        let status = install_for(&paths).unwrap();

        assert_eq!(status.install_state, SkillInstallState::Current);
        assert_eq!(
            fs::read_to_string(install_target(&paths, brain_skill())).unwrap(),
            managed_skill_content(brain_skill())
        );
    }

    #[test]
    fn refuses_to_overwrite_unmanaged_skill() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        fs::create_dir_all(install_dir(&paths, brain_skill())).unwrap();
        fs::write(install_target(&paths, brain_skill()), BRAIN_SKILL_SOURCE).unwrap();

        assert!(install_for(&paths).is_err());
        assert!(!install_target(&paths, backfill_skill()).exists());
        assert!(!install_target(&paths, sync_skill()).exists());
        assert!(!install_target(&paths, review_skill()).exists());
    }

    #[test]
    fn refuses_to_install_when_existing_skill_cannot_be_read() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        fs::create_dir_all(install_target(&paths, brain_skill())).unwrap();

        assert!(status_for(&paths).is_err());
        assert!(install_for(&paths).is_err());
        assert!(install_target(&paths, brain_skill()).is_dir());
    }

    #[test]
    fn repairs_partial_install() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        fs::create_dir_all(install_dir(&paths, brain_skill())).unwrap();
        fs::write(
            install_target(&paths, brain_skill()),
            managed_skill_content(brain_skill()),
        )
        .unwrap();

        assert_eq!(
            status_for(&paths).unwrap().install_state,
            SkillInstallState::Missing
        );

        let status = install_for(&paths).unwrap();

        assert_eq!(status.install_state, SkillInstallState::Current);
        assert_eq!(
            fs::read_to_string(install_target(&paths, backfill_skill())).unwrap(),
            managed_skill_content(backfill_skill())
        );
        assert_eq!(
            fs::read_to_string(install_target(&paths, sync_skill())).unwrap(),
            managed_skill_content(sync_skill())
        );
        assert_eq!(
            fs::read_to_string(install_target(&paths, review_skill())).unwrap(),
            managed_skill_content(review_skill())
        );
    }

    #[test]
    fn rollback_restores_partial_install_snapshot() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        let manifest = "{\"version\":1}\n";
        fs::create_dir_all(install_dir(&paths, brain_skill())).unwrap();
        fs::write(
            install_target(&paths, brain_skill()),
            managed_skill_content(brain_skill()),
        )
        .unwrap();
        fs::write(brain_manifest_target(&paths, brain_skill()), manifest).unwrap();

        let snapshot = snapshot_install_files(&paths).unwrap();
        install_for(&paths).unwrap();

        assert!(install_target(&paths, backfill_skill()).exists());
        assert!(install_target(&paths, sync_skill()).exists());

        restore_file_snapshot(&snapshot).unwrap();

        assert_eq!(
            fs::read_to_string(install_target(&paths, brain_skill())).unwrap(),
            managed_skill_content(brain_skill())
        );
        assert!(!install_target(&paths, backfill_skill()).exists());
        assert!(!install_target(&paths, sync_skill()).exists());
        assert_eq!(
            fs::read_to_string(brain_manifest_target(&paths, brain_skill())).unwrap(),
            manifest
        );
        assert!(!install_target(&paths, review_skill()).exists());
        assert!(!review_script_target(&paths).exists());
    }

    #[cfg(unix)]
    fn set_mode(path: &Path, mode: u32) {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn failed_install_restores_the_previous_files() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        install_for(&paths).unwrap();
        let stale = insert_marker("# old skill\n", &sha256_hex(b"# old skill\n"));
        fs::write(install_target(&paths, brain_skill()), &stale).unwrap();
        // The missing script is written last, into a directory that rejects it.
        let script = review_script_target(&paths);
        fs::remove_file(&script).unwrap();
        set_mode(script.parent().unwrap(), 0o555);
        if fs::write(&script, "").is_ok() {
            return; // Running as root: permissions cannot make the write fail.
        }

        let err = install_and_sync_locked(&paths, &[]).unwrap_err();

        assert!(!err.to_string().contains("roll back"), "{err}");
        assert_eq!(
            fs::read_to_string(install_target(&paths, brain_skill())).unwrap(),
            stale
        );
        assert!(!brain_manifest_target(&paths, brain_skill()).exists());
    }

    #[test]
    #[cfg(unix)]
    fn failed_rollback_is_reported_with_the_original_error() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        install_for(&paths).unwrap();
        let brain_dir = install_dir(&paths, brain_skill());
        set_mode(&brain_dir, 0o555);
        if fs::write(brain_dir.join("probe"), "").is_ok() {
            return; // Running as root: permissions cannot make the removal fail.
        }

        let err = uninstall_for(&paths).unwrap_err().to_string();
        set_mode(&brain_dir, 0o755);

        assert!(
            err.contains("; also failed to roll back agent skill uninstall: "),
            "{err}"
        );
    }

    #[test]
    fn uninstalls_current_managed_skill() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        install_for(&paths).unwrap();
        fs::write(brain_manifest_target(&paths, brain_skill()), "{}").unwrap();
        let user_file = install_dir(&paths, review_skill()).join("notes.txt");
        fs::write(&user_file, "keep this").unwrap();

        let status = uninstall_for(&paths).unwrap();

        assert_eq!(status.install_state, SkillInstallState::Missing);
        assert!(!install_target(&paths, brain_skill()).exists());
        assert!(!install_target(&paths, backfill_skill()).exists());
        assert!(!install_target(&paths, sync_skill()).exists());
        assert!(!brain_manifest_target(&paths, brain_skill()).exists());
        assert!(!install_target(&paths, review_skill()).exists());
        assert!(!review_script_target(&paths).exists());
        assert_eq!(fs::read_to_string(user_file).unwrap(), "keep this");
    }

    #[test]
    fn uninstalls_partial_managed_skill() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        fs::create_dir_all(install_dir(&paths, brain_skill())).unwrap();
        fs::write(
            install_target(&paths, brain_skill()),
            managed_skill_content(brain_skill()),
        )
        .unwrap();
        fs::write(brain_manifest_target(&paths, brain_skill()), "{}").unwrap();

        assert_eq!(
            status_for(&paths).unwrap().install_state,
            SkillInstallState::Missing
        );

        let status = uninstall_for(&paths).unwrap();

        assert_eq!(status.install_state, SkillInstallState::Missing);
        assert!(!install_target(&paths, brain_skill()).exists());
        assert!(!install_target(&paths, backfill_skill()).exists());
        assert!(!install_target(&paths, sync_skill()).exists());
        assert!(!brain_manifest_target(&paths, brain_skill()).exists());
    }

    #[test]
    fn repairs_stale_sync_skill_and_restores_on_rollback() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        install_for(&paths).unwrap();

        let target = install_target(&paths, sync_skill());
        let stale = insert_marker("# old sync skill\n", &sha256_hex(b"# old sync skill\n"));
        fs::write(&target, &stale).unwrap();

        let status = status_for(&paths).unwrap();
        assert_eq!(status.install_state, SkillInstallState::Stale);
        let sync_status = status
            .skills
            .iter()
            .find(|skill| skill.id == "brain-sync")
            .unwrap();
        assert_eq!(sync_status.install_state, SkillInstallState::Stale);

        let snapshot = snapshot_install_files(&paths).unwrap();
        let repaired = install_for(&paths).unwrap();
        assert_eq!(repaired.install_state, SkillInstallState::Current);
        assert_eq!(
            fs::read_to_string(&target).unwrap(),
            managed_skill_content(sync_skill())
        );

        restore_file_snapshot(&snapshot).unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), stale);
    }

    #[test]
    fn preserves_conflicting_sync_skill_during_install_and_uninstall() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        fs::create_dir_all(install_dir(&paths, brain_skill())).unwrap();
        fs::write(
            install_target(&paths, brain_skill()),
            managed_skill_content(brain_skill()),
        )
        .unwrap();
        fs::write(brain_manifest_target(&paths, brain_skill()), "{}").unwrap();

        let sync_target = install_target(&paths, sync_skill());
        fs::create_dir_all(install_dir(&paths, sync_skill())).unwrap();
        fs::write(&sync_target, BRAIN_SYNC_SKILL_SOURCE).unwrap();

        let status = status_for(&paths).unwrap();
        assert_eq!(status.install_state, SkillInstallState::Conflict);
        let sync_status = status
            .skills
            .iter()
            .find(|skill| skill.id == "brain-sync")
            .unwrap();
        assert_eq!(sync_status.install_state, SkillInstallState::Conflict);

        assert!(install_for(&paths).is_err());
        assert_eq!(
            fs::read_to_string(&sync_target).unwrap(),
            BRAIN_SYNC_SKILL_SOURCE
        );

        let after_uninstall = uninstall_for(&paths).unwrap();
        assert_eq!(after_uninstall.install_state, SkillInstallState::Conflict);
        assert!(!install_target(&paths, brain_skill()).exists());
        assert!(!brain_manifest_target(&paths, brain_skill()).exists());
        assert_eq!(
            fs::read_to_string(&sync_target).unwrap(),
            BRAIN_SYNC_SKILL_SOURCE
        );
    }

    #[test]
    fn uninstalls_managed_skill_when_sibling_conflicts() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        fs::create_dir_all(install_dir(&paths, brain_skill())).unwrap();
        fs::write(
            install_target(&paths, brain_skill()),
            managed_skill_content(brain_skill()),
        )
        .unwrap();
        fs::write(brain_manifest_target(&paths, brain_skill()), "{}").unwrap();
        fs::create_dir_all(install_dir(&paths, backfill_skill())).unwrap();
        fs::write(
            install_target(&paths, backfill_skill()),
            BRAIN_BACKFILL_SKILL_SOURCE,
        )
        .unwrap();

        let status = uninstall_for(&paths).unwrap();

        assert_eq!(status.install_state, SkillInstallState::Conflict);
        assert!(!install_target(&paths, brain_skill()).exists());
        assert!(!brain_manifest_target(&paths, brain_skill()).exists());
        assert_eq!(
            fs::read_to_string(install_target(&paths, backfill_skill())).unwrap(),
            BRAIN_BACKFILL_SKILL_SOURCE
        );
    }

    #[test]
    fn refuses_to_uninstall_unmanaged_skill() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        fs::create_dir_all(install_dir(&paths, brain_skill())).unwrap();
        fs::write(install_target(&paths, brain_skill()), BRAIN_SKILL_SOURCE).unwrap();

        assert!(uninstall_for(&paths).is_err());
    }

    /// `brain mcp` and the brain skill follow the active entry in `brains.json`.
    #[test]
    fn overlapping_manifest_syncs_never_write_the_older_list_last() {
        let temp = TempDir::new().unwrap();
        let paths = paths_for(temp.path());
        install_for(&paths).unwrap();
        let infos = |home_active: bool| {
            vec![
                brain_info(&temp.path().join("Home"), "Home", home_active),
                brain_info(&temp.path().join("Work"), "Work", !home_active),
            ]
        };

        std::thread::scope(|scope| {
            let (done, second_finished) = std::sync::mpsc::channel();
            sync_listed_brain_manifest(&paths, || {
                // The user switches brains after this sync read the list. Give
                // that switch's own sync every chance to overtake this one.
                let paths = &paths;
                scope.spawn(move || {
                    sync_listed_brain_manifest(paths, || Ok(infos(false))).unwrap();
                    let _ = done.send(());
                });
                let _ = second_finished.recv_timeout(std::time::Duration::from_millis(200));
                Ok(infos(true))
            })
            .unwrap();
        });

        let manifest = read_brains_manifest(&brain_manifest_target(&paths, brain_skill())).unwrap();
        let active: Vec<_> = manifest
            .brains
            .iter()
            .filter(|brain| brain.is_active)
            .map(|brain| brain.name.as_str())
            .collect();
        assert_eq!(active, ["Work"]);
    }
}
