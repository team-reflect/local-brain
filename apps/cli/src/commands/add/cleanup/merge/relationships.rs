//! `person_relationships` migration for `brain merge person`: a dry-run plan and
//! the applied move, both remapping endpoints the same way.

use std::collections::HashSet;

use rusqlite::{params, Connection, OptionalExtension};

use crate::commands::add::relationship::{
    canonical_endpoints, default_strength_for_kind, PersonRelationshipRow,
};
use crate::commands::add::text::normalize_optional;
use crate::error::CliError;

#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct PersonRelationshipMergeStats {
    pub(super) moved: usize,
    pub(super) merged: usize,
    pub(super) dropped: usize,
}

/// Where a source relationship lands once `from_person_id` becomes
/// `to_person_id`, or `None` when it would relate the target to themselves.
fn remapped_endpoints(
    row: &PersonRelationshipRow,
    from_person_id: &str,
    to_person_id: &str,
) -> Option<(String, String)> {
    let remap = |id: &str| {
        if id == from_person_id {
            to_person_id.to_string()
        } else {
            id.to_string()
        }
    };
    let (from, to) = (remap(&row.from_person_id), remap(&row.to_person_id));
    (from != to).then(|| canonical_endpoints(from, to, &row.direction))
}

fn load_person_relationships_for(
    conn: &Connection,
    person_id: &str,
) -> Result<Vec<PersonRelationshipRow>, CliError> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {} FROM person_relationships
         WHERE from_person_id = ?1 OR to_person_id = ?1
         ORDER BY created_at ASC, id ASC",
        PersonRelationshipRow::COLUMNS,
    ))?;
    let rows = stmt.query_map(params![person_id], PersonRelationshipRow::from_row)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// Dry-run estimate for migrating `person_relationships` from `from_person_id`
/// onto `to_person_id`: counts moved rows, deduplicated merges, and dropped
/// self-loops.
pub(super) fn plan_person_relationships(
    conn: &Connection,
    from_person_id: &str,
    to_person_id: &str,
) -> Result<PersonRelationshipMergeStats, CliError> {
    let target_rows = load_person_relationships_for(conn, to_person_id)?;
    let mut existing_keys: HashSet<(String, String, String)> = target_rows
        .into_iter()
        .filter(|row| row.from_person_id != from_person_id && row.to_person_id != from_person_id)
        .map(|row| {
            let (f, t) = canonical_endpoints(row.from_person_id, row.to_person_id, &row.direction);
            (f, t, row.kind)
        })
        .collect();

    let source_rows = load_person_relationships_for(conn, from_person_id)?;
    let mut stats = PersonRelationshipMergeStats::default();
    for row in source_rows {
        let Some((new_from, new_to)) = remapped_endpoints(&row, from_person_id, to_person_id)
        else {
            stats.dropped += 1;
            continue;
        };
        let key = (new_from, new_to, row.kind);
        if existing_keys.contains(&key) {
            stats.merged += 1;
        } else {
            existing_keys.insert(key);
            stats.moved += 1;
        }
    }
    Ok(stats)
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
        let Some((new_from, new_to)) = remapped_endpoints(&row, from_person_id, to_person_id)
        else {
            stats.dropped += conn.execute(
                "DELETE FROM person_relationships WHERE id = ?1",
                params![&row.id],
            )?;
            continue;
        };

        let existing: Option<PersonRelationshipRow> = conn
            .query_row(
                &format!(
                    "SELECT {} FROM person_relationships
                     WHERE id <> ?4
                       AND kind = ?3
                       AND (
                         (from_person_id = ?1 AND to_person_id = ?2)
                         OR (?5 = 'undirected' AND direction = 'undirected' AND from_person_id = ?2 AND to_person_id = ?1)
                       )
                     LIMIT 1",
                    PersonRelationshipRow::COLUMNS,
                ),
                params![&new_from, &new_to, &row.kind, &row.id, &row.direction],
                PersonRelationshipRow::from_row,
            )
            .optional()?;

        if let Some(target_row) = existing {
            let default_str = default_strength_for_kind(&row.kind);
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
