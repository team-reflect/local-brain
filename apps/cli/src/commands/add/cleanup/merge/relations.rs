//! Declarative one-to-many relation specs, the generic move engine, and the
//! contact-handle merge classifier for person merges.

use rusqlite::{params, types::Value as SqlValue, Connection, OptionalExtension};

use super::super::contacts::{active_contact_owner_excluding, person_has_handle, ContactKind};
use crate::error::CliError;

#[derive(Debug, Default)]
pub(super) struct MoveStats {
    pub(super) moved: usize,
    pub(super) merged: usize,
}

/// Declarative description of a one-to-many relation a merge can move from the
/// source record onto the target with [`move_relation`].
pub(super) struct RelationSpec {
    pub(super) table: &'static str,
    pub(super) person_col: &'static str,
    pub(super) filters: &'static [(&'static str, &'static str)],
    pub(super) dedup_cols: &'static [&'static str],
    /// Descriptive columns the surviving row takes from a collapsed duplicate when
    /// its own are blank. Columns in one group only make sense together.
    pub(super) fill_groups: &'static [&'static [&'static str]],
}

impl RelationSpec {
    fn filter_clause(&self) -> String {
        self.filters
            .iter()
            .map(|(col, value)| format!(" AND {col} = '{value}'"))
            .collect()
    }
}

pub(super) const PARTICIPANTS: RelationSpec = RelationSpec {
    table: "interaction_participants",
    person_col: "person_id",
    filters: &[],
    dedup_cols: &["interaction_id"],
    fill_groups: &[
        &["role"],
        &["handle", "normalized_handle"],
        &["display_name"],
        &["source_id"],
    ],
};
pub(super) const DOCUMENT_LINKS: RelationSpec = RelationSpec {
    table: "document_people",
    person_col: "person_id",
    filters: &[],
    dedup_cols: &["document_id"],
    fill_groups: &[&["role"]],
};
pub(super) const PROJECT_LINKS: RelationSpec = RelationSpec {
    table: "project_people",
    person_col: "person_id",
    filters: &[],
    dedup_cols: &["project_id"],
    fill_groups: &[&["role"]],
};
pub(super) const TASK_LINKS: RelationSpec = RelationSpec {
    table: "task_people",
    person_col: "person_id",
    filters: &[],
    dedup_cols: &["task_id"],
    fill_groups: &[&["role"]],
};
pub(super) const ASSET_LINKS: RelationSpec = RelationSpec {
    table: "asset_links",
    person_col: "record_id",
    filters: &[("record_type", "person")],
    dedup_cols: &["asset_id", "role"],
    fill_groups: &[&["caption"], &["sort_order"]],
};
pub(super) const MEMORY_LINKS: RelationSpec = RelationSpec {
    table: "memory_links",
    person_col: "record_id",
    filters: &[("record_type", "person")],
    dedup_cols: &["memory_id", "role"],
    fill_groups: &[],
};
pub(super) const TAGGINGS: RelationSpec = RelationSpec {
    table: "taggings",
    person_col: "record_id",
    filters: &[("record_type", "person")],
    dedup_cols: &["tag_id"],
    fill_groups: &[&["source_id"]],
};
pub(super) const EVIDENCE_REFS: RelationSpec = RelationSpec {
    table: "evidence_refs",
    person_col: "subject_id",
    filters: &[("subject_type", "person")],
    // `note` tells apart relationships cited from one chunk.
    dedup_cols: &["chunk_id", "quote_start", "quote_end", "note"],
    fill_groups: &[],
};

pub(super) const SUGGESTION_LINKS: RelationSpec = RelationSpec {
    table: "suggestion_links",
    person_col: "record_id",
    filters: &[("record_type", "person")],
    dedup_cols: &["suggestion_id"],
    fill_groups: &[&["role"]],
};

/// [`RelationSpec::fill_groups`] for the email and phone handle tables.
const CONTACT_FILL_GROUPS: &[&[&str]] = &[&["label"], &["source_id"]];

pub(super) fn count(conn: &Connection, sql: &str, args: &[&str]) -> Result<usize, CliError> {
    let value: i64 = conn.query_row(sql, rusqlite::params_from_iter(args.iter()), |row| {
        row.get(0)
    })?;
    Ok(value as usize)
}

