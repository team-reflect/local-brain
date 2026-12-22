//! Profile field merging, affiliation/external-identity bespoke movers, and
//! merge provenance for `brain merge person`.

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::json;

use super::super::contacts::active_contact_owner_excluding;
use super::relations::{count, MoveStats};
use crate::commands::add::identity::{insert_record_provenance, RecordProvenanceWrite};
use crate::commands::add::text::{normalize_email, normalize_optional, normalize_phone};
use crate::error::CliError;

/// The 18 profile columns evaluated for blank-fill during a person merge.
/// Shared by both [`profile_fields_filled`] and [`fill_person_profile_from_source`]
/// so dry-run counts and applied updates stay in lockstep.
const MERGE_PROFILE_FIELDS: &[&str] = &[
    "preferred_name",
    "headline",
    "summary",
    "primary_email",
    "primary_phone",
    "location",
    "city",
    "region",
    "country",
    "timezone",
    "linkedin_url",
    "website",
    "important_dates_json",
    "current_title",
    "current_department",
    "current_organization_id",
    "role_family",
    "seniority",
];

/// The subset of [`MERGE_PROFILE_FIELDS`] that describes the current job.
const CURRENT_ROLE_FIELDS: &[&str] = &[
    "current_title",
    "current_department",
    "current_organization_id",
    "role_family",
    "seniority",
];

fn merge_profile_fields(fill_current_role: bool) -> impl Iterator<Item = &'static str> {
    MERGE_PROFILE_FIELDS
        .iter()
        .copied()
        .filter(move |field| fill_current_role || !CURRENT_ROLE_FIELDS.contains(field))
}

struct AffiliationMergeRow {
    id: String,
    organization_id: String,
    title: Option<String>,
    title_key: String,
    department: Option<String>,
    role: Option<String>,
    role_family: Option<String>,
    seniority: Option<String>,
    is_current: i64,
    is_primary: i64,
    started_on: Option<String>,
    ended_on: Option<String>,
    notes: Option<String>,
    evidence_ref_id: Option<String>,
}

type ExternalIdentityConflict = (String, String, String, String, String);

