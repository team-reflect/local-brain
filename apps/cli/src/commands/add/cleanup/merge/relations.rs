//! Declarative one-to-many relation specs, generic count/move engine, and
//! contact-handle merge classifier for person merges.

use rusqlite::{params, Connection};

use super::super::contacts::active_contact_owner_excluding;
use crate::error::CliError;

#[derive(Debug, Default)]
pub(super) struct MoveStats {
    pub(super) moved: usize,
    pub(super) merged: usize,
}

/// Declarative description of a one-to-many relation a person merge can move from
/// the source person onto the target. A single spec drives BOTH the dry-run
/// estimate ([`count_relation`]) and the applied move ([`move_relation`]), so the
/// two can never disagree about what counts as a duplicate.
pub(super) struct RelationSpec {
    pub(super) table: &'static str,
    pub(super) person_col: &'static str,
    pub(super) filters: &'static [(&'static str, &'static str)],
    pub(super) dedup_cols: &'static [&'static str],
    pub(super) touch_updated_at: bool,
}

impl RelationSpec {
    fn filter_clause(&self, alias: &str) -> String {
        self.filters
            .iter()
            .map(|(col, value)| format!(" AND {alias}{col} = '{value}'"))
            .collect()
    }
}

pub(super) const EMAILS: RelationSpec = RelationSpec {
    table: "person_emails",
    person_col: "person_id",
    filters: &[],
    dedup_cols: &["normalized_email"],
    touch_updated_at: true,
};
pub(super) const PHONES: RelationSpec = RelationSpec {
    table: "person_phones",
    person_col: "person_id",
    filters: &[],
    dedup_cols: &["normalized_phone"],
    touch_updated_at: true,
};
pub(super) const PARTICIPANTS: RelationSpec = RelationSpec {
    table: "interaction_participants",
    person_col: "person_id",
    filters: &[],
    dedup_cols: &["interaction_id"],
    touch_updated_at: false,
};
pub(super) const DOCUMENT_LINKS: RelationSpec = RelationSpec {
    table: "document_people",
    person_col: "person_id",
    filters: &[],
    dedup_cols: &["document_id"],
    touch_updated_at: false,
};
pub(super) const PROJECT_LINKS: RelationSpec = RelationSpec {
    table: "project_people",
    person_col: "person_id",
    filters: &[],
    dedup_cols: &["project_id"],
    touch_updated_at: false,
};
pub(super) const TASK_LINKS: RelationSpec = RelationSpec {
    table: "task_people",
    person_col: "person_id",
    filters: &[],
    dedup_cols: &["task_id"],
    touch_updated_at: false,
};
pub(super) const ASSET_LINKS: RelationSpec = RelationSpec {
    table: "asset_links",
    person_col: "record_id",
    filters: &[("record_type", "person")],
    dedup_cols: &["asset_id", "role"],
    touch_updated_at: false,
};
pub(super) const MEMORY_LINKS: RelationSpec = RelationSpec {
    table: "memory_links",
    person_col: "record_id",
    filters: &[("record_type", "person")],
    dedup_cols: &["memory_id", "role"],
    touch_updated_at: false,
};
pub(super) const TAGGINGS: RelationSpec = RelationSpec {
    table: "taggings",
    person_col: "record_id",
    filters: &[("record_type", "person")],
    dedup_cols: &["tag_id"],
    touch_updated_at: false,
};
pub(super) const AFFILIATIONS: RelationSpec = RelationSpec {
    table: "affiliations",
    person_col: "person_id",
    filters: &[],
    dedup_cols: &["organization_id", "title"],
    touch_updated_at: false,
};
pub(super) const EXTERNAL_IDENTITIES: RelationSpec = RelationSpec {
    table: "external_identities",
    person_col: "entity_id",
    filters: &[("entity_type", "person")],
    dedup_cols: &["source_id", "kind", "external_id"],
    touch_updated_at: false,
};
pub(super) const EVIDENCE_REFS: RelationSpec = RelationSpec {
    table: "evidence_refs",
    person_col: "subject_id",
    filters: &[("subject_type", "person")],
    dedup_cols: &["chunk_id", "quote_start", "quote_end"],
    touch_updated_at: false,
};

pub(super) struct ContactChannel {
    pub(super) spec: &'static RelationSpec,
    pub(super) is_email: bool,
    pub(super) noun: &'static str,
}

pub(super) const EMAIL_CHANNEL: ContactChannel = ContactChannel {
    spec: &EMAILS,
    is_email: true,
    noun: "email",
};
pub(super) const PHONE_CHANNEL: ContactChannel = ContactChannel {
    spec: &PHONES,
    is_email: false,
    noun: "phone",
};

