use std::path::{Path, PathBuf};

use rusqlite::params;
use tempfile::tempdir;

use super::registry::{
    active_path, all_records, find, infos, mark_opened, open_memory_registry, open_registry,
    open_resilient, set_active_path, LEGACY_CLEANUP_META_KEY,
};
use super::state::{
    create_brain_impl, edit_metadata, forget_brain_impl, list_brain_infos, open_brain_impl,
    open_root_for_brain, open_startup_brain, switch_to, BrainState,
};
use super::types::{derive_name, require_color, BrainMetadataEdit, DEFAULT_COLOR};
use crate::db::DbState;
use crate::error::AppError;
use crate::skill::SkillPaths;

/// A registry backed by an in-memory SQLite database (no file on disk),
/// treated as durable: it stands in for a normal on-disk registry in tests
/// that don't exercise the non-durable fallback.
fn memory_state() -> BrainState {
    BrainState::from_parts(
        open_memory_registry(),
        true,
        PathBuf::new(),
        None,
        SkillPaths::disabled(),
    )
}

/// A registry backed by an on-disk SQLite file, for persistence tests. Its
/// canonical `registry_path` is recorded so the open-brain guard can be tested.
fn file_state(path: &Path) -> BrainState {
    BrainState::from_parts(
        open_registry(path).unwrap(),
        true,
        path.canonicalize().unwrap_or_else(|_| path.to_path_buf()),
        None,
        SkillPaths::disabled(),
    )
}

/// A registry whose connection rejects every write (`PRAGMA query_only`),
/// standing in for a persistence failure (disk full, I/O error, ...).
fn read_only_state() -> BrainState {
    let conn = open_memory_registry();
    conn.execute_batch("PRAGMA query_only = ON;").unwrap();
    BrainState::from_parts(conn, true, PathBuf::new(), None, SkillPaths::disabled())
}

/// A non-durable registry: the in-memory fallback used when no on-disk
/// registry can be opened or recreated. Writes through it must fail loudly so
/// they can't silently vanish on the next launch.
fn non_durable_state() -> BrainState {
    BrainState::from_parts(
        open_memory_registry(),
        false,
        PathBuf::new(),
        None,
        SkillPaths::disabled(),
    )
}

/// A live DB open on a freshly migrated brain root, with its canonical root
/// path (so registry metadata matches the folder-based key).
fn live_db(path: &Path) -> (DbState, String) {
    let root = if path.file_name().and_then(|name| name.to_str()) == Some("brain.sqlite") {
        path.parent().unwrap_or(path)
    } else {
        path
    };
    let (paths, conn) = brain_schema::open_brain_root(root).unwrap();
    let key = paths.root_path.display().to_string();
    (DbState::new(conn, paths), key)
}

#[test]
fn derive_name_prefers_parent_for_default_filename() {
    assert_eq!(derive_name(Path::new("/x/Work")), "Work");
    assert_eq!(derive_name(Path::new("/x/Personal")), "Personal");
}

#[test]
fn register_active_persists_and_round_trips() {
    let dir = tempdir().unwrap();
    let registry_path = dir.path().join("registry.sqlite");
    let root = dir.path().join("Work");
    std::fs::create_dir_all(&root).unwrap();
    let canonical = root.canonicalize().unwrap();

    {
        let brains = file_state(&registry_path);
        brains.register_active(&canonical, None).unwrap();
    } // drop the connection so the WAL is flushed before reopening

    // Reopen from disk: the entry, name, color, and active pointer survive.
    let reopened = open_registry(&registry_path).unwrap();
    let records = all_records(&reopened).unwrap();
    assert_eq!(records.len(), 1);
    assert_eq!(
        active_path(&reopened).unwrap().unwrap(),
        canonical.display().to_string()
    );
    assert_eq!(records[0].name, "Work");
    assert_eq!(records[0].color, DEFAULT_COLOR);
    assert!(records[0].created_ms > 0);
}

#[test]
fn registry_cleanup_preserves_folder_roots_ending_in_sqlite() {
    let dir = tempdir().unwrap();
    let registry_path = dir.path().join("registry.sqlite");
    let root = dir.path().join("Work.sqlite");
    std::fs::create_dir_all(&root).unwrap();
    let canonical = root.canonicalize().unwrap().display().to_string();

    {
        let conn = open_registry(&registry_path).unwrap();
        mark_opened(&conn, &canonical, Some("Work")).unwrap();
        conn.execute(
            "DELETE FROM registry_meta WHERE key = ?1",
            [LEGACY_CLEANUP_META_KEY],
        )
        .unwrap();
    }

    let reopened = open_registry(&registry_path).unwrap();
    assert!(
        find(&reopened, &canonical).unwrap().is_some(),
        "a brain root folder ending in .sqlite is valid and must remain catalogued"
    );
    assert_eq!(
        active_path(&reopened).unwrap().as_deref(),
        Some(canonical.as_str())
    );
}

