//! Lock-ordered state machine coordinating the cross-brain registry (`BrainState`)
//! with the live active SQLite connection (`DbState`).
//!
//! ## Lock Ordering Invariant
//!
//! Every operation that takes more than one lock MUST acquire them in this
//! exact order to prevent deadlocks:
//!
//! ```text
//! brains.switch  ->  db.inner  ->  brains.registry
//! ```
//!
//! - `switch_to` acquires `brains.switch`, then calls `db.swap_after(...)`
//!   (`db.inner`), whose callback calls `brains.register_active(...)`
//!   (`brains.registry`).
//! - `forget_brain_impl` acquires `brains.switch`, inspects `db.active_snapshot()`
//!   (`db.inner`), and either calls `db.clear_after(...)` (`db.inner` ->
//!   `brains.registry`) or locks `brains.registry` directly.
//! - `edit_metadata` acquires `brains.switch`, reads `db.active_snapshot()`
//!   (`db.inner`), then locks `brains.registry`.
//! - `list_brain_infos` and `active_info` read `db.active_snapshot()` (`db.inner`)
//!   and release it before locking `brains.registry`.
//! - Skill manifest syncing runs *after* releasing `brains.switch`, `db.inner`,
//!   and `brains.registry`: `skill`'s manifest mutex comes before all of them
//!   (it reads the brain list), and its file mutex is never nested with them.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use rusqlite::{params, Connection};

use super::registry::{
    active_path, delete_brain_record, ensure_catalogued, find, infos, mark_opened,
    open_memory_registry, open_resilient,
};
use super::types::{
    derive_name, info_from_record, normalize_root, BrainInfo, BrainMetadataEdit, DEFAULT_COLOR,
};
use crate::db::DbState;
use crate::error::{AppError, AppResult};
use crate::skill::SkillPaths;

struct BrainStateInner {
    registry: Mutex<Connection>,
    /// Serializes brain switches, metadata edits, and forgets so registry
    /// updates and live `DbState` swaps stay indivisible.
    switch: Mutex<()>,
    /// Whether `registry` is backed by an on-disk file. `false` only for the
    /// non-persistent in-memory fallback when no on-disk registry can be opened.
    durable: bool,
    /// Canonical path of the registry's own database file, so `open_brain` can
    /// refuse to open it as a brain.
    registry_path: PathBuf,
    /// Startup recovery/fallback diagnostic, if any.
    startup_diagnostic: Option<String>,
    /// Target directory used when syncing the managed `brain` skill's
    /// `brains.json` manifest (injected so tests never touch `$HOME`).
    skill_paths: SkillPaths,
}

/// The process-wide brain registry, backed by its own SQLite database.
#[derive(Clone)]
pub struct BrainState {
    inner: Arc<BrainStateInner>,
}

impl BrainState {
    #[cfg(test)]
    pub(super) fn from_parts(
        conn: Connection,
        durable: bool,
        registry_path: PathBuf,
        startup_diagnostic: Option<String>,
        skill_paths: SkillPaths,
    ) -> Self {
        Self {
            inner: Arc::new(BrainStateInner {
                registry: Mutex::new(conn),
                switch: Mutex::new(()),
                durable,
                registry_path,
                startup_diagnostic,
                skill_paths,
            }),
        }
    }

    /// Load (or create) the registry. A brain is not registered until a root
    /// folder is opened.
    ///
    /// When the OS app data directory cannot be resolved, falls back directly
    /// to a non-durable in-memory registry with a logged diagnostic instead of
    /// opening `"registry.sqlite"` in the process working directory.
    pub fn load() -> Self {
        let skill_paths = crate::skill::runtime_paths();
        let Some(app_data) = brain_schema::app_data_dir() else {
            let diagnostic = "Could not locate app data directory; running brain registry in temporary non-durable memory.".to_string();
            eprintln!("{diagnostic}");
            return Self {
                inner: Arc::new(BrainStateInner {
                    registry: Mutex::new(open_memory_registry()),
                    switch: Mutex::new(()),
                    durable: false,
                    registry_path: PathBuf::new(),
                    startup_diagnostic: Some(diagnostic),
                    skill_paths,
                }),
            };
        };

        let raw_registry_path = app_data.join("registry.sqlite");
        let outcome = open_resilient(&raw_registry_path);
        // open_resilient has created the file (unless it fell back to memory), so
        // canonicalize now to match the canonical path open_brain compares against;
        // on the in-memory fallback the raw path is fine since no brain can ever
        // resolve to an in-memory database.
        let registry_path = raw_registry_path
            .canonicalize()
            .unwrap_or(raw_registry_path);
        Self {
            inner: Arc::new(BrainStateInner {
                registry: Mutex::new(outcome.conn),
                switch: Mutex::new(()),
                durable: outcome.durable,
                registry_path,
                startup_diagnostic: outcome.diagnostic,
                skill_paths,
            }),
        }
    }