/// Point everything citing evidence ref `from_id` at `to_id`, so deleting the
/// former does not clear the citation.
pub(super) fn repoint_evidence_ref(
    conn: &Connection,
    from_id: &str,
    to_id: &str,
) -> Result<(), CliError> {
    for table in ["person_relationships", "affiliations"] {
        conn.execute(
            &format!("UPDATE {table} SET evidence_ref_id = ?2 WHERE evidence_ref_id = ?1"),
            params![from_id, to_id],
        )?;
    }
    Ok(())
}

/// Delete a row of `table` that duplicates `survivor_id`, first handing over
/// whatever the survivor lacks (see [`RelationSpec::fill_groups`]).
pub(super) fn collapse_duplicate_row(
    conn: &Connection,
    table: &str,
    fill_groups: &[&[&str]],
    duplicate_id: &str,
    survivor_id: &str,
) -> Result<usize, CliError> {
    if table == EVIDENCE_REFS.table {
        repoint_evidence_ref(conn, duplicate_id, survivor_id)?;
    }
    let mut fills = Vec::with_capacity(fill_groups.len());
    for group in fill_groups {
        let values = conn.query_row(
            &format!("SELECT {} FROM {table} WHERE id = ?1", group.join(", ")),
            params![duplicate_id],
            |row| {
                (0..group.len())
                    .map(|index| row.get::<_, SqlValue>(index))
                    .collect::<rusqlite::Result<Vec<_>>>()
            },
        )?;
        fills.push((group, values));
    }
    // Delete before filling: the duplicate may hold a unique key being handed over.
    let deleted = conn.execute(
        &format!("DELETE FROM {table} WHERE id = ?1"),
        params![duplicate_id],
    )?;
    for (group, values) in fills {
        let set = group
            .iter()
            .enumerate()
            .map(|(index, col)| format!("{col} = ?{}", index + 2))
            .collect::<Vec<_>>()
            .join(", ");
        let blank = group
            .iter()
            .map(|col| format!("COALESCE(trim({col}), '') = ''"))
            .collect::<Vec<_>>()
            .join(" AND ");
        // OR IGNORE: a third row already recording this participant handle and role
        // keeps it, and the merge goes on.
        let mut fill_params = vec![SqlValue::from(survivor_id.to_string())];
        fill_params.extend(values);
        conn.execute(
            &format!("UPDATE OR IGNORE {table} SET {set} WHERE id = ?1 AND {blank}"),
            rusqlite::params_from_iter(fill_params),
        )?;
    }
    Ok(deleted)
}