#[test]
fn registry_cleanup_removes_existing_legacy_file_rows_once_and_sets_meta_flag() {
    let dir = tempdir().unwrap();
    let registry_path = dir.path().join("registry.sqlite");
    let legacy_file = dir.path().join("legacy.sqlite");
    std::fs::write(&legacy_file, b"not a registry brain root").unwrap();
    let legacy_key = legacy_file.canonicalize().unwrap().display().to_string();

    {
        let conn = open_registry(&registry_path).unwrap();
        mark_opened(&conn, &legacy_key, Some("Legacy")).unwrap();
        // Simulate a pre-flag registry created by an older version.
        conn.execute(
            "DELETE FROM registry_meta WHERE key = ?1",
            [LEGACY_CLEANUP_META_KEY],
        )
        .unwrap();
    }

    {
        let reopened = open_registry(&registry_path).unwrap();
        assert!(
            find(&reopened, &legacy_key).unwrap().is_none(),
            "actual file-style legacy brain rows should be reset"
        );
        assert!(
            active_path(&reopened).unwrap().is_none(),
            "an active pointer to a legacy file row should be cleared"
        );
        // Once cleaned, re-inserting a file row will not be scanned again on
        // subsequent launches because the one-time meta flag is set.
        mark_opened(&reopened, &legacy_key, Some("AfterFlag")).unwrap();
    }

    let third_open = open_registry(&registry_path).unwrap();
    assert!(
        find(&third_open, &legacy_key).unwrap().is_some(),
        "cleanup must be guarded by the one-time registry_meta flag"
    );
}

#[test]
fn mark_opened_rolls_back_catalogue_when_active_update_fails() {
    let brains = memory_state();
    let conn = brains.lock().unwrap();

    conn.execute_batch(
        "CREATE TRIGGER fail_active BEFORE INSERT ON registry_meta \
         BEGIN SELECT RAISE(ABORT, 'simulated active-path write failure'); END;",
    )
    .unwrap();

    let result = mark_opened(&conn, "/x/brain.sqlite", Some("X"));
    assert!(result.is_err(), "the active-path write must fail");

    assert!(
        all_records(&conn).unwrap().is_empty(),
        "the catalogue upsert must roll back when the active-path update fails"
    );
    assert!(
        active_path(&conn).unwrap().is_none(),
        "no active pointer must survive a rolled-back open"
    );
}

#[test]
fn rename_and_color_mutate_the_record() {
    let brains = memory_state();
    let conn = brains.lock().unwrap();
    mark_opened(&conn, "/x/brain.sqlite", None).unwrap();

    conn.execute(
        "UPDATE brains SET name = 'Renamed' WHERE path = ?1",
        ["/x/brain.sqlite"],
    )
    .unwrap();
    conn.execute(
        "UPDATE brains SET color = 'teal' WHERE path = ?1",
        ["/x/brain.sqlite"],
    )
    .unwrap();

    let record = find(&conn, "/x/brain.sqlite").unwrap().unwrap();
    assert_eq!(record.name, "Renamed");
    assert_eq!(record.color, "teal");

    require_color("teal").unwrap();
    assert!(require_color("chartreuse").is_err());
}

#[test]
fn forget_removes_non_active_and_keeps_active() {
    let brains = memory_state();
    let conn = brains.lock().unwrap();
    mark_opened(&conn, "/a/brain.sqlite", Some("A")).unwrap();
    mark_opened(&conn, "/b/brain.sqlite", Some("B")).unwrap(); // active = B
    assert_eq!(active_path(&conn).unwrap().unwrap(), "/b/brain.sqlite");

    conn.execute("DELETE FROM brains WHERE path = ?1", ["/a/brain.sqlite"])
        .unwrap();
    let records = all_records(&conn).unwrap();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].root_path, "/b/brain.sqlite");

    let infos = infos(&conn, Some(Path::new("/b/brain.sqlite")), Some(2)).unwrap();
    assert!(infos[0].is_active);
    assert_eq!(infos[0].schema_version, Some(2));
}

#[test]
fn forget_unknown_path_errors_instead_of_silent_no_op() {
    let dir = tempdir().unwrap();
    let active = dir.path().join("active.sqlite");
    let (db, _) = live_db(&active);
    let brains = memory_state();
    {
        let conn = brains.lock().unwrap();
        mark_opened(&conn, "/a/brain.sqlite", Some("A")).unwrap();
    }

    let result = forget_brain_impl(&db, &brains, "/nope/missing.sqlite");
    assert!(
        result.is_err(),
        "forgetting an uncatalogued brain must error, not silently no-op"
    );

    let conn = brains.lock().unwrap();
    let records = all_records(&conn).unwrap();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].root_path, "/a/brain.sqlite");
}

#[test]
fn forget_clears_stale_active_path_pointing_at_removed_brain() {
    let dir = tempdir().unwrap();
    let live = dir.path().join("live.sqlite");
    let (db, live_key) = live_db(&live);
    let brains = memory_state();
    {
        let conn = brains.lock().unwrap();
        mark_opened(&conn, &live_key, Some("Live")).unwrap();
        mark_opened(&conn, "/stale/brain.sqlite", Some("Stale")).unwrap();
        set_active_path(&conn, "/stale/brain.sqlite").unwrap();
        assert_eq!(active_path(&conn).unwrap().unwrap(), "/stale/brain.sqlite");
    }

    let remaining = forget_brain_impl(&db, &brains, "/stale/brain.sqlite").unwrap();
    assert!(
        remaining
            .iter()
            .all(|info| info.root_path != "/stale/brain.sqlite"),
        "the forgotten brain must not appear in the returned list"
    );

    let conn = brains.lock().unwrap();
    assert_eq!(
        active_path(&conn).unwrap().unwrap(),
        live_key,
        "active_path must be reconciled to the live brain, not the removed one"
    );
}

