//! Managed skill catalogue, bundled assets, and marker/hash classification.

use std::fs;
use std::path::{Path, PathBuf};

use brain_schema::sha256_hex;
use serde::Serialize;

use crate::error::{AppError, AppResult};

pub(super) const BRAIN_SKILL_SOURCE: &str = include_str!("../../../../../skills/brain/SKILL.md");
pub(super) const BRAIN_BACKFILL_SKILL_SOURCE: &str =
    include_str!("../../../../../skills/brain-backfill/SKILL.md");
pub(super) const BRAIN_SYNC_SKILL_SOURCE: &str =
    include_str!("../../../../../skills/brain-sync/SKILL.md");
pub(super) const TASK_REVIEW_SKILL_SOURCE: &str =
    include_str!("../../../../../skills/brain-task-review/SKILL.md");
pub(super) const TASK_REVIEW_SCRIPT_SOURCE: &str =
    include_str!("../../../../../skills/brain-task-review/scripts/task_review.py");

pub(super) const MANAGED_PREFIX: &str = "<!-- local-brain-managed: sha256=";
pub(super) const SCRIPT_MANAGED_PREFIX: &str = "# local-brain-managed: sha256=";
pub(super) const BRAINS_MANIFEST_FILE: &str = "brains.json";

#[derive(Debug, Clone, Copy)]
pub(super) struct ManagedSkill {
    pub(super) id: &'static str,
    pub(super) source: &'static str,
    pub(super) sync_brain_manifest: bool,
    pub(super) scripts: &'static [ManagedScript],
}

#[derive(Debug, Clone, Copy)]
pub(super) struct ManagedScript {
    pub(super) path: &'static str,
    pub(super) source: &'static str,
}