/// Apply one relation move: re-point each source row to the target, or delete it
/// when the target already owns an equivalent row (per the spec's dedup columns),
/// after filling that row's blanks from it.
pub(super) fn move_relation(
    conn: &Connection,
    spec: &RelationSpec,
    from_person_id: &str,
    to_person_id: &str,
) -> Result<MoveStats, CliError> {
    let key_cols = spec.dedup_cols.join(", ");
    let select_sql = format!(
        "SELECT id, {key_cols} FROM {table} WHERE {person_col} = ?1{filters} ORDER BY {key_cols}, id",
        table = spec.table,
        person_col = spec.person_col,
        filters = spec.filter_clause(),
    );
    let rows = {
        let mut stmt = conn.prepare(&select_sql)?;
        let key_count = spec.dedup_cols.len();
        let rows = stmt.query_map(params![from_person_id], |row| {
            let id: String = row.get(0)?;
            let mut keys = Vec::with_capacity(key_count);
            for index in 0..key_count {
                keys.push(row.get::<_, rusqlite::types::Value>(index + 1)?);
            }
            Ok((id, keys))
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };

    let dedup_match = spec
        .dedup_cols
        .iter()
        .enumerate()
        .map(|(index, col)| format!("COALESCE({col}, '') = COALESCE(?{}, '')", index + 2))
        .collect::<Vec<_>>()
        .join(" AND ");
    let survivor_sql = format!(
        "SELECT id FROM {table} WHERE {person_col} = ?1{filters} AND {dedup_match}
         ORDER BY created_at, id LIMIT 1",
        table = spec.table,
        person_col = spec.person_col,
        filters = spec.filter_clause(),
    );
    let update_sql = format!(
        "UPDATE {table} SET {person_col} = ?2 WHERE id = ?1",
        table = spec.table,
        person_col = spec.person_col,
    );

    let mut stats = MoveStats::default();
    for (id, keys) in rows {
        let mut survivor_params: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(keys.len() + 1);
        survivor_params.push(&to_person_id);
        for key in &keys {
            survivor_params.push(key);
        }
        let survivor: Option<String> = conn
            .query_row(
                &survivor_sql,
                rusqlite::params_from_iter(survivor_params),
                |row| row.get(0),
            )
            .optional()?;
        if let Some(survivor) = survivor {
            stats.merged +=
                collapse_duplicate_row(conn, spec.table, spec.fill_groups, &id, &survivor)?;
        } else {
            stats.moved += conn.execute(&update_sql, params![id, to_person_id])?;
        }
    }
    Ok(stats)
}

pub(super) enum ContactAction {
    Move,
    Merge,
    /// Another active person (id carried for the warning) still owns the handle;
    /// leave it on the source rather than create a second active owner.
    Skip(String),
}

pub(super) struct ContactDecision {
    pub(super) normalized: String,
    pub(super) id: String,
    pub(super) action: ContactAction,
}

/// Classify each source contact handle as move / merge-into-target / skip (a third
/// active person already owns it).
pub(super) fn classify_contact_moves(
    conn: &Connection,
    kind: &ContactKind,
    from_person_id: &str,
    to_person_id: &str,
) -> Result<Vec<ContactDecision>, CliError> {
    let table = kind.table;
    let normalized_col = kind.normalized_col;
    let rows = {
        let mut stmt = conn.prepare(&format!(
            "SELECT id, {normalized_col} FROM {table} WHERE person_id = ?1 ORDER BY {normalized_col}, id"
        ))?;
        let rows = stmt.query_map(params![from_person_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut decisions = Vec::with_capacity(rows.len());
    for (id, normalized) in rows {
        let action = if let Some(owner) =
            active_contact_owner_excluding(conn, kind, &normalized, from_person_id, to_person_id)?
        {
            ContactAction::Skip(owner)
        } else if person_has_handle(conn, to_person_id, &normalized, kind)? {
            ContactAction::Merge
        } else {
            ContactAction::Move
        };
        decisions.push(ContactDecision {
            normalized,
            id,
            action,
        });
    }
    Ok(decisions)
}

/// Summarize contact decisions into move/merge counts plus a warning per handle
/// left on the source because another active person still owns it.
pub(super) fn contact_stats(decisions: &[ContactDecision], noun: &str) -> (MoveStats, Vec<String>) {
    let mut stats = MoveStats::default();
    let mut warnings = Vec::new();
    for decision in decisions {
        match &decision.action {
            ContactAction::Move => stats.moved += 1,
            ContactAction::Merge => stats.merged += 1,
            ContactAction::Skip(owner) => warnings.push(format!(
                "{noun} {} left on source: still owned by active person {owner}",
                decision.normalized
            )),
        }
    }
    (stats, warnings)
}

/// Execute contact decisions: re-point moves onto the target, delete merges, and
/// leave skips in place.
pub(super) fn apply_contact_decisions(
    conn: &Connection,
    kind: &ContactKind,
    to_person_id: &str,
    decisions: &[ContactDecision],
) -> Result<(), CliError> {
    let table = kind.table;
    let normalized_col = kind.normalized_col;
    for decision in decisions {
        match decision.action {
            ContactAction::Move => {
                conn.execute(
                    &format!(
                        "UPDATE {table} SET person_id = ?2, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1"
                    ),
                    params![decision.id, to_person_id],
                )?;
            }
            ContactAction::Merge => {
                let survivor: String = conn.query_row(
                    &format!(
                        "SELECT id FROM {table} WHERE person_id = ?1 AND {normalized_col} = ?2"
                    ),
                    params![to_person_id, decision.normalized],
                    |row| row.get(0),
                )?;
                collapse_duplicate_row(conn, table, CONTACT_FILL_GROUPS, &decision.id, &survivor)?;
            }
            ContactAction::Skip(_) => {}
        }
    }
    Ok(())
}