#[test]
fn forget_leaves_active_path_when_a_different_brain_is_recorded() {
    let dir = tempdir().unwrap();
    let live = dir.path().join("live.sqlite");
    let (db, live_key) = live_db(&live);
    let brains = memory_state();
    {
        let conn = brains.lock().unwrap();
        mark_opened(&conn, &live_key, Some("Live")).unwrap();
        mark_opened(&conn, "/other/brain.sqlite", Some("Other")).unwrap();
        set_active_path(&conn, &live_key).unwrap();
    }

    forget_brain_impl(&db, &brains, "/other/brain.sqlite").unwrap();

    let conn = brains.lock().unwrap();
    assert_eq!(
        active_path(&conn).unwrap().unwrap(),
        live_key,
        "forgetting an unrelated brain must not disturb active_path"
    );
}

#[test]
fn forget_removes_catalogued_non_active_brain() {
    let dir = tempdir().unwrap();
    let active = dir.path().join("active.sqlite");
    let (db, active_key) = live_db(&active);
    let brains = memory_state();
    {
        let conn = brains.lock().unwrap();
        mark_opened(&conn, "/a/brain.sqlite", Some("A")).unwrap();
    }

    let remaining = forget_brain_impl(&db, &brains, "/a/brain.sqlite").unwrap();
    assert!(
        remaining
            .iter()
            .all(|info| info.root_path != "/a/brain.sqlite"),
        "the forgotten brain must not appear in the returned list"
    );
    assert_eq!(
        remaining
            .iter()
            .filter(|info| info.root_path == active_key && info.is_active)
            .count(),
        1,
        "the uncatalogued live brain must still appear as active"
    );
    let conn = brains.lock().unwrap();
    assert!(
        all_records(&conn).unwrap().is_empty(),
        "the catalogue row must be gone"
    );
}

#[test]
fn forget_active_brain_closes_database_and_clears_registry_pointer() {
    let dir = tempdir().unwrap();
    let active = dir.path().join("active.sqlite");
    let (db, active_key) = live_db(&active);
    let brains = memory_state();
    {
        let conn = brains.lock().unwrap();
        mark_opened(&conn, &active_key, Some("Active")).unwrap();
    }

    let remaining = forget_brain_impl(&db, &brains, &active_key).unwrap();

    assert!(
        remaining.is_empty(),
        "the forgotten active brain is removed"
    );
    assert!(
        db.active_paths().is_err(),
        "forgetting the active brain must close the live database"
    );
    let conn = brains.lock().unwrap();
    assert!(
        active_path(&conn).unwrap().is_none(),
        "the next launch must not reopen the forgotten brain"
    );
    assert!(
        all_records(&conn).unwrap().is_empty(),
        "the active brain row must be removed from the catalogue"
    );
}

#[test]
fn forget_active_brain_clears_stale_pointer_to_other_brain() {
    let dir = tempdir().unwrap();
    let active = dir.path().join("active.sqlite");
    let (db, active_key) = live_db(&active);
    let brains = memory_state();
    {
        let conn = brains.lock().unwrap();
        mark_opened(&conn, &active_key, Some("Active")).unwrap();
        mark_opened(&conn, "/other/brain.sqlite", Some("Other")).unwrap();
        set_active_path(&conn, "/other/brain.sqlite").unwrap();
    }

    let remaining = forget_brain_impl(&db, &brains, &active_key).unwrap();

    assert_eq!(remaining.len(), 1, "the other brain remains catalogued");
    assert_eq!(remaining[0].root_path, "/other/brain.sqlite");
    assert!(
        !remaining[0].is_active,
        "closing the live brain must not promote a stale registry pointer"
    );
    assert!(
        db.active_paths().is_err(),
        "forgetting the active brain must close the live database"
    );
    let conn = brains.lock().unwrap();
    assert!(
        active_path(&conn).unwrap().is_none(),
        "the next launch must return to the chooser instead of opening stale metadata"
    );
}

#[test]
fn forget_uncatalogued_active_brain_still_closes_database() {
    let dir = tempdir().unwrap();
    let active = dir.path().join("active.sqlite");
    let (db, active_key) = live_db(&active);
    let brains = memory_state();

    let remaining = forget_brain_impl(&db, &brains, &active_key).unwrap();

    assert!(remaining.is_empty());
    assert!(
        db.active_paths().is_err(),
        "an uncatalogued synthesized active brain can still be closed"
    );
}

#[test]
fn infos_derives_active_from_live_db_not_stale_registry() {
    let brains = memory_state();
    let conn = brains.lock().unwrap();
    mark_opened(&conn, "/a/brain.sqlite", Some("A")).unwrap();
    mark_opened(&conn, "/b/brain.sqlite", Some("B")).unwrap();
    set_active_path(&conn, "/a/brain.sqlite").unwrap();
    assert_eq!(active_path(&conn).unwrap().unwrap(), "/a/brain.sqlite");

    let live = infos(&conn, Some(Path::new("/b/brain.sqlite")), Some(7)).unwrap();
    let by_path = |path: &str| live.iter().find(|info| info.root_path == path).unwrap();

    let b = by_path("/b/brain.sqlite");
    assert!(b.is_active, "the live brain (B) must be active");
    assert_eq!(b.schema_version, Some(7), "schema version attaches to B");

    let a = by_path("/a/brain.sqlite");
    assert!(
        !a.is_active,
        "the stale registry pointer (A) must not be active"
    );
    assert_eq!(
        a.schema_version, None,
        "no schema version on a non-open brain"
    );

    assert_eq!(live.iter().filter(|info| info.is_active).count(), 1);

    let none = infos(&conn, None, None).unwrap();
    assert!(none.iter().all(|info| !info.is_active));
}