/// Reject the merge (even on dry-run) when a source external identity is already
/// claimed by some entity other than the target — that is an ownership conflict,
/// not a duplicate to collapse.
pub(super) fn ensure_external_identities_mergeable(
    conn: &Connection,
    from_person_id: &str,
    to_person_id: &str,
) -> Result<(), CliError> {
    let conflict: Option<ExternalIdentityConflict> = conn
        .query_row(
            "SELECT source.source_id, source.kind, source.external_id,
                    owner.entity_type, owner.entity_id
             FROM external_identities source
             JOIN external_identities owner
               ON owner.source_id = source.source_id
              AND owner.kind = source.kind
              AND owner.external_id = source.external_id
              AND owner.id <> source.id
             WHERE source.entity_type = 'person'
               AND source.entity_id = ?1
               AND NOT (owner.entity_type = 'person' AND owner.entity_id = ?2)
             LIMIT 1",
            params![from_person_id, to_person_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .optional()?;
    if let Some((source_id, kind, external_id, entity_type, entity_id)) = conflict {
        return Err(CliError::Runtime(format!(
            "external identity {source_id}:{kind}:{external_id} is already owned by {entity_type}:{entity_id}"
        )));
    }
    Ok(())
}

/// Count how many of [`MERGE_PROFILE_FIELDS`] would be filled on `to_person_id`
/// from `from_person_id` in a single query.
pub(super) fn profile_fields_filled(
    conn: &Connection,
    from_person_id: &str,
    to_person_id: &str,
    fill_current_role: bool,
) -> Result<usize, CliError> {
    let sum_terms = merge_profile_fields(fill_current_role)
        .map(|field| {
            format!(
                "CASE WHEN source.{field} IS NOT NULL
                       AND trim(CAST(source.{field} AS TEXT)) != ''
                       AND (target.{field} IS NULL OR trim(CAST(target.{field} AS TEXT)) = '')
                      THEN 1 ELSE 0 END"
            )
        })
        .collect::<Vec<_>>()
        .join(" + ");
    let sql = format!(
        "SELECT COALESCE({sum_terms}, 0)
         FROM people source
         JOIN people target ON target.id = ?2
         WHERE source.id = ?1"
    );
    let filled: i64 = conn.query_row(&sql, params![from_person_id, to_person_id], |row| {
        row.get(0)
    })?;
    Ok(filled.max(0) as usize)
}

/// Whether the merge would change the target's notes.
pub(super) fn notes_would_change(
    conn: &Connection,
    from_person_id: &str,
    to_person_id: &str,
) -> Result<bool, CliError> {
    let (source_notes, target_notes): (Option<String>, Option<String>) = conn.query_row(
        "SELECT source.notes, target.notes
         FROM people source
         JOIN people target ON target.id = ?2
         WHERE source.id = ?1",
        params![from_person_id, to_person_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let Some(source_notes) = normalize_optional(source_notes.as_deref()) else {
        return Ok(false);
    };
    Ok(match normalize_optional(target_notes.as_deref()) {
        None => true,
        Some(target_notes) => target_notes != source_notes,
    })
}

pub(super) fn source_provenance_rows(
    conn: &Connection,
    from_person_id: &str,
) -> Result<usize, CliError> {
    count(
        conn,
        "SELECT COUNT(*) FROM record_provenance WHERE record_type = 'person' AND record_id = ?1",
        &[from_person_id],
    )
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct PersonRelationshipMergeStats {
    pub(super) moved: usize,
    pub(super) merged: usize,
    pub(super) dropped: usize,
}

struct PersonRelationshipMergeRow {
    id: String,
    from_person_id: String,
    to_person_id: String,
    kind: String,
    direction: String,
    strength: Option<i64>,
    confidence: Option<f64>,
    started_on: Option<String>,
    ended_on: Option<String>,
    notes: Option<String>,
    evidence_ref_id: Option<String>,
    source_id: Option<String>,
}

fn canonical_relationship_endpoints(from: String, to: String, direction: &str) -> (String, String) {
    if direction == "undirected" && from > to {
        (to, from)
    } else {
        (from, to)
    }
}

fn load_person_relationships_for(
    conn: &Connection,
    person_id: &str,
) -> Result<Vec<PersonRelationshipMergeRow>, CliError> {
    let mut stmt = conn.prepare(
        "SELECT id, from_person_id, to_person_id, kind, direction, strength,
                confidence, started_on, ended_on, notes, evidence_ref_id, source_id
         FROM person_relationships
         WHERE from_person_id = ?1 OR to_person_id = ?1
         ORDER BY created_at ASC, id ASC",
    )?;
    let rows = stmt.query_map(params![person_id], |row| {
        Ok(PersonRelationshipMergeRow {
            id: row.get(0)?,
            from_person_id: row.get(1)?,
            to_person_id: row.get(2)?,
            kind: row.get(3)?,
            direction: row.get(4)?,
            strength: row.get(5)?,
            confidence: row.get(6)?,
            started_on: row.get(7)?,
            ended_on: row.get(8)?,
            notes: row.get(9)?,
            evidence_ref_id: row.get(10)?,
            source_id: row.get(11)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// Migrate `person_relationships` referencing `from_person_id` onto
/// `to_person_id`: drop self-loops, re-canonicalize undirected endpoints so
/// `from_person_id < to_person_id`, and merge duplicate `(from, to, kind)` rows
/// onto the target keeping the strongest signal and non-blank notes.
pub(super) fn move_person_relationships(
    conn: &Connection,
    from_person_id: &str,
    to_person_id: &str,
) -> Result<PersonRelationshipMergeStats, CliError> {
    let source_rows = load_person_relationships_for(conn, from_person_id)?;
    let mut stats = PersonRelationshipMergeStats::default();

    for row in source_rows {
        let remapped_from = if row.from_person_id == from_person_id {
            to_person_id.to_string()
        } else {
            row.from_person_id
        };
        let remapped_to = if row.to_person_id == from_person_id {
            to_person_id.to_string()
        } else {
            row.to_person_id
        };
        if remapped_from == remapped_to {
            stats.dropped += conn.execute(
                "DELETE FROM person_relationships WHERE id = ?1",
                params![&row.id],
            )?;
            continue;
        }

        let (new_from, new_to) =
            canonical_relationship_endpoints(remapped_from, remapped_to, &row.direction);

        let existing: Option<PersonRelationshipMergeRow> = conn
            .query_row(
                "SELECT id, from_person_id, to_person_id, kind, direction, strength,
                        confidence, started_on, ended_on, notes, evidence_ref_id, source_id
                 FROM person_relationships
                 WHERE id <> ?4
                   AND kind = ?3
                   AND (
                     (from_person_id = ?1 AND to_person_id = ?2)
                     OR (?5 = 'undirected' AND direction = 'undirected' AND from_person_id = ?2 AND to_person_id = ?1)
                   )
                 LIMIT 1",
                params![&new_from, &new_to, &row.kind, &row.id, &row.direction],
                |r| {
                    Ok(PersonRelationshipMergeRow {
                        id: r.get(0)?,
                        from_person_id: r.get(1)?,
                        to_person_id: r.get(2)?,
                        kind: r.get(3)?,
                        direction: r.get(4)?,
                        strength: r.get(5)?,
                        confidence: r.get(6)?,
                        started_on: r.get(7)?,
                        ended_on: r.get(8)?,
                        notes: r.get(9)?,
                        evidence_ref_id: r.get(10)?,
                        source_id: r.get(11)?,
                    })
                },
            )
            .optional()?;

        if let Some(target_row) = existing {
            let default_str = crate::commands::add::default_strength_for_kind(&row.kind);
            let target_eff = target_row.strength.unwrap_or(default_str);
            let source_eff = row.strength.unwrap_or(default_str);
            let merged_strength = if target_eff > source_eff {
                target_row.strength
            } else if source_eff > target_eff {
                row.strength
            } else {
                target_row.strength.or(row.strength)
            };
            let merged_confidence = match (target_row.confidence, row.confidence) {
                (Some(a), Some(b)) => Some(a.max(b)),
                (a, b) => a.or(b),
            };
            let merged_started_on = match (
                normalize_optional(target_row.started_on.as_deref()),
                normalize_optional(row.started_on.as_deref()),
            ) {
                (Some(a), Some(b)) => Some(if a <= b { a } else { b }),
                (a, b) => a.or(b),
            };
            // If either row is still active (ended_on is None), keep the merged row active.
            let merged_ended_on = match (
                normalize_optional(target_row.ended_on.as_deref()),
                normalize_optional(row.ended_on.as_deref()),
            ) {
                (Some(a), Some(b)) => Some(if a >= b { a } else { b }),
                _ => None,
            };
            let merged_notes = normalize_optional(target_row.notes.as_deref())
                .or_else(|| normalize_optional(row.notes.as_deref()));
            let merged_evidence = target_row.evidence_ref_id.or(row.evidence_ref_id);
            let merged_source = target_row.source_id.or(row.source_id);

            conn.execute(
                "UPDATE person_relationships
                 SET strength = ?2,
                     confidence = ?3,
                     started_on = ?4,
                     ended_on = ?5,
                     notes = ?6,
                     evidence_ref_id = ?7,
                     source_id = ?8,
                     updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                 WHERE id = ?1",
                params![
                    &target_row.id,
                    merged_strength,
                    merged_confidence,
                    merged_started_on.as_deref(),
                    merged_ended_on.as_deref(),
                    merged_notes.as_deref(),
                    merged_evidence.as_deref(),
                    merged_source.as_deref(),
                ],
            )?;
            stats.merged += conn.execute(
                "DELETE FROM person_relationships WHERE id = ?1",
                params![&row.id],
            )?;
        } else {
            stats.moved += conn.execute(
                "UPDATE person_relationships
                 SET from_person_id = ?2,
                     to_person_id = ?3,
                     updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                 WHERE id = ?1",
                params![&row.id, &new_from, &new_to],
            )?;
        }
    }

    Ok(stats)
}

/// Move affiliations onto the target, preserving at most one `is_current` and
/// one `is_primary` row and enriching duplicate `(org, title)` rows before
/// dropping the source row.
pub(super) fn move_affiliations(
    conn: &Connection,
    from_person_id: &str,
    to_person_id: &str,
) -> Result<MoveStats, CliError> {
    let target_has_current: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM affiliations WHERE person_id = ?1 AND is_current = 1)",
        params![to_person_id],
        |row| row.get(0),
    )?;
    let target_has_primary: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM affiliations WHERE person_id = ?1 AND is_primary = 1)",
        params![to_person_id],
        |row| row.get(0),
    )?;
    let rows = {
        let mut stmt = conn.prepare(
            "SELECT id, organization_id, title, COALESCE(title, ''), department, role,
                    role_family, seniority, is_current, is_primary,
                    started_on, ended_on, notes, evidence_ref_id
             FROM affiliations
             WHERE person_id = ?1
             ORDER BY created_at, id",
        )?;
        let rows = stmt.query_map(params![from_person_id], |row| {
            Ok(AffiliationMergeRow {
                id: row.get(0)?,
                organization_id: row.get(1)?,
                title: row.get(2)?,
                title_key: row.get(3)?,
                department: row.get(4)?,
                role: row.get(5)?,
                role_family: row.get(6)?,
                seniority: row.get(7)?,
                is_current: row.get(8)?,
                is_primary: row.get(9)?,
                started_on: row.get(10)?,
                ended_on: row.get(11)?,
                notes: row.get(12)?,
                evidence_ref_id: row.get(13)?,
            })
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut stats = MoveStats::default();
    let mut current_taken = target_has_current;
    let mut primary_taken = target_has_primary;
    for row in rows {
        let existing_target_id: Option<String> = conn
            .query_row(
                "SELECT id FROM affiliations
               WHERE person_id = ?1
                 AND organization_id = ?2
                 AND COALESCE(title, '') = ?3
               LIMIT 1",
                params![to_person_id, row.organization_id, row.title_key],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(existing_target_id) = existing_target_id {
            let promote_current = row.is_current == 1 && !current_taken;
            let promote_primary = row.is_primary == 1 && !primary_taken;
            conn.execute(
                "UPDATE affiliations
                 SET title = CASE
                       WHEN (title IS NULL OR trim(title) = '') AND ?2 IS NOT NULL THEN ?2 ELSE title END,
                     department = CASE
                       WHEN (department IS NULL OR trim(department) = '') AND ?3 IS NOT NULL THEN ?3 ELSE department END,
                     role = CASE
                       WHEN (role IS NULL OR trim(role) = '') AND ?4 IS NOT NULL THEN ?4 ELSE role END,
                     role_family = CASE
                       WHEN (role_family IS NULL OR trim(role_family) = '') AND ?5 IS NOT NULL THEN ?5 ELSE role_family END,
                     seniority = CASE
                       WHEN (seniority IS NULL OR trim(seniority) = '') AND ?6 IS NOT NULL THEN ?6 ELSE seniority END,
                     is_current = CASE WHEN ?7 = 1 THEN 1 ELSE is_current END,
                     is_primary = CASE WHEN ?8 = 1 THEN 1 ELSE is_primary END,
                     started_on = COALESCE(NULLIF(trim(started_on), ''), ?9),
                     -- An end date left on a current job hides the person as a
                     -- current colleague, so a promoted row takes the source's.
                     ended_on = CASE
                       WHEN ?7 = 1 THEN ?10
                       WHEN is_current = 1 THEN ended_on
                       ELSE COALESCE(NULLIF(trim(ended_on), ''), ?10) END,
                     notes = CASE
                       WHEN COALESCE(trim(notes), '') = '' THEN ?11
                       WHEN ?11 IS NULL OR trim(notes) = ?11 THEN notes
                       ELSE notes || char(10) || char(10) || ?11 END,
                     evidence_ref_id = COALESCE(evidence_ref_id, ?12),
                     updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                 WHERE id = ?1",
                params![
                    existing_target_id,
                    row.title.as_deref(),
                    row.department.as_deref(),
                    row.role.as_deref(),
                    row.role_family.as_deref(),
                    row.seniority.as_deref(),
                    i64::from(promote_current),
                    i64::from(promote_primary),
                    normalize_optional(row.started_on.as_deref()),
                    normalize_optional(row.ended_on.as_deref()),
                    normalize_optional(row.notes.as_deref()),
                    row.evidence_ref_id.as_deref(),
                ],
            )?;
            current_taken |= promote_current;
            primary_taken |= promote_primary;
            stats.merged +=
                conn.execute("DELETE FROM affiliations WHERE id = ?1", params![row.id])?;
        } else {
            let keep_current = row.is_current == 1 && !current_taken;
            let keep_primary = row.is_primary == 1 && !primary_taken;
            stats.moved += conn.execute(
                "UPDATE affiliations
                 SET person_id = ?2,
                     is_current = ?3,
                     is_primary = ?4,
                     updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                 WHERE id = ?1",
                params![
                    row.id,
                    to_person_id,
                    i64::from(keep_current),
                    i64::from(keep_primary)
                ],
            )?;
            current_taken |= keep_current;
            primary_taken |= keep_primary;
        }
    }
    Ok(stats)
}

/// Move external identities onto the target, rejecting any identity already
/// owned by a third entity.
pub(super) fn move_external_identities(
    conn: &Connection,
    from_person_id: &str,
    to_person_id: &str,
) -> Result<MoveStats, CliError> {
    let rows = {
        let mut stmt = conn.prepare(
            "SELECT id, source_id, kind, external_id
             FROM external_identities
             WHERE entity_type = 'person' AND entity_id = ?1
             ORDER BY source_id, kind, external_id, id",
        )?;
        let rows = stmt.query_map(params![from_person_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
            ))
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut stats = MoveStats::default();
    for (id, source_id, kind, external_id) in rows {
        let owner: Option<(String, String)> = conn
            .query_row(
                "SELECT entity_type, entity_id
                 FROM external_identities
                 WHERE source_id = ?1
                   AND kind = ?2
                   AND external_id = ?3
                   AND id <> ?4
                 LIMIT 1",
                params![source_id, kind, external_id, id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        match owner {
            Some((entity_type, entity_id))
                if entity_type == "person" && entity_id == to_person_id =>
            {
                stats.merged +=
                    conn.execute("DELETE FROM external_identities WHERE id = ?1", params![id])?;
            }
            Some((entity_type, entity_id)) => {
                return Err(CliError::Runtime(format!(
                    "external identity {source_id}:{kind}:{external_id} is already owned by {entity_type}:{entity_id}"
                )));
            }
            None => {
                stats.moved += conn.execute(
                    "UPDATE external_identities
                     SET entity_id = ?2,
                         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                     WHERE id = ?1",
                    params![id, to_person_id],
                )?;
            }
        }
    }
    Ok(stats)
}

pub(super) fn insert_merge_provenance(
    conn: &Connection,
    from_person_id: &str,
    to_person_id: &str,
    reason: Option<&str>,
) -> Result<(), CliError> {
    let metadata = match normalize_optional(reason) {
        Some(reason) => json!({
            "reason": reason,
            "fromPersonId": from_person_id,
            "toPersonId": to_person_id,
        }),
        None => json!({
            "fromPersonId": from_person_id,
            "toPersonId": to_person_id,
        }),
    }
    .to_string();
    insert_record_provenance(
        conn,
        RecordProvenanceWrite {
            record_type: "person",
            record_id: to_person_id,
            provenance_kind: "merged",
            source_id: None,
            original_path: None,
            original_url: None,
            model: None,
            prompt_fingerprint: None,
            metadata_json: Some(metadata.as_str()),
        },
    )
}

/// Fill blank target profile fields from the source person, skipping
/// `primary_email` / `primary_phone` if owned by a third active person so
/// handle ownership invariants are never violated even momentarily.
pub(super) fn fill_person_profile_from_source(
    conn: &Connection,
    from_person_id: &str,
    to_person_id: &str,
    fill_current_role: bool,
) -> Result<(), CliError> {
    let (source_email, source_phone): (Option<String>, Option<String>) = conn.query_row(
        "SELECT primary_email, primary_phone FROM people WHERE id = ?1",
        params![from_person_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let copy_email = match normalize_email(source_email.as_deref()) {
        Some(norm) => {
            active_contact_owner_excluding(conn, true, &norm, from_person_id, to_person_id)?
                .is_none()
        }
        None => false,
    };
    let copy_phone = match normalize_phone(source_phone.as_deref()) {
        Some(norm) => {
            active_contact_owner_excluding(conn, false, &norm, from_person_id, to_person_id)?
                .is_none()
        }
        None => false,
    };

    let set_clauses = merge_profile_fields(fill_current_role)
        .filter(|&field| {
            (field != "primary_email" || copy_email) && (field != "primary_phone" || copy_phone)
        })
        .map(|field| {
            if field == "current_organization_id" {
                format!(
                    "{field} = COALESCE(target.{field}, (SELECT {field} FROM people WHERE id = ?1))"
                )
            } else {
                format!(
                    "{field} = COALESCE(NULLIF(trim(target.{field}), ''), (SELECT {field} FROM people WHERE id = ?1))"
                )
            }
        })
        .collect::<Vec<_>>()
        .join(",\n             ");

    let sql = format!(
        "UPDATE people AS target
         SET {set_clauses},
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE target.id = ?2"
    );
    conn.execute(&sql, params![from_person_id, to_person_id])?;

    let (source_notes, target_notes): (Option<String>, Option<String>) = conn.query_row(
        "SELECT source.notes, target.notes
         FROM people source
         JOIN people target ON target.id = ?2
         WHERE source.id = ?1",
        params![from_person_id, to_person_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    if let Some(source_notes) = normalize_optional(source_notes.as_deref()) {
        match normalize_optional(target_notes.as_deref()) {
            None => {
                conn.execute(
                    "UPDATE people
                     SET notes = ?2,
                         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                     WHERE id = ?1",
                    params![to_person_id, source_notes],
                )?;
            }
            Some(target_notes) if target_notes != source_notes => {
                let appended =
                    format!("{target_notes}\n\nMerged from {from_person_id}:\n{source_notes}");
                conn.execute(
                    "UPDATE people
                     SET notes = ?2,
                         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                     WHERE id = ?1",
                    params![to_person_id, appended],
                )?;
            }
            _ => {}
        }
    }
    Ok(())
}
