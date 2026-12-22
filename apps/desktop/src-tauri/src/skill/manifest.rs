//! Atomic `brains.json` manifest sync using the shared `brain-schema` contract.

use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};

use brain_schema::{
    write_brains_manifest_atomic, BrainsManifest, BrainsManifestEntry, BRAINS_MANIFEST_VERSION,
};

use super::catalog::{
    brain_manifest_target, managed_hash, read_installed_skill, SkillPaths, MANAGED_SKILLS,
};
use super::{lock_manifest, lock_skill_io};
use crate::brains::{self, BrainInfo, BrainState};
use crate::db::DbState;
use crate::error::{AppError, AppResult};

fn to_manifest_entry(info: &BrainInfo) -> BrainsManifestEntry {
    BrainsManifestEntry {
        root_path: info.root_path.clone(),
        database_path: info.database_path.clone(),
        assets_path: info.assets_path.clone(),
        name: info.name.clone(),
        color: info.color.clone(),
        created_ms: info.created_ms,
        last_opened_ms: info.last_opened_ms,
        is_active: info.is_active,
        schema_version: info.schema_version,
    }
}

fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

/// Sync `brains.json` next to the managed `brain` skill by querying the current
/// brain list first (outside the skill mutex) and then writing atomically under
/// the skill mutex. Callers must not hold `DbState` or `BrainState` locks.
pub(crate) fn sync_brain_manifest(db: &DbState, brains: &BrainState) -> AppResult<bool> {
    sync_listed_brain_manifest(brains.skill_paths(), || {
        brains::list_brain_infos(db, brains)
    })
}

/// Read the brain list with `list` and write it, as one step relative to other
/// syncs.
pub(super) fn sync_listed_brain_manifest(
    paths: &SkillPaths,
    list: impl FnOnce() -> AppResult<Vec<BrainInfo>>,
) -> AppResult<bool> {
    let _manifest = lock_manifest()?;
    sync_brain_manifest_from_infos(paths, &list()?)
}

/// Sync `brains.json` under an explicit [`SkillPaths`] using a precomputed
/// brain list, serialized by the process-wide skill IO mutex.
pub(super) fn sync_brain_manifest_from_infos(
    paths: &SkillPaths,
    infos: &[BrainInfo],
) -> AppResult<bool> {
    let _guard = lock_skill_io()?;
    sync_brain_manifest_for_paths_locked(paths, infos)
}

/// Inner manifest sync; caller MUST already hold `SKILL_LOCK`.
pub(super) fn sync_brain_manifest_for_paths_locked(
    paths: &SkillPaths,
    infos: &[BrainInfo],
) -> AppResult<bool> {
    if !should_sync_brain_manifest(paths)? {
        return Ok(false);
    }
    write_brain_manifest(paths, infos)?;
    Ok(true)
}

fn should_sync_brain_manifest(paths: &SkillPaths) -> AppResult<bool> {
    if !paths.supported {
        return Ok(false);
    }
    let Some(skill) = MANAGED_SKILLS
        .iter()
        .find(|skill| skill.sync_brain_manifest)
    else {
        return Ok(false);
    };
    let Some(installed) = read_installed_skill(paths, skill)? else {
        return Ok(false);
    };
    Ok(managed_hash(&installed).is_some())
}

fn write_brain_manifest(paths: &SkillPaths, infos: &[BrainInfo]) -> AppResult<()> {
    let Some(skill) = MANAGED_SKILLS
        .iter()
        .find(|skill| skill.sync_brain_manifest)
    else {
        return Ok(());
    };
    let target = brain_manifest_target(paths, skill);
    let manifest = BrainsManifest {
        version: BRAINS_MANIFEST_VERSION,
        updated_at_ms: unix_ms(),
        brains: infos.iter().map(to_manifest_entry).collect(),
    };
    write_brains_manifest_atomic(&target, &manifest)?;
    Ok(())
}

pub(super) fn remove_brain_manifest(paths: &SkillPaths) -> AppResult<()> {
    let Some(skill) = MANAGED_SKILLS
        .iter()
        .find(|skill| skill.sync_brain_manifest)
    else {
        return Ok(());
    };
    let target = brain_manifest_target(paths, skill);
    match fs::remove_file(&target) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(AppError::io(format!(
            "Could not remove brain manifest at {}: {err}",
            target.display()
        ))),
    }
}