#[test]
fn list_brain_infos_includes_uncatalogued_active_brain() {
    let dir = tempdir().unwrap();
    let root = dir.path().join("Work");
    let (db, key) = live_db(&root);
    let brains = memory_state();

    let list = list_brain_infos(&db, &brains).unwrap();

    assert_eq!(list.len(), 1);
    assert_eq!(list[0].root_path, key);
    assert_eq!(list[0].name, "Work");
    assert!(list[0].is_active);
    assert_eq!(
        list[0].schema_version,
        Some(brain_schema::LATEST_SCHEMA_VERSION as i64)
    );
    // The single-brain lookup synthesizes the same record.
    assert_eq!(list[0].color, DEFAULT_COLOR);
    assert_eq!((list[0].created_ms, list[0].last_opened_ms), (0, 0));
    assert_eq!(brains.active_info(&db).unwrap().as_ref(), Some(&list[0]));
}

#[test]
fn corrupt_registry_quarantines_main_wal_and_shm_with_unique_suffix_and_diagnostic() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("registry.sqlite");

    // Seed a real WAL-mode registry with dirty sidecar files.
    {
        let conn = open_registry(&path).unwrap();
        mark_opened(&conn, "/x/Work", Some("Work")).unwrap();
    }
    let wal_path = PathBuf::from(format!("{}-wal", path.display()));
    let shm_path = PathBuf::from(format!("{}-shm", path.display()));
    std::fs::write(&wal_path, b"stale wal bytes").unwrap();
    std::fs::write(&shm_path, b"stale shm bytes").unwrap();
    // Corrupt the main database file.
    std::fs::write(&path, b"this is not a sqlite database at all").unwrap();

    let first = open_resilient(&path);
    assert!(all_records(&first.conn).unwrap().is_empty());
    assert!(first.durable, "recreated registry stays durable");
    assert!(
        first.diagnostic.is_some(),
        "corrupt recovery must record a startup diagnostic"
    );

    let backups: Vec<String> = std::fs::read_dir(dir.path())
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|name| name.starts_with("registry.sqlite.corrupt-"))
        .collect();
    assert!(
        backups
            .iter()
            .any(|name| !name.ends_with("-wal") && !name.ends_with("-shm")),
        "main corrupt DB must be quarantined: {backups:?}"
    );
    assert!(
        backups.iter().any(|name| name.ends_with("-wal")),
        "stale -wal sidecar must be quarantined alongside the corrupt DB: {backups:?}"
    );
    assert!(
        backups.iter().any(|name| name.ends_with("-shm")),
        "stale -shm sidecar must be quarantined alongside the corrupt DB: {backups:?}"
    );
    drop(first);

    // Corrupt a second time — must preserve the first backup without overwriting.
    std::fs::write(&path, b"second corruption").unwrap();
    let second = open_resilient(&path);
    assert!(second.durable);
    let main_backups: Vec<String> = std::fs::read_dir(dir.path())
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|name| {
            name.starts_with("registry.sqlite.corrupt-")
                && !name.ends_with("-wal")
                && !name.ends_with("-shm")
        })
        .collect();
    assert_eq!(
        main_backups.len(),
        2,
        "subsequent quarantines must use unique suffixes and never overwrite prior backups: {main_backups:?}"
    );
}

#[cfg(unix)]
#[test]
fn open_resilient_does_not_quarantine_on_permission_error() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempdir().unwrap();
    let sub = dir.path().join("locked");
    std::fs::create_dir_all(&sub).unwrap();
    let path = sub.join("registry.sqlite");
    {
        let conn = open_registry(&path).unwrap();
        mark_opened(&conn, "/x/KeepMe", Some("KeepMe")).unwrap();
    }
    // Make the registry file unreadable/unwritable so SQLite returns a
    // non-corruption open error (unless running as root).
    let mut perms = std::fs::metadata(&path).unwrap().permissions();
    perms.set_mode(0o000);
    std::fs::set_permissions(&path, perms).unwrap();

    let outcome = open_resilient(&path);

    // Restore permissions before asserting so tempdir cleanup always succeeds.
    let mut restore = std::fs::metadata(&path).unwrap().permissions();
    restore.set_mode(0o644);
    std::fs::set_permissions(&path, restore).unwrap();

    // If tests run as non-root, open must fail cleanly without quarantining.
    if !outcome.durable {
        assert!(outcome.diagnostic.is_some());
        let backups: Vec<_> = std::fs::read_dir(&sub)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".corrupt-"))
            .collect();
        assert!(
            backups.is_empty(),
            "non-corruption errors must not quarantine or discard the user's registry"
        );
        // The original registry is still intact once access is restored.
        let reopened = open_registry(&path).unwrap();
        assert!(find(&reopened, "/x/KeepMe").unwrap().is_some());
    }
}

#[test]
fn active_root_candidate_prefers_existing_active_then_none() {
    let dir = tempdir().unwrap();
    let brains = memory_state();

    if std::env::var_os("BRAIN_ROOT").is_none() {
        assert_eq!(brains.active_root_candidate(), None);
    }

    let active = dir.path().join("Active");
    std::fs::create_dir_all(&active).unwrap();
    {
        let conn = brains.lock().unwrap();
        set_active_path(&conn, &active.display().to_string()).unwrap();
    }
    if std::env::var_os("BRAIN_ROOT").is_none() {
        assert_eq!(brains.active_root_candidate(), Some(active));
    }
}