    /// Startup diagnostic recorded if the registry required recovery or fell
    /// back to non-durable memory.
    pub fn startup_diagnostic(&self) -> Option<&str> {
        self.inner.startup_diagnostic.as_deref()
    }

    /// Skill installation paths used for `brains.json` manifest syncing.
    pub(crate) fn skill_paths(&self) -> &SkillPaths {
        &self.inner.skill_paths
    }

    pub(super) fn lock(&self) -> AppResult<MutexGuard<'_, Connection>> {
        self.inner
            .registry
            .lock()
            .map_err(|_| AppError::io("the brain registry lock was poisoned by an earlier panic"))
    }

    /// Whether `candidate` is this app's own registry database.
    pub(crate) fn is_registry(&self, candidate: &Path) -> bool {
        if self.inner.registry_path.as_os_str().is_empty() {
            return false;
        }
        let resolved = candidate.canonicalize();
        let candidate = resolved.as_deref().unwrap_or(candidate);
        if self.inner.registry_path == candidate {
            return true;
        }
        matches!(
            self.inner.registry_path.canonicalize(),
            Ok(canonical) if canonical == candidate
        )
    }

    /// Refuse a registry write when running on the non-persistent in-memory
    /// fallback ([`open_resilient`]).
    fn require_durable(&self) -> AppResult<()> {
        if self.inner.durable {
            Ok(())
        } else {
            Err(AppError::io(
                "the brain registry could not be opened or recreated on disk, so it is \
                 running in a temporary in-memory fallback; changes to your brain list \
                 cannot be saved. Restart Local Brain after restoring access to its app \
                 data directory.",
            ))
        }
    }

    /// Acquire the switch lock (outermost lock in the lock ordering invariant).
    fn switch_guard(&self) -> AppResult<MutexGuard<'_, ()>> {
        self.inner
            .switch
            .lock()
            .map_err(|_| AppError::io("the brain switch lock was poisoned by an earlier panic"))
    }

    /// The brain root to open at startup: `$BRAIN_ROOT`, else the last active
    /// root if its folder still exists, else no active brain.
    pub fn active_root_candidate(&self) -> Option<PathBuf> {
        if let Some(root) = brain_schema::resolve_brain_root() {
            return Some(root);
        }
        if let Ok(conn) = self.inner.registry.lock() {
            if let Ok(Some(active)) = active_path(&conn) {
                let stored = PathBuf::from(&active);
                if !active.is_empty() && stored.is_dir() {
                    return Some(stored);
                }
            }
        }
        None
    }

    /// Record `canonical_root` as opened and active, persisting it to the registry
    /// database in one atomic upsert.
    pub fn register_active(&self, canonical_root: &Path, name: Option<&str>) -> AppResult<()> {
        self.require_durable()?;
        let path = canonical_root.display().to_string();
        let conn = self.lock()?;
        mark_opened(&conn, &path, name)
    }

    /// Read the active brain's `BrainInfo` using one atomic `DbState` snapshot
    /// so the path and schema version can never skew across a concurrent switch.
    pub(super) fn active_info(&self, db: &DbState) -> AppResult<Option<BrainInfo>> {
        let snapshot = db.active_snapshot()?;
        let Some(active_brain) = snapshot.active else {
            if let Some(message) = snapshot.startup_error {
                return Err(AppError::no_database(message));
            }
            return Ok(None);
        };
        let active = active_brain.paths.root_path.display().to_string();
        let schema_version = active_brain.schema_version;
        let conn = self.lock()?;
        if let Some(record) = find(&conn, &active)? {
            Ok(Some(info_from_record(record, &active, schema_version)))
        } else {
            // Defensive: the open brain isn't catalogued (e.g. a `$BRAIN_ROOT`
            // pin we never persisted). Synthesize a record from the path.
            Ok(Some(BrainInfo {
                root_path: active.clone(),
                database_path: active_brain.paths.database_path.display().to_string(),
                assets_path: active_brain.paths.assets_path.display().to_string(),
                name: derive_name(Path::new(&active)),
                color: DEFAULT_COLOR.to_string(),
                created_ms: 0,
                last_opened_ms: 0,
                is_active: true,
                schema_version,
            }))
        }
    }
}

fn include_uncatalogued_active(
    mut list: Vec<BrainInfo>,
    active_paths: Option<brain_schema::BrainPaths>,
    schema_version: Option<i64>,
) -> Vec<BrainInfo> {
    if let Some(paths) = active_paths {
        let active = paths.root_path.display().to_string();
        if !list.iter().any(|brain| brain.root_path == active) {
            list.insert(
                0,
                BrainInfo {
                    root_path: active.clone(),
                    database_path: paths.database_path.display().to_string(),
                    assets_path: paths.assets_path.display().to_string(),
                    name: derive_name(&paths.root_path),
                    color: DEFAULT_COLOR.to_string(),
                    created_ms: 0,
                    last_opened_ms: 0,
                    is_active: true,
                    schema_version,
                },
            );
        }
    }
    list
}

