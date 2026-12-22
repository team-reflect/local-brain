use rusqlite::{params, Connection, OptionalExtension};
use serde_json::json;

use super::super::identity::{insert_record_provenance, RecordProvenanceWrite};
use super::super::relationship::{
    cleanup_orphan_relationship_evidence, normalize_relationship_kind,
};
use super::super::text::normalize_optional;
use super::{
    has_current_affiliation, refresh_person_chunks, sync_person_current_affiliation, CurrentRole,
    UnlinkArgs,
};
use crate::commands::compute_last_interaction_at;
use crate::commands::record_ref::{parse_record_ref, require_record};
use crate::error::CliError;
use crate::output::print_json;

/// How a typed link between two record kinds is stored, so [`unlink_records`] can
/// remove it generically. Both variants reference their endpoints by *kind* (e.g.
/// `"person"`), and [`id_for`] resolves the kind to the actual id at call time, so
/// the canonical (alphabetically sorted) endpoint order is irrelevant.
enum LinkSpec {
    /// The link is a row in a join table keyed by two foreign keys; deleting the
    /// row removes the link.
    DeleteJoin {
        table: &'static str,
        a: (&'static str, &'static str),
        b: (&'static str, &'static str),
        /// After a successful delete, resync this kind's denormalized current
        /// affiliation (only the person↔organization affiliation needs it).
        resync_current_affiliation: Option<&'static str>,
    },
    /// The link is a nullable foreign-key column on one entity's own row (no join
    /// table); clearing the column removes the link.
    NullColumn {
        table: &'static str,
        /// (kind, column) identifying the row to update.
        id: (&'static str, &'static str),
        /// (kind, column) of the foreign key to clear.
        fk: (&'static str, &'static str),
    },
}

impl LinkSpec {
    fn unlink(
        &self,
        conn: &Connection,
        left: (&str, &str),
        right: (&str, &str),
    ) -> Result<usize, CliError> {
        let changed = match self {
            LinkSpec::DeleteJoin {
                table,
                a,
                b,
                resync_current_affiliation,
            } => {
                let role_before = match resync_current_affiliation {
                    Some(kind) => {
                        let person_id = id_for(kind, left, right);
                        Some((
                            person_id,
                            has_current_affiliation(conn, person_id)?,
                            CurrentRole::load(conn, person_id)?,
                        ))
                    }
                    None => None,
                };
                let sql = format!("DELETE FROM {table} WHERE {} = ?1 AND {} = ?2", a.1, b.1);
                let changed = conn.execute(
                    &sql,
                    params![id_for(a.0, left, right), id_for(b.0, left, right)],
                )?;
                if changed > 0 {
                    if let Some((person_id, had_current, role)) = role_before {
                        if had_current && !has_current_affiliation(conn, person_id)? {
                            sync_person_current_affiliation(conn, person_id)?;
                        } else {
                            // Only past roles went: the current one still stands.
                            role.restore(conn, person_id)?;
                        }
                        // The profile chunk includes the current role.
                        refresh_person_chunks(conn, person_id)?;
                    }
                }
                changed
            }
            LinkSpec::NullColumn { table, id, fk } => {
                let sql = format!(
                    "UPDATE {table}
                     SET {fk_col} = NULL,
                         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                     WHERE {id_col} = ?1 AND {fk_col} = ?2",
                    fk_col = fk.1,
                    id_col = id.1,
                );
                conn.execute(
                    &sql,
                    params![id_for(id.0, left, right), id_for(fk.0, left, right)],
                )?
            }
        };
        Ok(changed)
    }
}