#[test]
fn active_root_candidate_skips_a_stale_file_active_path() {
    let dir = tempdir().unwrap();
    let registry_path = dir.path().join("registry.sqlite");
    let brains = file_state(&registry_path);

    let stale = dir
        .path()
        .join(".")
        .join("registry.sqlite")
        .display()
        .to_string();
    {
        let conn = brains.lock().unwrap();
        set_active_path(&conn, &stale).unwrap();
    }

    if std::env::var_os("BRAIN_ROOT").is_none() {
        assert_eq!(
            brains.active_root_candidate(),
            None,
            "a stored active file path must not open as a brain root"
        );
    }
}

#[test]
fn active_info_surfaces_startup_load_error() {
    let brains = memory_state();
    let db = DbState::empty_with_startup_error(
        "Could not open the remembered brain at /Brains/Home: database disk image is malformed",
    );

    let result = brains.active_info(&db);

    assert!(matches!(
        result,
        Err(AppError::NoDatabase { ref message })
            if message.contains("database disk image is malformed")
    ));
}

#[test]
fn startup_reports_a_recovered_registry_instead_of_a_silent_first_run() {
    if std::env::var_os("BRAIN_ROOT").is_some() {
        return;
    }
    let dir = tempdir().unwrap();
    let path = dir.path().join("registry.sqlite");
    std::fs::write(&path, b"this is not a sqlite database at all").unwrap();
    let outcome = open_resilient(&path);
    let brains = BrainState::from_parts(
        outcome.conn,
        outcome.durable,
        path,
        outcome.diagnostic,
        SkillPaths::disabled(),
    );

    let db = open_startup_brain(&brains);

    assert!(matches!(
        brains.active_info(&db),
        Err(AppError::NoDatabase { ref message }) if message.contains("was corrupt")
    ));

    // Opening a brain settles it, as it does for a startup load error.
    let work = dir.path().join("Work");
    create_brain_impl(&db, &brains, work.to_str().unwrap(), None).unwrap();
    forget_brain_impl(&db, &brains, work.to_str().unwrap()).unwrap();
    assert_eq!(brains.active_info(&db).unwrap(), None);
}

#[test]
fn startup_without_a_remembered_brain_is_a_plain_first_run() {
    if std::env::var_os("BRAIN_ROOT").is_some() {
        return;
    }
    let brains = memory_state();
    let db = open_startup_brain(&brains);
    assert_eq!(brains.active_info(&db).unwrap(), None);
}

#[test]
fn startup_does_not_replace_a_remembered_brain_whose_database_vanished() {
    if std::env::var_os("BRAIN_ROOT").is_some() {
        return;
    }
    let dir = tempdir().unwrap();
    let root = dir.path().join("Work");
    let (paths, _) = brain_schema::open_brain_root(&root).unwrap();
    let brains = memory_state();
    brains.register_active(&paths.root_path, None).unwrap();
    std::fs::remove_file(&paths.database_path).unwrap();

    let db = open_startup_brain(&brains);

    assert!(matches!(
        brains.active_info(&db),
        Err(AppError::NoDatabase { ref message }) if message.contains("database is missing")
    ));
    assert!(!paths.database_path.exists());
}

#[test]
fn switch_does_not_swap_live_db_when_registry_persist_fails() {
    let dir = tempdir().unwrap();

    let old = dir.path().join("Old");
    let (db, _) = live_db(&old);

    let new = dir.path().join("New");
    let (paths, new_conn) = brain_schema::open_brain_root(&new).unwrap();

    let brains = read_only_state();
    let result = switch_to(&db, &brains, new_conn, paths, None);
    assert!(result.is_err());

    assert_eq!(db.active_root_path().unwrap(), old.canonicalize().unwrap());
}

#[test]
fn switch_does_not_advance_registry_when_live_db_lock_fails() {
    let dir = tempdir().unwrap();
    let old = dir.path().join("Old");
    let (db, _) = live_db(&old);

    let new = dir.path().join("New");
    let (paths, new_conn) = brain_schema::open_brain_root(&new).unwrap();

    let brains = memory_state();
    db.poison_for_test();

    let result = switch_to(&db, &brains, new_conn, paths, None);
    assert!(result.is_err());

    let conn = brains.lock().unwrap();
    assert!(
        active_path(&conn).unwrap().is_none(),
        "registry active_path must not advance when the live DB lock fails"
    );
    assert!(
        all_records(&conn).unwrap().is_empty(),
        "failed switch must not catalogue the target brain"
    );
}

#[test]
fn switch_persists_then_swaps_on_success() {
    let dir = tempdir().unwrap();
    let old = dir.path().join("Old");
    let (db, _) = live_db(&old);

    let new = dir.path().join("Work");
    let (paths, new_conn) = brain_schema::open_brain_root(&new).unwrap();
    let canonical = paths.root_path.clone();

    let brains = memory_state();
    let info = switch_to(&db, &brains, new_conn, paths, None).unwrap();

    assert_eq!(db.active_root_path().unwrap(), canonical);
    assert!(info.is_active);
    assert_eq!(info.root_path, canonical.display().to_string());
    let conn = brains.lock().unwrap();
    assert_eq!(
        active_path(&conn).unwrap().unwrap(),
        canonical.display().to_string()
    );
}

