//! Atomic install, uninstall, and snapshot-based rollback for managed skills.

use std::path::PathBuf;

use brain_schema::atomic_write_bytes;

use super::catalog::{
    brain_manifest_skill, brain_manifest_target, install_target, managed_script_content,
    managed_skill_by_id, managed_skill_content, read_optional_file, remove_optional_file,
    script_target, status_for, ManagedSkillStatus, SkillInstallState, SkillPaths, SkillStatus,
    MANAGED_SKILLS,
};
use super::manifest::{remove_brain_manifest, sync_brain_manifest_for_paths_locked};
use crate::brains::BrainInfo;
use crate::error::{AppError, AppResult};

#[derive(Debug, Clone)]
pub(super) struct FileSnapshot {
    path: PathBuf,
    content: Option<String>,
}

/// Apply missing/stale skill writes using an already-computed `status` so we
/// do not redundantly re-read every installed skill before mutating.
fn apply_install_from_status(paths: &SkillPaths, status: &SkillStatus) -> AppResult<()> {
    match status.install_state {
        SkillInstallState::Missing | SkillInstallState::Stale => {
            for skill_status in &status.skills {
                if matches!(
                    skill_status.install_state,
                    SkillInstallState::Missing | SkillInstallState::Stale
                ) {
                    let skill = managed_skill_by_id(&skill_status.id)?;
                    let content = managed_skill_content(skill);
                    atomic_write_bytes(&install_target(paths, skill), content.as_bytes())?;
                    for script in skill.scripts {
                        let target = script_target(paths, skill, script);
                        let script_content = managed_script_content(script.source);
                        atomic_write_bytes(&target, script_content.as_bytes())?;
                    }
                }
            }
            Ok(())
        }
        SkillInstallState::Current | SkillInstallState::Unsupported => Ok(()),
        SkillInstallState::Conflict => Err(AppError::io(format!(
            "Refusing to overwrite existing skill at {}",
            conflict_dir(status)
        ))),
    }
}

/// Install managed skills without manifest sync (used by unit tests and
/// `install_and_sync_locked`). Caller holds `SKILL_LOCK` in production.
#[cfg_attr(not(test), allow(dead_code))]
pub(super) fn install_for(paths: &SkillPaths) -> AppResult<SkillStatus> {
    let status = status_for(paths)?;
    if !paths.supported || status.install_state == SkillInstallState::Current {
        return Ok(status);
    }
    apply_install_from_status(paths, &status)?;
    status_for(paths)
}

/// Install managed skills and sync `brains.json` atomically with snapshot
/// rollback on any failure. Caller MUST hold `SKILL_LOCK`.
pub(super) fn install_and_sync_locked(
    paths: &SkillPaths,
    infos: &[BrainInfo],
) -> AppResult<SkillStatus> {
    let status = status_for(paths)?;
    if !paths.supported {
        return Ok(status);
    }
    if status.install_state == SkillInstallState::Conflict {
        apply_install_from_status(paths, &status)?;
    }

    let snapshot = snapshot_install_files(paths)?;
    let installed = apply_install_from_status(paths, &status)
        .and_then(|()| sync_brain_manifest_for_paths_locked(paths, infos));
    rollback_on_error(&snapshot, "install", installed)?;

    if status.install_state == SkillInstallState::Current {
        Ok(status)
    } else {
        status_for(paths)
    }
}

/// Remove managed skills and `brains.json` with snapshot rollback on failure.
/// Caller holds `SKILL_LOCK` in production.
pub(super) fn uninstall_for(paths: &SkillPaths) -> AppResult<SkillStatus> {
    let status = status_for(paths)?;
    if !paths.supported {
        return Ok(status);
    }

    let removable = status.skills.iter().any(is_removable_skill);
    if !removable && status.install_state == SkillInstallState::Conflict {
        return Err(AppError::io(format!(
            "Refusing to remove unmanaged skill at {}",
            conflict_dir(&status)
        )));
    }

    if !removable {
        return Ok(status);
    }

    let snapshot = snapshot_install_files(paths)?;
    let removed = remove_managed_skill_files(paths, &status);
    rollback_on_error(&snapshot, "uninstall", removed)?;

    status_for(paths)
}

/// Restore `snapshot` if `result` failed, reporting a failed restore alongside
/// the original error.
fn rollback_on_error<T>(
    snapshot: &[FileSnapshot],
    action: &str,
    result: AppResult<T>,
) -> AppResult<T> {
    result.map_err(|err| match restore_file_snapshot(snapshot) {
        Ok(()) => err,
        Err(rollback_err) => AppError::io(format!(
            "{err}; also failed to roll back agent skill {action}: {rollback_err}"
        )),
    })
}

/// Directory of the first conflicting skill, for refusal messages.
fn conflict_dir(status: &SkillStatus) -> &str {
    status
        .skills
        .iter()
        .find(|skill| skill.install_state == SkillInstallState::Conflict)
        .map_or(&status.install_target_dir, |skill| {
            &skill.install_target_dir
        })
}

fn is_removable_skill(skill: &ManagedSkillStatus) -> bool {
    matches!(
        skill.install_state,
        SkillInstallState::Current | SkillInstallState::Stale
    )
}

fn remove_managed_skill_files(paths: &SkillPaths, status: &SkillStatus) -> AppResult<()> {
    for skill_status in status
        .skills
        .iter()
        .filter(|skill| is_removable_skill(skill))
    {
        let skill = managed_skill_by_id(&skill_status.id)?;
        remove_optional_file(&install_target(paths, skill))?;
        for script in skill.scripts {
            remove_optional_file(&script_target(paths, skill, script))?;
        }
        if skill.sync_brain_manifest {
            remove_brain_manifest(paths)?;
        }
    }
    Ok(())
}

pub(super) fn snapshot_install_files(paths: &SkillPaths) -> AppResult<Vec<FileSnapshot>> {
    if !paths.supported {
        return Ok(Vec::new());
    }

    let mut snapshots = Vec::with_capacity(MANAGED_SKILLS.len() + 1);
    for skill in MANAGED_SKILLS {
        let path = install_target(paths, skill);
        snapshots.push(FileSnapshot {
            content: read_optional_file(&path, "installed skill")?,
            path,
        });
        for script in skill.scripts {
            let path = script_target(paths, skill, script);
            snapshots.push(FileSnapshot {
                content: read_optional_file(&path, "skill script")?,
                path,
            });
        }
    }
    if let Some(skill) = brain_manifest_skill() {
        let path = brain_manifest_target(paths, skill);
        snapshots.push(FileSnapshot {
            content: read_optional_file(&path, "brain manifest")?,
            path,
        });
    }
    Ok(snapshots)
}

pub(super) fn restore_file_snapshot(snapshot: &[FileSnapshot]) -> AppResult<()> {
    for file in snapshot {
        match &file.content {
            Some(content) => {
                atomic_write_bytes(&file.path, content.as_bytes())?;
            }
            None => remove_optional_file(&file.path).map_err(|err| {
                AppError::io(format!(
                    "Could not remove restored-missing file at {}: {err}",
                    file.path.display()
                ))
            })?,
        }
    }
    Ok(())
}
