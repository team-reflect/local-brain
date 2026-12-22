//! CLI cleanup primitives for safe backfills: archive, unlink, person contact
//! maintenance, and person merge. These commands deliberately stay provider
//! neutral and operate on the durable SQLite schema directly in one transaction.

mod archive;
mod chunks;
pub(super) mod contacts;
mod merge;
mod unlink;

use rusqlite::{params, Connection};
use serde_json::json;

use super::identity::{insert_record_provenance, RecordProvenanceWrite};
use super::links::replace_chunks;
use super::person_profile_text;
use super::text::normalize_optional;
use crate::error::CliError;

pub use archive::archive_record;
pub use chunks::{repair_exact_chunks, RepairExactChunksArgs};
pub use contacts::{
    person_email_add, person_email_remove, person_phone_add, person_phone_remove, rename_person,
    repair_person_email_move, repair_person_phone_move,
};
pub(crate) use merge::merge_ai_note_references;
pub use merge::merge_person;
pub use unlink::unlink_records;

pub struct MergePersonArgs<'a> {
    pub from_person_id: &'a str,
    pub to_person_id: &'a str,
    pub dry_run: bool,
    pub reason: Option<&'a str>,
}

pub struct ArchiveArgs<'a> {
    pub kind: ArchiveKind,
    pub id: &'a str,
    pub reason: Option<&'a str>,
}

#[derive(Clone, Copy)]
pub enum ArchiveKind {
    Person,
    Organization,
    Interaction,
    Document,
}

impl ArchiveKind {
    fn record_type(self) -> &'static str {
        match self {
            ArchiveKind::Person => "person",
            ArchiveKind::Organization => "organization",
            ArchiveKind::Interaction => "interaction",
            ArchiveKind::Document => "document",
        }
    }

    fn table(self) -> &'static str {
        match self {
            ArchiveKind::Person => "people",
            ArchiveKind::Organization => "organizations",
            ArchiveKind::Interaction => "interactions",
            ArchiveKind::Document => "documents",
        }
    }
}

pub struct UnlinkArgs<'a> {
    pub left: &'a str,
    pub right: &'a str,
    pub reason: &'a str,
    pub kind: Option<&'a str>,
    pub relationship_id: Option<&'a str>,
}

pub struct PersonRenameArgs<'a> {
    pub person_id: &'a str,
    pub full_name: &'a str,
}

pub struct PersonContactArgs<'a> {
    pub person_id: &'a str,
    pub value: &'a str,
}

pub struct PersonEmailMoveArgs<'a> {
    pub email: &'a str,
    pub from_person_id: &'a str,
    pub to_person_id: &'a str,
    pub relink_participants: bool,
}

pub struct PersonPhoneMoveArgs<'a> {
    pub phone: &'a str,
    pub from_person_id: &'a str,
    pub to_person_id: &'a str,
    pub relink_participants: bool,
}

fn reason_metadata(reason: Option<&str>) -> Option<String> {
    normalize_optional(reason).map(|reason| json!({ "reason": reason }).to_string())
}

fn insert_cleanup_provenance(
    conn: &Connection,
    record_type: &str,
    record_id: &str,
    provenance_kind: &str,
    reason: Option<&str>,
) -> Result<(), CliError> {
    let metadata = reason_metadata(reason);
    insert_record_provenance(
        conn,
        RecordProvenanceWrite {
            record_type,
            record_id,
            provenance_kind,
            source_id: None,
            original_path: None,
            original_url: None,
            model: None,
            prompt_fingerprint: None,
            metadata_json: metadata.as_deref(),
        },
    )
}

fn refresh_person_chunks(conn: &Connection, person_id: &str) -> Result<usize, CliError> {
    let text = person_profile_text(conn, person_id)?;
    replace_chunks(conn, "person", person_id, &text)
}

/// The person columns the affiliation triggers recompute: a cache of the current
/// affiliation, but also the only home of a role written without one (for example
/// by `enrich person`). The sync blanks them when no affiliation is current, so
/// cleanup snapshots them around writes that do not end the current role.
struct CurrentRole {
    organization_id: Option<String>,
    title: Option<String>,
    department: Option<String>,
    role_family: Option<String>,
    seniority: Option<String>,
}