#[test]
fn overlapping_switches_keep_registry_and_live_db_in_sync() {
    let dir = tempdir().unwrap();

    let start = dir.path().join("Start");
    let (db, _) = live_db(&start);

    let a = dir.path().join("A");
    let b = dir.path().join("B");
    brain_schema::open_brain_root(&a).unwrap();
    brain_schema::open_brain_root(&b).unwrap();
    let a = a.canonicalize().unwrap();
    let b = b.canonicalize().unwrap();

    let brains = memory_state();

    for _ in 0..200 {
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let (paths, conn) = brain_schema::open_brain_root(&a).unwrap();
                let _ = switch_to(&db, &brains, conn, paths, None);
            });
            scope.spawn(|| {
                let (paths, conn) = brain_schema::open_brain_root(&b).unwrap();
                let _ = switch_to(&db, &brains, conn, paths, None);
            });
        });

        let live = db.active_root_path().unwrap().display().to_string();
        let recorded = {
            let conn = brains.lock().unwrap();
            active_path(&conn).unwrap().unwrap()
        };
        assert_eq!(
            live, recorded,
            "registry_meta and the live DbState must not desync after overlapping switches"
        );
        assert!(
            live == a.display().to_string() || live == b.display().to_string(),
            "the live brain must be one of the two switch targets"
        );
    }
}

#[test]
fn failed_metadata_write_leaves_registry_state_unchanged() {
    let brains = memory_state();
    let conn = brains.lock().unwrap();
    mark_opened(&conn, "/x/brain.sqlite", Some("Original")).unwrap();
    conn.execute(
        "UPDATE brains SET color = ?2 WHERE path = ?1",
        params!["/x/brain.sqlite", "teal"],
    )
    .unwrap();

    conn.execute_batch("PRAGMA query_only = ON;").unwrap();
    assert!(conn
        .execute(
            "UPDATE brains SET name = ?2 WHERE path = ?1",
            params!["/x/brain.sqlite", "Renamed"],
        )
        .is_err());
    assert!(conn
        .execute(
            "UPDATE brains SET color = ?2 WHERE path = ?1",
            params!["/x/brain.sqlite", "red"],
        )
        .is_err());

    conn.execute_batch("PRAGMA query_only = OFF;").unwrap();
    let record = find(&conn, "/x/brain.sqlite").unwrap().unwrap();
    assert_eq!(record.name, "Original");
    assert_eq!(record.color, "teal");
}

#[test]
fn mark_opened_dedupes_path_spellings() {
    let dir = tempdir().unwrap();
    let nested = dir.path().join("Work");
    std::fs::create_dir_all(&nested).unwrap();
    let brains = memory_state();
    let conn = brains.lock().unwrap();

    let canonical = nested.canonicalize().unwrap().display().to_string();
    let dotted = nested.join(".").display().to_string();
    assert_ne!(canonical, dotted, "the spellings must actually differ");

    mark_opened(&conn, &canonical, Some("First")).unwrap();
    mark_opened(&conn, &dotted, None).unwrap();

    let records = all_records(&conn).unwrap();
    assert_eq!(records.len(), 1, "the same brain must not list twice");
    assert_eq!(records[0].root_path, canonical);
    assert_eq!(active_path(&conn).unwrap().unwrap(), canonical);
}

#[test]
fn edit_materializes_uncatalogued_active_brain() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("Work").join("brain.sqlite");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let (db, key) = live_db(&path);

    let brains = memory_state();
    {
        let conn = brains.lock().unwrap();
        assert!(find(&conn, &key).unwrap().is_none());
    }

    let renamed = edit_metadata(&db, &brains, &key, BrainMetadataEdit::Name("Renamed")).unwrap();
    assert_eq!(renamed.name, "Renamed");
    assert!(renamed.is_active);
    let recolored = edit_metadata(&db, &brains, &key, BrainMetadataEdit::Color("teal")).unwrap();
    assert_eq!(recolored.color, "teal");
    assert_eq!(recolored.name, "Renamed", "the rename is preserved");

    let conn = brains.lock().unwrap();
    let records = all_records(&conn).unwrap();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].name, "Renamed");
    assert_eq!(records[0].color, "teal");
}

#[test]
fn edit_non_active_brain_returns_the_edited_brain_info() {
    let dir = tempdir().unwrap();
    let active_dir = dir.path().join("Active");
    let other_dir = dir.path().join("Other");
    std::fs::create_dir_all(&other_dir).unwrap();
    let other_key = other_dir.canonicalize().unwrap().display().to_string();

    let (db, active_key) = live_db(&active_dir);
    let brains = memory_state();
    {
        let conn = brains.lock().unwrap();
        mark_opened(&conn, &other_key, Some("Other")).unwrap();
        mark_opened(&conn, &active_key, Some("Active")).unwrap();
    }

    let renamed =
        edit_metadata(&db, &brains, &other_key, BrainMetadataEdit::Name("Renamed")).unwrap();
    assert_eq!(renamed.root_path, other_key);
    assert_eq!(renamed.name, "Renamed");
    assert!(!renamed.is_active);
    assert_eq!(renamed.schema_version, None);

    let recolored =
        edit_metadata(&db, &brains, &other_key, BrainMetadataEdit::Color("amber")).unwrap();
    assert_eq!(recolored.root_path, other_key);
    assert_eq!(recolored.name, "Renamed");
    assert_eq!(recolored.color, "amber");
    assert!(!recolored.is_active);
    assert_eq!(recolored.schema_version, None);

    // Active brain was untouched.
    let active = brains.active_info(&db).unwrap().unwrap();
    assert_eq!(active.root_path, active_key);
    assert_eq!(active.name, "Active");
    assert_eq!(active.color, DEFAULT_COLOR);
}