/// Typed links keyed by the canonical (sorted) `relation_key`. Adding a new
/// linkable pair is a single row here. Asset links are polymorphic
/// (`record_type` / `record_id`) and handled separately in [`unlink_records`].
const LINK_SPECS: &[(&str, LinkSpec)] = &[
    (
        "organization|person",
        LinkSpec::DeleteJoin {
            table: "affiliations",
            a: ("person", "person_id"),
            b: ("organization", "organization_id"),
            resync_current_affiliation: Some("person"),
        },
    ),
    (
        "person|project",
        LinkSpec::DeleteJoin {
            table: "project_people",
            a: ("person", "person_id"),
            b: ("project", "project_id"),
            resync_current_affiliation: None,
        },
    ),
    (
        "person|task",
        LinkSpec::DeleteJoin {
            table: "task_people",
            a: ("person", "person_id"),
            b: ("task", "task_id"),
            resync_current_affiliation: None,
        },
    ),
    (
        "interaction|person",
        LinkSpec::DeleteJoin {
            table: "interaction_participants",
            a: ("interaction", "interaction_id"),
            b: ("person", "person_id"),
            resync_current_affiliation: None,
        },
    ),
    (
        "document|person",
        LinkSpec::DeleteJoin {
            table: "document_people",
            a: ("document", "document_id"),
            b: ("person", "person_id"),
            resync_current_affiliation: None,
        },
    ),
    (
        "organization|project",
        LinkSpec::DeleteJoin {
            table: "project_organizations",
            a: ("organization", "organization_id"),
            b: ("project", "project_id"),
            resync_current_affiliation: None,
        },
    ),
    (
        "document|organization",
        LinkSpec::DeleteJoin {
            table: "document_organizations",
            a: ("document", "document_id"),
            b: ("organization", "organization_id"),
            resync_current_affiliation: None,
        },
    ),
    (
        "interaction|organization",
        LinkSpec::DeleteJoin {
            table: "interaction_organizations",
            a: ("interaction", "interaction_id"),
            b: ("organization", "organization_id"),
            resync_current_affiliation: None,
        },
    ),
    (
        "organization|task",
        LinkSpec::DeleteJoin {
            table: "task_organizations",
            a: ("organization", "organization_id"),
            b: ("task", "task_id"),
            resync_current_affiliation: None,
        },
    ),
    (
        "project|task",
        LinkSpec::NullColumn {
            table: "tasks",
            id: ("task", "id"),
            fk: ("project", "project_id"),
        },
    ),
    (
        "document|project",
        LinkSpec::DeleteJoin {
            table: "project_documents",
            a: ("document", "document_id"),
            b: ("project", "project_id"),
            resync_current_affiliation: None,
        },
    ),
    (
        "interaction|project",
        LinkSpec::DeleteJoin {
            table: "project_interactions",
            a: ("interaction", "interaction_id"),
            b: ("project", "project_id"),
            resync_current_affiliation: None,
        },
    ),
    (
        "document|task",
        LinkSpec::DeleteJoin {
            table: "task_documents",
            a: ("document", "document_id"),
            b: ("task", "task_id"),
            resync_current_affiliation: None,
        },
    ),
    (
        "interaction|task",
        LinkSpec::DeleteJoin {
            table: "task_interactions",
            a: ("interaction", "interaction_id"),
            b: ("task", "task_id"),
            resync_current_affiliation: None,
        },
    ),
    (
        "document|interaction",
        LinkSpec::DeleteJoin {
            table: "document_interactions",
            a: ("document", "document_id"),
            b: ("interaction", "interaction_id"),
            resync_current_affiliation: None,
        },
    ),
];

fn provenance_for_unlink(
    conn: &Connection,
    left_kind: &str,
    left_id: &str,
    right_kind: &str,
    right_id: &str,
    reason: &str,
) -> Result<(), CliError> {
    let metadata = json!({
        "reason": reason,
        "left": format!("{left_kind}:{left_id}"),
        "right": format!("{right_kind}:{right_id}"),
    })
    .to_string();
    for (kind, id) in [(left_kind, left_id), (right_kind, right_id)] {
        insert_record_provenance(
            conn,
            RecordProvenanceWrite {
                record_type: kind,
                record_id: id,
                provenance_kind: "unlinked",
                source_id: None,
                original_path: None,
                original_url: None,
                model: None,
                prompt_fingerprint: None,
                metadata_json: Some(metadata.as_str()),
            },
        )?;
    }
    Ok(())
}

/// Canonical key for a pair of record kinds: the two kinds sorted and joined with
/// `|`, so `(person, organization)` and `(organization, person)` map to the same
/// `LinkSpec`.
fn relation_key(a: &str, b: &str) -> String {
    if a <= b {
        format!("{a}|{b}")
    } else {
        format!("{b}|{a}")
    }
}

/// Resolve the id of whichever endpoint has the given `kind`.
fn id_for<'a>(kind: &str, left: (&'a str, &'a str), right: (&'a str, &'a str)) -> &'a str {
    if left.0 == kind {
        left.1
    } else {
        right.1
    }
}

/// Remove a polymorphic asset link (`asset_links.record_type` / `record_id`)
/// between an asset and any other record.
fn unlink_asset(
    conn: &Connection,
    left: (&str, &str),
    right: (&str, &str),
) -> Result<usize, CliError> {
    let (other_kind, other_id) = if left.0 == "asset" { right } else { left };
    Ok(conn.execute(
        "DELETE FROM asset_links
         WHERE asset_id = ?1 AND record_type = ?2 AND record_id = ?3",
        params![id_for("asset", left, right), other_kind, other_id],
    )?)
}