pub(super) const MANAGED_SKILLS: &[ManagedSkill] = &[
    ManagedSkill {
        id: "brain",
        source: BRAIN_SKILL_SOURCE,
        sync_brain_manifest: true,
        scripts: &[],
    },
    ManagedSkill {
        id: "brain-backfill",
        source: BRAIN_BACKFILL_SKILL_SOURCE,
        sync_brain_manifest: false,
        scripts: &[],
    },
    ManagedSkill {
        id: "brain-sync",
        source: BRAIN_SYNC_SKILL_SOURCE,
        sync_brain_manifest: false,
        scripts: &[],
    },
    ManagedSkill {
        id: "brain-task-review",
        source: TASK_REVIEW_SKILL_SOURCE,
        sync_brain_manifest: false,
        scripts: &[ManagedScript {
            path: "scripts/task_review.py",
            source: TASK_REVIEW_SCRIPT_SOURCE,
        }],
    },
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SkillInstallState {
    Unsupported,
    Missing,
    Current,
    Stale,
    Conflict,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillStatus {
    pub supported: bool,
    pub install_target_dir: String,
    pub install_state: SkillInstallState,
    pub skills: Vec<ManagedSkillStatus>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedSkillStatus {
    pub id: String,
    pub install_target_dir: String,
    pub bundled_hash: String,
    pub installed_hash: Option<String>,
    pub install_state: SkillInstallState,
}

/// Resolved destination directory for managed agent skills. Injected into
/// `BrainState` and skill operations so tests operate on temp directories
/// without touching `$HOME`.
#[derive(Debug, Clone)]
pub(crate) struct SkillPaths {
    pub(super) supported: bool,
    pub(super) skills_root: PathBuf,
}

impl SkillPaths {
    /// A disabled skill target (no-op for manifest sync), used by unit tests
    /// that do not exercise skill installation.
    #[cfg(test)]
    pub(crate) fn disabled() -> Self {
        Self {
            supported: false,
            skills_root: PathBuf::new(),
        }
    }
}

/// Resolve the user's `~/.agents/skills` directory via `brain_schema`'s shared
/// `brains.json` manifest path contract (`dirs::home_dir()`).
pub(crate) fn runtime_paths() -> SkillPaths {
    match brain_schema::brains_manifest_path()
        .and_then(|manifest| manifest.parent()?.parent().map(Path::to_path_buf))
    {
        Some(skills_root) => SkillPaths {
            supported: true,
            skills_root,
        },
        None => SkillPaths {
            supported: false,
            skills_root: PathBuf::from("~/.agents/skills"),
        },
    }
}

pub(super) fn status_for(paths: &SkillPaths) -> AppResult<SkillStatus> {
    let skills = MANAGED_SKILLS
        .iter()
        .map(|skill| status_for_skill(paths, skill))
        .collect::<AppResult<Vec<_>>>()?;
    let install_state = aggregate_install_state(&skills, paths.supported);
    Ok(SkillStatus {
        supported: paths.supported,
        install_target_dir: display_path(&paths.skills_root),
        install_state,
        skills,
    })
}

fn status_for_skill(paths: &SkillPaths, skill: &ManagedSkill) -> AppResult<ManagedSkillStatus> {
    let bundled_hash = source_hash(skill);
    let installed = read_installed_skill(paths, skill)?;
    let mut install_state = classify_install(
        installed.as_deref(),
        &bundled_hash,
        &managed_skill_content(skill),
        paths.supported,
    );
    if paths.supported {
        for script in skill.scripts {
            let content = read_optional_file(&script_target(paths, skill, script), "skill script")?;
            let script_state = classify_script(content.as_deref(), script);
            install_state = match (install_state, script_state) {
                (SkillInstallState::Conflict, _) | (_, SkillInstallState::Conflict) => {
                    SkillInstallState::Conflict
                }
                (SkillInstallState::Missing, SkillInstallState::Missing) => {
                    SkillInstallState::Missing
                }
                (SkillInstallState::Current, SkillInstallState::Current) => {
                    SkillInstallState::Current
                }
                _ => SkillInstallState::Stale,
            };
        }
    }
    Ok(ManagedSkillStatus {
        id: skill.id.to_string(),
        install_target_dir: display_path(&install_dir(paths, skill)),
        bundled_hash,
        installed_hash: installed.as_deref().and_then(managed_hash),
        install_state,
    })
}

pub(super) fn read_installed_skill(
    paths: &SkillPaths,
    skill: &ManagedSkill,
) -> AppResult<Option<String>> {
    if !paths.supported {
        return Ok(None);
    }
    read_optional_file(&install_target(paths, skill), "installed skill")
}

pub(super) fn read_optional_file(path: &Path, label: &str) -> AppResult<Option<String>> {
    match fs::read_to_string(path) {
        Ok(content) => Ok(Some(content)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(AppError::io(format!(
            "Could not read {label} at {}: {err}",
            path.display()
        ))),
    }
}

/// Remove `path`, treating an already missing file as success.
pub(super) fn remove_optional_file(path: &Path) -> std::io::Result<()> {
    match fs::remove_file(path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

fn aggregate_install_state(skills: &[ManagedSkillStatus], supported: bool) -> SkillInstallState {
    if !supported {
        return SkillInstallState::Unsupported;
    }
    if skills
        .iter()
        .any(|skill| skill.install_state == SkillInstallState::Conflict)
    {
        return SkillInstallState::Conflict;
    }
    if skills
        .iter()
        .any(|skill| skill.install_state == SkillInstallState::Stale)
    {
        return SkillInstallState::Stale;
    }
    if skills
        .iter()
        .any(|skill| skill.install_state == SkillInstallState::Missing)
    {
        return SkillInstallState::Missing;
    }
    SkillInstallState::Current
}

pub(super) fn classify_install(
    installed: Option<&str>,
    bundled_hash: &str,
    managed_content: &str,
    supported: bool,
) -> SkillInstallState {
    if !supported {
        return SkillInstallState::Unsupported;
    }

    let Some(installed) = installed else {
        return SkillInstallState::Missing;
    };

    let Some(hash) = managed_hash(installed) else {
        return SkillInstallState::Conflict;
    };

    let mut removed_marker = false;
    let source: String = installed
        .split_inclusive('\n')
        .filter(|line| {
            if !removed_marker && line.trim().starts_with(MANAGED_PREFIX) {
                removed_marker = true;
                false
            } else {
                true
            }
        })
        .collect();
    if hash != sha256_hex(source.as_bytes()) {
        return SkillInstallState::Conflict;
    }

    if hash != bundled_hash {
        return SkillInstallState::Stale;
    }

    if installed == managed_content {
        SkillInstallState::Current
    } else {
        SkillInstallState::Conflict
    }
}

pub(super) fn managed_skill_content(skill: &ManagedSkill) -> String {
    insert_marker(skill.source, &source_hash(skill))
}

pub(super) fn script_target(
    paths: &SkillPaths,
    skill: &ManagedSkill,
    script: &ManagedScript,
) -> PathBuf {
    install_dir(paths, skill).join(script.path)
}

pub(super) fn managed_script_content(source: &str) -> String {
    format!(
        "{SCRIPT_MANAGED_PREFIX}{}\n{source}",
        sha256_hex(source.as_bytes())
    )
}

fn classify_script(installed: Option<&str>, script: &ManagedScript) -> SkillInstallState {
    let Some(installed) = installed else {
        return SkillInstallState::Missing;
    };
    if installed == managed_script_content(script.source) {
        return SkillInstallState::Current;
    }
    let Some((marker, source)) = installed.split_once('\n') else {
        return SkillInstallState::Conflict;
    };
    let Some(hash) = marker.strip_prefix(SCRIPT_MANAGED_PREFIX) else {
        return SkillInstallState::Conflict;
    };
    // Like Reflect Open's skill marker, verify ownership against the file's own
    // bytes before replacing an old version. User edits must survive upgrades.
    if hash != sha256_hex(source.as_bytes()) {
        return SkillInstallState::Conflict;
    }
    SkillInstallState::Stale
}

pub(super) fn insert_marker(source: &str, hash: &str) -> String {
    let marker = format!("{MANAGED_PREFIX}{hash} -->");
    if let Some(rest) = source.strip_prefix("---\n") {
        if let Some(index) = rest.find("\n---\n") {
            let split = "---\n".len() + index + "\n---\n".len();
            let (frontmatter, body) = source.split_at(split);
            return format!("{frontmatter}{marker}\n{body}");
        }
    }
    format!("{marker}\n{source}")
}

pub(super) fn managed_hash(content: &str) -> Option<String> {
    content.lines().find_map(|line| {
        let value = line
            .trim()
            .strip_prefix(MANAGED_PREFIX)?
            .strip_suffix(" -->")?;
        Some(value.to_string())
    })
}

pub(super) fn source_hash(skill: &ManagedSkill) -> String {
    sha256_hex(skill.source.as_bytes())
}

pub(super) fn display_path(path: &Path) -> String {
    path.display().to_string()
}

pub(super) fn install_dir(paths: &SkillPaths, skill: &ManagedSkill) -> PathBuf {
    paths.skills_root.join(skill.id)
}

pub(super) fn install_target(paths: &SkillPaths, skill: &ManagedSkill) -> PathBuf {
    install_dir(paths, skill).join("SKILL.md")
}

pub(super) fn brain_manifest_target(paths: &SkillPaths, skill: &ManagedSkill) -> PathBuf {
    install_dir(paths, skill).join(BRAINS_MANIFEST_FILE)
}

/// The managed skill that `brains.json` is written next to.
pub(super) fn brain_manifest_skill() -> Option<&'static ManagedSkill> {
    MANAGED_SKILLS
        .iter()
        .find(|skill| skill.sync_brain_manifest)
}

pub(super) fn managed_skill_by_id(id: &str) -> AppResult<&'static ManagedSkill> {
    MANAGED_SKILLS
        .iter()
        .find(|skill| skill.id == id)
        .ok_or_else(|| AppError::parse(format!("unknown managed skill: {id}")))
}