/// List every catalogued brain plus any synthesized uncatalogued active brain,
/// reading live path and schema version atomically under one `DbState` lock.
pub(crate) fn list_brain_infos(db: &DbState, brains: &BrainState) -> AppResult<Vec<BrainInfo>> {
    let snapshot = db.active_snapshot()?;
    let (active_paths, schema_version) = match snapshot.active {
        Some(active) => (Some(active.paths), active.schema_version),
        None => (None, None),
    };
    let live_active = active_paths.as_ref().map(|paths| paths.root_path.as_path());
    let conn = brains.lock()?;
    let list = infos(&conn, live_active, schema_version)?;
    Ok(include_uncatalogued_active(
        list,
        active_paths,
        schema_version,
    ))
}

fn log_manifest_sync(result: AppResult<bool>) {
    if let Err(err) = result {
        eprintln!("Could not sync agent skill brain manifest: {err}");
    }
}

/// Refuse a known brain whose folder is still there but whose database is not
/// (moved, deleted, or not downloaded yet by a sync service). Opening it would
/// put an empty brain under the old name, which looks like data loss.
fn require_known_database(brains: &BrainState, root: &Path) -> AppResult<()> {
    let key = normalize_root(&root.display().to_string());
    let known = find(&*brains.lock()?, &key)?.is_some();
    let database = brain_schema::BrainPaths::for_root(&key).database_path;
    if known && matches!(database.try_exists(), Ok(false)) {
        return Err(AppError::not_found(format!(
            "the brain database is missing: {}. Restore it to open this brain again.",
            database.display()
        )));
    }
    Ok(())
}

/// Open the brain to start with: `$BRAIN_ROOT`, then the registry's last active
/// root. Without one the app starts with no database and lets the chooser drive
/// the first open, showing why a remembered brain or the registry failed to load.
pub(crate) fn open_startup_brain(brains: &BrainState) -> DbState {
    let Some(root) = brains.active_root_candidate() else {
        return brains
            .startup_diagnostic()
            .map_or_else(DbState::empty, DbState::empty_with_startup_error);
    };
    // An explicit `$BRAIN_ROOT` may name a folder that has yet to be set up.
    let known = if brain_schema::resolve_brain_root().is_some() {
        Ok(())
    } else {
        require_known_database(brains, &root)
    };
    match known.and_then(|()| open_root_for_brain(brains, &root)) {
        Ok((paths, conn)) => {
            if let Err(err) = brains.register_active(&paths.root_path, None) {
                eprintln!(
                    "Could not register active brain {} at startup: {err}",
                    paths.root_path.display()
                );
            }
            DbState::new(conn, paths)
        }
        Err(err) => DbState::empty_with_startup_error(format!(
            "Could not open the remembered brain at {}: {err}",
            root.display()
        )),
    }
}

pub(super) fn open_root_for_brain(
    brains: &BrainState,
    root: &Path,
) -> AppResult<(brain_schema::BrainPaths, Connection)> {
    let paths = brain_schema::bootstrap_brain_root(root)?;
    if brains.is_registry(&paths.database_path) {
        return Err(AppError::parse(format!(
            "{} is Local Brain's internal brain registry, not a brain database",
            paths.database_path.display()
        )));
    }
    let conn = brain_schema::open_and_migrate(&paths.database_path)?;
    Ok((paths, conn))
}

/// Switch the live database to an already-opened, migrated brain.
pub(super) fn switch_to(
    db: &DbState,
    brains: &BrainState,
    conn: Connection,
    paths: brain_schema::BrainPaths,
    name: Option<&str>,
) -> AppResult<BrainInfo> {
    let info = {
        let _switch = brains.switch_guard()?;
        let root = paths.root_path.clone();
        db.swap_after(conn, paths, || brains.register_active(&root, name))?;
        brains.active_info(db)?.ok_or_else(|| {
            AppError::no_database("the brain switch completed without an active brain")
        })?
    };
    log_manifest_sync(crate::skill::sync_brain_manifest(db, brains));
    Ok(info)
}

pub(super) fn open_brain_impl(
    db: &DbState,
    brains: &BrainState,
    root_path: &str,
) -> AppResult<BrainInfo> {
    let root = Path::new(root_path);
    // Only `create_brain` makes new folders: a missing one here was moved,
    // renamed, unmounted, or mistyped.
    match std::fs::metadata(root) {
        Ok(metadata) if metadata.is_dir() => {}
        Ok(_) => return Err(AppError::parse(format!("not a brain folder: {root_path}"))),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(AppError::not_found(format!(
                "brain folder not found: {root_path}. If you moved it, open it from its new location."
            )));
        }
        Err(err) => return Err(AppError::io(format!("could not open {root_path}: {err}"))),
    }
    require_known_database(brains, root)?;
    let (paths, conn) = open_root_for_brain(brains, root)?;
    switch_to(db, brains, conn, paths, None)
}