pub(super) fn count(conn: &Connection, sql: &str, args: &[&str]) -> Result<usize, CliError> {
    let value: i64 = conn.query_row(sql, rusqlite::params_from_iter(args.iter()), |row| {
        row.get(0)
    })?;
    Ok(value as usize)
}

/// Dry-run estimate for one relation: how many rows would move versus collapse
/// into an existing target row.
pub(super) fn count_relation(
    conn: &Connection,
    spec: &RelationSpec,
    from_person_id: &str,
    to_person_id: &str,
) -> Result<MoveStats, CliError> {
    let total_sql = format!(
        "SELECT COUNT(*) FROM {table} WHERE {person_col} = ?1{filters}",
        table = spec.table,
        person_col = spec.person_col,
        filters = spec.filter_clause(""),
    );
    let dedup_match = spec
        .dedup_cols
        .iter()
        .map(|col| format!("COALESCE(target.{col}, '') = COALESCE(source.{col}, '')"))
        .collect::<Vec<_>>()
        .join(" AND ");
    let duplicate_sql = format!(
        "SELECT COUNT(*)
         FROM {table} source
         WHERE source.{person_col} = ?1{source_filters}
           AND EXISTS (
             SELECT 1 FROM {table} target
             WHERE target.{person_col} = ?2{target_filters}
               AND {dedup_match}
           )",
        table = spec.table,
        person_col = spec.person_col,
        source_filters = spec.filter_clause("source."),
        target_filters = spec.filter_clause("target."),
    );
    let total = count(conn, &total_sql, &[from_person_id])?;
    let merged = count(conn, &duplicate_sql, &[from_person_id, to_person_id])?;
    Ok(MoveStats {
        moved: total.saturating_sub(merged),
        merged,
    })
}

/// Apply one relation move: re-point each source row to the target, or delete it
/// when the target already owns an equivalent row (per the spec's dedup columns).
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
        filters = spec.filter_clause(""),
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
    let exists_sql = format!(
        "SELECT EXISTS(SELECT 1 FROM {table} WHERE {person_col} = ?1{filters} AND {dedup_match})",
        table = spec.table,
        person_col = spec.person_col,
        filters = spec.filter_clause(""),
    );
    let delete_sql = format!("DELETE FROM {} WHERE id = ?1", spec.table);
    let update_sql = if spec.touch_updated_at {
        format!(
            "UPDATE {table} SET {person_col} = ?2, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1",
            table = spec.table,
            person_col = spec.person_col,
        )
    } else {
        format!(
            "UPDATE {table} SET {person_col} = ?2 WHERE id = ?1",
            table = spec.table,
            person_col = spec.person_col,
        )
    };

    let mut stats = MoveStats::default();
    for (id, keys) in rows {
        let mut exists_params: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(keys.len() + 1);
        exists_params.push(&to_person_id);
        for key in &keys {
            exists_params.push(key);
        }
        let exists: bool = conn.query_row(
            &exists_sql,
            rusqlite::params_from_iter(exists_params),
            |row| row.get(0),
        )?;
        if exists {
            stats.merged += conn.execute(&delete_sql, params![id])?;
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
    channel: &ContactChannel,
    from_person_id: &str,
    to_person_id: &str,
) -> Result<Vec<ContactDecision>, CliError> {
    let table = channel.spec.table;
    let normalized_col = channel.spec.dedup_cols[0];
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
        let action = if let Some(owner) = active_contact_owner_excluding(
            conn,
            channel.is_email,
            &normalized,
            from_person_id,
            to_person_id,
        )? {
            ContactAction::Skip(owner)
        } else {
            let target_has: bool = conn.query_row(
                &format!(
                    "SELECT EXISTS(SELECT 1 FROM {table} WHERE person_id = ?1 AND {normalized_col} = ?2)"
                ),
                params![to_person_id, normalized],
                |row| row.get(0),
            )?;
            if target_has {
                ContactAction::Merge
            } else {
                ContactAction::Move
            }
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
    channel: &ContactChannel,
    to_person_id: &str,
    decisions: &[ContactDecision],
) -> Result<(), CliError> {
    let table = channel.spec.table;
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
                conn.execute(
                    &format!("DELETE FROM {table} WHERE id = ?1"),
                    params![decision.id],
                )?;
            }
            ContactAction::Skip(_) => {}
        }
    }
    Ok(())
}