/// Remove an explicit person-to-person relationship row between two people.
/// When multiple relationship rows exist between the pair (e.g. both `cofounder`
/// and `friend`), disambiguate with `--kind` or `--relationship-id` instead of
/// deleting every kind at once.
fn unlink_person_relationship(
    conn: &Connection,
    left_id: &str,
    right_id: &str,
    kind_filter: Option<&str>,
    relationship_id_filter: Option<&str>,
) -> Result<usize, CliError> {
    let normalized_kind = match normalize_optional(kind_filter) {
        Some(raw) => Some(normalize_relationship_kind(&raw)?),
        None => None,
    };
    let rel_id_filter = normalize_optional(relationship_id_filter);

    let mut stmt = conn.prepare(
        "SELECT id, kind, direction, evidence_ref_id
         FROM person_relationships
         WHERE (from_person_id = ?1 AND to_person_id = ?2)
            OR (from_person_id = ?2 AND to_person_id = ?1)
         ORDER BY kind ASC, id ASC",
    )?;
    let all_matches: Vec<(String, String, String, Option<String>)> = stmt
        .query_map(params![left_id, right_id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let matches: Vec<(String, String, String, Option<String>)> = all_matches
        .into_iter()
        .filter(|(id, kind, _, _)| {
            let id_ok = rel_id_filter.as_deref().is_none_or(|want| id == want);
            let kind_ok = normalized_kind.as_deref().is_none_or(|want| kind == want);
            id_ok && kind_ok
        })
        .collect();

    if matches.len() > 1 {
        let summary = matches
            .iter()
            .map(|(id, kind, dir, _)| format!("{kind} ({dir}, id={id})"))
            .collect::<Vec<_>>()
            .join(", ");
        return Err(CliError::Runtime(format!(
            "multiple relationships exist between person:{left_id} and person:{right_id} ({summary}); pass --kind <kind> or --relationship-id <id>"
        )));
    }
    let Some((id, _, _, evidence_ref_id)) = matches.first() else {
        return Ok(0);
    };
    let changed = conn.execute(
        "DELETE FROM person_relationships WHERE id = ?1",
        params![id],
    )?;
    if changed > 0 {
        if let Some(ev_id) = evidence_ref_id.as_deref() {
            cleanup_orphan_relationship_evidence(conn, ev_id)?;
        }
    }
    Ok(changed)
}

fn resolve_person_self_ref(conn: &Connection, kind: &str, id: String) -> Result<String, CliError> {
    if kind == "person" && id.eq_ignore_ascii_case("self") {
        return conn
            .query_row(
                "SELECT id FROM people WHERE is_self = 1 AND archived_at IS NULL LIMIT 1",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .ok_or_else(|| {
                CliError::NotFound("self person not found (run `brain self set ...`)".into())
            });
    }
    Ok(id)
}

/// Remove a single typed link between two records, identified as `kind:id`. The
/// pair is resolved to a [`LinkSpec`] (or the polymorphic asset-link / symmetric
/// person-relationship path) and the matching join row deleted, or foreign key
/// cleared, with unlink provenance on both endpoints.
pub fn unlink_records(
    conn: &mut Connection,
    json_output: bool,
    args: UnlinkArgs,
) -> Result<(), CliError> {
    let reason = normalize_optional(Some(args.reason))
        .ok_or_else(|| CliError::Runtime("--reason cannot be blank".into()))?;
    let (left_kind, raw_left_id) = parse_record_ref(args.left, "left record")?;
    let (right_kind, raw_right_id) = parse_record_ref(args.right, "right record")?;
    let left_id = resolve_person_self_ref(conn, &left_kind, raw_left_id)?;
    let right_id = resolve_person_self_ref(conn, &right_kind, raw_right_id)?;
    if !(left_kind == "person" && right_kind == "person")
        && (normalize_optional(args.kind).is_some()
            || normalize_optional(args.relationship_id).is_some())
    {
        return Err(CliError::Runtime(
            "--kind and --relationship-id are only supported when unlinking two person records"
                .into(),
        ));
    }
    require_record(conn, &left_kind, &left_id)?;
    require_record(conn, &right_kind, &right_id)?;
    let left = (left_kind.as_str(), left_id.as_str());
    let right = (right_kind.as_str(), right_id.as_str());
    let tx = conn.transaction()?;
    let changed = if left_kind == "asset" || right_kind == "asset" {
        unlink_asset(&tx, left, right)?
    } else if left_kind == "person" && right_kind == "person" {
        unlink_person_relationship(&tx, left.1, right.1, args.kind, args.relationship_id)?
    } else {
        let key = relation_key(&left_kind, &right_kind);
        match LINK_SPECS.iter().find(|(spec_key, _)| *spec_key == key) {
            Some((_, spec)) => spec.unlink(&tx, left, right)?,
            None => {
                return Err(CliError::Runtime(format!(
                    "no typed link between {left_kind} and {right_kind}"
                )));
            }
        }
    };
    // Only record an unlink when a link was actually removed; otherwise the call
    // was a no-op and writing "unlinked" provenance would be misleading.
    if changed > 0 {
        if relation_key(&left_kind, &right_kind) == "interaction|person" {
            let person_id = id_for("person", left, right);
            let last_interaction_at = compute_last_interaction_at(&tx, person_id)?;
            tx.execute(
                "UPDATE people
                 SET last_interaction_at = ?2,
                     updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                 WHERE id = ?1
                   AND is_self = 0
                   AND archived_at IS NULL",
                params![person_id, last_interaction_at.as_deref()],
            )?;
        }
        provenance_for_unlink(&tx, &left_kind, &left_id, &right_kind, &right_id, &reason)?;
    }
    tx.commit()?;
    if json_output {
        print_json(&json!({
            "kind": "unlink",
            "left": { "kind": left_kind, "id": left_id },
            "right": { "kind": right_kind, "id": right_id },
            "rowsRemoved": changed,
        }))
    } else {
        println!("unlinked {} and {}", args.left, args.right);
        Ok(())
    }
}