#[test]
fn edit_catalogued_brain_succeeds_when_no_brain_is_active() {
    let dir = tempdir().unwrap();
    let chooser_dir = dir.path().join("ChooserBrain");
    std::fs::create_dir_all(&chooser_dir).unwrap();
    let key = chooser_dir.canonicalize().unwrap().display().to_string();

    let db = DbState::empty();
    let brains = memory_state();
    {
        let conn = brains.lock().unwrap();
        mark_opened(&conn, &key, Some("Original")).unwrap();
    }

    let renamed = edit_metadata(&db, &brains, &key, BrainMetadataEdit::Name("Updated")).unwrap();
    assert_eq!(renamed.root_path, key);
    assert_eq!(renamed.name, "Updated");
    assert!(!renamed.is_active);
    assert_eq!(renamed.schema_version, None);

    let recolored = edit_metadata(&db, &brains, &key, BrainMetadataEdit::Color("green")).unwrap();
    assert_eq!(recolored.root_path, key);
    assert_eq!(recolored.color, "green");
    assert!(!recolored.is_active);
    assert_eq!(recolored.schema_version, None);
}

#[test]
fn edit_rejects_unknown_non_active_path() {
    let dir = tempdir().unwrap();
    let active = dir.path().join("active.sqlite");
    let (db, _) = live_db(&active);
    let brains = memory_state();

    let result = edit_metadata(
        &db,
        &brains,
        "/nonexistent/other.sqlite",
        BrainMetadataEdit::Name("Nope"),
    );
    assert!(result.is_err(), "an unknown non-active path must 404");

    let conn = brains.lock().unwrap();
    assert!(all_records(&conn).unwrap().is_empty());
}

#[test]
fn edit_on_readonly_registry_creates_no_row() {
    let dir = tempdir().unwrap();
    let active = dir.path().join("active.sqlite");
    let (db, key) = live_db(&active);
    let brains = read_only_state();

    let result = edit_metadata(&db, &brains, &key, BrainMetadataEdit::Name("X"));
    assert!(result.is_err());

    let conn = brains.lock().unwrap();
    conn.execute_batch("PRAGMA query_only = OFF;").unwrap();
    assert!(
        all_records(&conn).unwrap().is_empty(),
        "a failed edit must not catalogue the brain"
    );
}

#[test]
fn open_brain_rejects_the_registry_file() {
    let dir = tempdir().unwrap();
    let registry_path = dir.path().join("registry.sqlite");
    let brains = file_state(&registry_path);

    let old = dir.path().join("Old");
    let (db, _) = live_db(&old);

    let dotted = dir
        .path()
        .join(".")
        .join("registry.sqlite")
        .display()
        .to_string();
    let result = open_brain_impl(&db, &brains, &dotted);
    assert!(result.is_err(), "the registry must not open as a brain");

    assert_eq!(db.active_root_path().unwrap(), old.canonicalize().unwrap());
    let conn = brains.lock().unwrap();
    assert!(all_records(&conn).unwrap().is_empty());
}

#[cfg(unix)]
#[test]
fn open_root_rejects_registry_symlink_before_migration() {
    use std::os::unix::fs::symlink;

    let dir = tempdir().unwrap();
    let registry_path = dir.path().join("registry.sqlite");
    let brains = file_state(&registry_path);

    let root = dir.path().join("Tricky");
    std::fs::create_dir_all(&root).unwrap();
    symlink(&registry_path, root.join("brain.sqlite")).unwrap();

    let result = open_root_for_brain(&brains, &root);
    assert!(
        result.is_err(),
        "a brain.sqlite symlink to registry.sqlite must be rejected"
    );

    let conn = open_registry(&registry_path).unwrap();
    let migrated_as_brain: i64 = conn
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        migrated_as_brain, 0,
        "the registry must not be migrated before the guard fires"
    );
}

#[test]
fn open_brain_opens_a_real_brain() {
    let dir = tempdir().unwrap();
    let registry_path = dir.path().join("registry.sqlite");
    let brains = file_state(&registry_path);

    let old = dir.path().join("Old");
    let (db, _) = live_db(&old);

    let target = dir.path().join("Work");
    brain_schema::open_brain_root(&target).unwrap();
    let canonical = target.canonicalize().unwrap();

    let info = open_brain_impl(&db, &brains, &target.display().to_string()).unwrap();
    assert!(info.is_active);
    assert_eq!(db.active_root_path().unwrap(), canonical);
}

#[test]
fn open_brain_refuses_a_missing_folder_without_creating_it() {
    let dir = tempdir().unwrap();
    let old = dir.path().join("Old");
    let (db, _) = live_db(&old);
    let brains = memory_state();
    let work = dir.path().join("Work");
    let (paths, _) = brain_schema::open_brain_root(&work).unwrap();
    brains.register_active(&paths.root_path, None).unwrap();
    std::fs::rename(&work, dir.path().join("Moved")).unwrap();

    for missing in [&paths.root_path, &dir.path().join("Typo/Nested")] {
        let result = open_brain_impl(&db, &brains, missing.to_str().unwrap());
        assert!(
            matches!(result, Err(AppError::NotFound { .. })),
            "{result:?}"
        );
        assert!(!missing.exists());
    }
    assert!(!dir.path().join("Typo").exists());
    assert_eq!(db.active_root_path().unwrap(), old.canonicalize().unwrap());
}