impl CurrentRole {
    fn load(conn: &Connection, person_id: &str) -> Result<Self, CliError> {
        Ok(conn.query_row(
            "SELECT current_organization_id, current_title, current_department,
                    role_family, seniority
             FROM people WHERE id = ?1",
            params![person_id],
            |row| {
                Ok(Self {
                    organization_id: row.get(0)?,
                    title: row.get(1)?,
                    department: row.get(2)?,
                    role_family: row.get(3)?,
                    seniority: row.get(4)?,
                })
            },
        )?)
    }

    /// Fill the blanks of the person's current affiliation from this role, when both
    /// describe the same job: no other employer or title is recorded here.
    fn complete_current_affiliation(
        &self,
        conn: &Connection,
        person_id: &str,
    ) -> Result<(), CliError> {
        // OR IGNORE: another row may already hold that title at this employer.
        conn.execute(
            "UPDATE OR IGNORE affiliations
             SET title = COALESCE(NULLIF(trim(title), ''), ?3),
                 department = COALESCE(NULLIF(trim(department), ''), ?4),
                 role_family = COALESCE(NULLIF(trim(role_family), ''), ?5),
                 seniority = COALESCE(NULLIF(trim(seniority), ''), ?6),
                 updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             WHERE person_id = ?1
               AND is_current = 1
               AND (?2 IS NULL OR organization_id = ?2)
               AND (?3 IS NULL OR COALESCE(trim(title), '') IN ('', ?3))",
            params![
                person_id,
                self.organization_id,
                normalize_optional(self.title.as_deref()),
                normalize_optional(self.department.as_deref()),
                normalize_optional(self.role_family.as_deref()),
                normalize_optional(self.seniority.as_deref()),
            ],
        )?;
        Ok(())
    }

    /// This role's title, if `merged` no longer has it.
    fn title_replaced_by(&self, merged: &Self) -> Option<String> {
        normalize_optional(self.title.as_deref())
            .filter(|title| normalize_optional(merged.title.as_deref()).as_ref() != Some(title))
    }

    /// Put the snapshot back, leaving columns it had blank as the sync set them.
    /// A current affiliation still decides the organization.
    fn restore(&self, conn: &Connection, person_id: &str) -> Result<(), CliError> {
        conn.execute(
            "UPDATE people
             SET current_organization_id = CASE
                   WHEN EXISTS (
                     SELECT 1 FROM affiliations WHERE person_id = ?1 AND is_current = 1
                   ) THEN current_organization_id
                   ELSE COALESCE(?2, current_organization_id) END,
                 current_title = COALESCE(?3, current_title),
                 current_department = COALESCE(?4, current_department),
                 role_family = COALESCE(?5, role_family),
                 seniority = COALESCE(?6, seniority)
             WHERE id = ?1",
            params![
                person_id,
                self.organization_id,
                normalize_optional(self.title.as_deref()),
                normalize_optional(self.department.as_deref()),
                normalize_optional(self.role_family.as_deref()),
                normalize_optional(self.seniority.as_deref()),
            ],
        )?;
        Ok(())
    }
}

fn has_current_affiliation(conn: &Connection, person_id: &str) -> Result<bool, CliError> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM affiliations WHERE person_id = ?1 AND is_current = 1)",
        params![person_id],
        |row| row.get(0),
    )?)
}

fn sync_person_current_affiliation(conn: &Connection, person_id: &str) -> Result<(), CliError> {
    conn.execute(
        "UPDATE people
         SET current_organization_id = (
               SELECT organization_id FROM affiliations
               WHERE person_id = ?1 AND is_current = 1
               ORDER BY is_primary DESC, updated_at DESC, id DESC LIMIT 1
             ),
             current_title = (
               SELECT title FROM affiliations
               WHERE person_id = ?1 AND is_current = 1
               ORDER BY is_primary DESC, updated_at DESC, id DESC LIMIT 1
             ),
             current_department = (
               SELECT department FROM affiliations
               WHERE person_id = ?1 AND is_current = 1
               ORDER BY is_primary DESC, updated_at DESC, id DESC LIMIT 1
             ),
             role_family = (
               SELECT role_family FROM affiliations
               WHERE person_id = ?1 AND is_current = 1
               ORDER BY is_primary DESC, updated_at DESC, id DESC LIMIT 1
             ),
             seniority = (
               SELECT seniority FROM affiliations
               WHERE person_id = ?1 AND is_current = 1
               ORDER BY is_primary DESC, updated_at DESC, id DESC LIMIT 1
             ),
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?1",
        params![person_id],
    )?;
    Ok(())
}