pub(super) fn create_brain_impl(
    db: &DbState,
    brains: &BrainState,
    root_path: &str,
    name: Option<&str>,
) -> AppResult<BrainInfo> {
    let target = Path::new(root_path);
    if !target.is_absolute() {
        return Err(AppError::parse(format!(
            "a new brain needs an absolute folder path: {root_path}"
        )));
    }
    if target.exists() && !target.is_dir() {
        return Err(AppError::parse(format!(
            "a file already exists at {root_path} — choose a folder instead"
        )));
    }
    // Suggested destinations must never silently open or rename an existing brain.
    if target.is_dir()
        && std::fs::read_dir(target)
            .map_err(|err| AppError::io(err.to_string()))?
            .next()
            .is_some()
    {
        return Err(AppError::parse(
            "That folder already contains files. Choose an empty folder or open an existing brain.",
        ));
    }
    let (paths, conn) = open_root_for_brain(brains, target)?;
    switch_to(db, brains, conn, paths, name)
}

/// Apply a typed single-column metadata edit (rename / color) to a catalogued
/// brain and return [`BrainInfo`] for the **edited** brain.
///
/// Works whether the edited brain is the active brain, a non-active catalogued
/// brain, or edited when no brain is currently active. Runs `ensure_catalogued`
/// (when editing an uncatalogued live active brain), the `UPDATE`, and the
/// readback inside one SQLite transaction while holding `brains.switch`.
pub(super) fn edit_metadata(
    db: &DbState,
    brains: &BrainState,
    raw_root_path: &str,
    edit: BrainMetadataEdit<'_>,
) -> AppResult<BrainInfo> {
    let info = {
        let _switch = brains.switch_guard()?;
        brains.require_durable()?;
        let key = normalize_root(raw_root_path);
        let snapshot = db.active_snapshot()?;
        let (live_active, active_schema_version) = match snapshot.active {
            Some(active) => (
                Some(normalize_root(
                    &active.paths.root_path.display().to_string(),
                )),
                active.schema_version,
            ),
            None => (None, None),
        };
        let record = {
            let conn = brains.lock()?;
            let tx = conn.unchecked_transaction()?;
            if live_active.as_deref() == Some(key.as_str()) {
                ensure_catalogued(&tx, &key)?;
            }
            let affected = match edit {
                BrainMetadataEdit::Name(name) => tx.execute(
                    "UPDATE brains SET name = ?2 WHERE path = ?1",
                    params![key, name],
                )?,
                BrainMetadataEdit::Color(color) => tx.execute(
                    "UPDATE brains SET color = ?2 WHERE path = ?1",
                    params![key, color],
                )?,
            };
            if affected == 0 {
                return Err(AppError::not_found(format!(
                    "no brain registered at {raw_root_path}"
                )));
            }
            let record = find(&tx, &key)?.ok_or_else(|| {
                AppError::not_found(format!("no brain registered at {raw_root_path}"))
            })?;
            tx.commit()?;
            record
        };
        info_from_record(
            record,
            live_active.as_deref().unwrap_or(""),
            active_schema_version,
        )
    };
    log_manifest_sync(crate::skill::sync_brain_manifest(db, brains));
    Ok(info)
}

pub(super) fn forget_brain_impl(
    db: &DbState,
    brains: &BrainState,
    root_path: &str,
) -> AppResult<Vec<BrainInfo>> {
    let list = {
        let _switch = brains.switch_guard()?;
        let key = normalize_root(root_path);
        let snapshot = db.active_snapshot()?;
        let live_active_str = snapshot
            .active
            .as_ref()
            .map(|active| active.paths.root_path.display().to_string());
        let forgetting_live_active = live_active_str.as_deref() == Some(key.as_str());

        // A non-durable (in-memory fallback) registry would lose the removal on
        // restart, so reject it rather than report a forget that silently comes back.
        brains.require_durable()?;

        if forgetting_live_active {
            db.clear_after(|| {
                let conn = brains.lock()?;
                delete_brain_record(&conn, &key, root_path, None, true, true)
            })?;
        } else {
            let conn = brains.lock()?;
            delete_brain_record(
                &conn,
                &key,
                root_path,
                live_active_str.as_deref(),
                false,
                false,
            )?;
        }

        list_brain_infos(db, brains)?
    };
    log_manifest_sync(crate::skill::sync_brain_manifest(db, brains));
    Ok(list)
}
