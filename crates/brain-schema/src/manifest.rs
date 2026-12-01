//! Shared `~/.agents/skills/brain/brains.json` manifest schema and IO helpers.
//!
//! Keeps the desktop skill installer (`local-brain-desktop`) and CLI MCP
//! resolver (`brain-cli`) byte-for-byte aligned on manifest serialization and
//! deserialization.

use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::fs_util::atomic_write_bytes;

/// Current `brains.json` manifest format version.
pub const BRAINS_MANIFEST_VERSION: u8 = 1;

const AGENT_SKILL_DIR: &str = ".agents";
const SKILLS_DIR: &str = "skills";
const BRAIN_SKILL_ID: &str = "brain";
const BRAINS_MANIFEST_FILENAME: &str = "brains.json";

fn default_manifest_version() -> u8 {
    BRAINS_MANIFEST_VERSION
}

/// One catalogued brain entry inside `brains.json`.
///
/// Field names and ordering match desktop's `BrainInfo` camelCase JSON schema
/// byte-for-byte, while accepting snake_case aliases and optional metadata
/// fields when reading hand-crafted or legacy manifests.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrainsManifestEntry {
    #[serde(alias = "root_path")]
    pub root_path: String,
    #[serde(default, alias = "database_path")]
    pub database_path: String,
    #[serde(default, alias = "assets_path")]
    pub assets_path: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub color: String,
    #[serde(default, alias = "created_ms")]
    pub created_ms: u64,
    #[serde(default, alias = "last_opened_ms")]
    pub last_opened_ms: u64,
    #[serde(default, alias = "is_active")]
    pub is_active: bool,
    #[serde(default, alias = "schema_version")]
    pub schema_version: Option<i64>,
}

/// Top-level `brains.json` manifest written next to the managed `brain` skill.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrainsManifest {
    #[serde(default = "default_manifest_version")]
    pub version: u8,
    #[serde(default, alias = "updated_at_ms")]
    pub updated_at_ms: u64,
    #[serde(default)]
    pub brains: Vec<BrainsManifestEntry>,
}

impl BrainsManifest {
    /// Resolve the preferred brain root from this manifest: the first entry
    /// with `is_active == true` and a non-empty `root_path`, otherwise the
    /// first entry with a non-empty `root_path`.
    pub fn active_root_path(&self) -> Option<PathBuf> {
        self.brains
            .iter()
            .find(|entry| entry.is_active && !entry.root_path.trim().is_empty())
            .or_else(|| {
                self.brains
                    .iter()
                    .find(|entry| !entry.root_path.trim().is_empty())
            })
            .map(|entry| PathBuf::from(entry.root_path.trim()))
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum RawBrainsManifest {
    Wrapped(BrainsManifest),
    List(Vec<BrainsManifestEntry>),
}

/// Canonical path to the user's `brains.json` manifest
/// (`~/.agents/skills/brain/brains.json`), resolved via `dirs::home_dir()`.
pub fn brains_manifest_path() -> Option<PathBuf> {
    let home = dirs::home_dir()?;
    Some(brains_manifest_path_for_home(&home))
}

/// Manifest path under an explicit home directory.
pub fn brains_manifest_path_for_home(home: &Path) -> PathBuf {
    home.join(AGENT_SKILL_DIR)
        .join(SKILLS_DIR)
        .join(BRAIN_SKILL_ID)
        .join(BRAINS_MANIFEST_FILENAME)
}

/// Read and parse a `brains.json` manifest from `path`.
///
/// Accepts both the standard `{ version, updatedAtMs, brains: [...] }` object
/// format and legacy bare JSON array `[...]` manifests.
pub fn read_brains_manifest(path: &Path) -> io::Result<BrainsManifest> {
    let raw = std::fs::read_to_string(path)?;
    let parsed: RawBrainsManifest = serde_json::from_str(&raw)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    Ok(match parsed {
        RawBrainsManifest::Wrapped(manifest) => manifest,
        RawBrainsManifest::List(brains) => BrainsManifest {
            version: BRAINS_MANIFEST_VERSION,
            updated_at_ms: 0,
            brains,
        },
    })
}

/// Serialize `manifest` as pretty-printed JSON with a trailing newline and
/// write it atomically to `path`.
pub fn write_brains_manifest_atomic(path: &Path, manifest: &BrainsManifest) -> io::Result<()> {
    let mut json = serde_json::to_string_pretty(manifest)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    json.push('\n');
    atomic_write_bytes(path, json.as_bytes())
}