#[test]
fn open_brain_refuses_a_known_brain_whose_database_vanished() {
    let dir = tempdir().unwrap();
    let (db, _) = live_db(&dir.path().join("Old"));
    let brains = memory_state();
    let (paths, _) = brain_schema::open_brain_root(&dir.path().join("Work")).unwrap();
    brains.register_active(&paths.root_path, None).unwrap();
    std::fs::remove_file(&paths.database_path).unwrap();

    let result = open_brain_impl(&db, &brains, paths.root_path.to_str().unwrap());

    assert!(
        matches!(result, Err(AppError::NotFound { .. })),
        "{result:?}"
    );
    assert!(!paths.database_path.exists());
}

#[test]
fn open_brain_starts_a_new_brain_in_an_empty_folder() {
    let dir = tempdir().unwrap();
    let (db, _) = live_db(&dir.path().join("Old"));
    let empty = dir.path().join("Fresh");
    std::fs::create_dir(&empty).unwrap();

    let info = open_brain_impl(&db, &memory_state(), empty.to_str().unwrap()).unwrap();

    assert!(info.is_active);
    assert!(empty.join("brain.sqlite").is_file());
}

#[test]
fn non_durable_registry_blocks_switch_loudly() {
    let dir = tempdir().unwrap();
    let old = dir.path().join("Old");
    let (db, _) = live_db(&old);

    let new = dir.path().join("New");
    let (paths, new_conn) = brain_schema::open_brain_root(&new).unwrap();

    let brains = non_durable_state();
    let result = switch_to(&db, &brains, new_conn, paths, None);
    assert!(
        result.is_err(),
        "a switch on a non-durable registry must fail"
    );
    assert_eq!(
        db.active_root_path().unwrap(),
        old.canonicalize().unwrap(),
        "the live DB must stay on the previous brain"
    );
}

#[test]
fn non_durable_registry_blocks_metadata_and_forget() {
    let dir = tempdir().unwrap();
    let active = dir.path().join("active.sqlite");
    let (db, key) = live_db(&active);
    let brains = non_durable_state();

    assert!(
        edit_metadata(&db, &brains, &key, BrainMetadataEdit::Name("X")).is_err(),
        "rename on a non-durable registry must fail"
    );
    assert!(
        edit_metadata(&db, &brains, &key, BrainMetadataEdit::Color("teal")).is_err(),
        "recolor on a non-durable registry must fail"
    );
    assert!(
        forget_brain_impl(&db, &brains, "/some/other.sqlite").is_err(),
        "forget on a non-durable registry must fail"
    );
}

#[test]
fn create_brain_does_not_switch_when_the_registry_persist_fails() {
    let dir = tempdir().unwrap();
    let old = dir.path().join("Old");
    let (db, _) = live_db(&old);

    let new = dir.path().join("Work");
    let brains = non_durable_state();

    let result = create_brain_impl(&db, &brains, &new.display().to_string(), Some("Work"));
    assert!(result.is_err(), "create must fail when the switch fails");
    assert!(new.is_dir(), "the user-selected folder must remain");
    assert!(
        new.join("brain.sqlite").is_file(),
        "bootstrap creates the database"
    );
    assert!(new.join("assets").is_dir(), "bootstrap creates assets");
    assert_eq!(db.active_root_path().unwrap(), old.canonicalize().unwrap());
}

#[test]
fn create_brain_refuses_occupied_destinations() {
    let dir = tempdir().unwrap();
    let (db, _) = live_db(&dir.path().join("Old"));
    let target = dir.path().join("Personal");
    std::fs::create_dir_all(&target).unwrap();
    std::fs::write(target.join("notes.md"), "keep").unwrap();
    assert!(create_brain_impl(&db, &memory_state(), target.to_str().unwrap(), None).is_err());
    assert!(!target.join("brain.sqlite").exists());
}

#[test]
fn create_brain_keeps_the_file_on_success() {
    let dir = tempdir().unwrap();
    let old = dir.path().join("Old");
    let (db, _) = live_db(&old);

    let new = dir.path().join("Work");
    let brains = memory_state();

    let info = create_brain_impl(&db, &brains, &new.display().to_string(), Some("Work")).unwrap();
    assert!(info.is_active);
    assert!(
        new.join("brain.sqlite").exists(),
        "the new brain file must survive a successful create"
    );
    let canonical = new.canonicalize().unwrap();
    assert_eq!(db.active_root_path().unwrap(), canonical);
}

#[test]
fn durable_registry_still_allows_writes() {
    let dir = tempdir().unwrap();
    let old = dir.path().join("Old");
    let (db, _) = live_db(&old);

    let new = dir.path().join("Work");
    let (paths, new_conn) = brain_schema::open_brain_root(&new).unwrap();
    let canonical = paths.root_path.clone();

    let brains = memory_state();
    let info = switch_to(&db, &brains, new_conn, paths, None).unwrap();
    assert!(info.is_active);
    assert_eq!(db.active_root_path().unwrap(), canonical);
}
