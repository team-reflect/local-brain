//! Source resolution, content-hash dedupe, and the `external_identities`
//! read/write helpers that make imports idempotent. An external identity is the
//! `(source, kind, external_id)` triple an upstream system assigns a record; it
//! is unique per source, so re-importing the same upstream row resolves to the
//! same Local Brain record instead of forking a duplicate.

use rusqlite::{params, Connection, OptionalExtension};

use super::text::{normalize_optional, normalize_source_slug};
use crate::commands::record_ref::{record_table, RecordTable};
use crate::error::CliError;
use crate::id::new_id;

/// Resolve a source slug to its `sources.id`, or `None` when no slug is given.
/// Errors when a non-empty slug names no registered source.
pub(super) fn source_id(conn: &Connection, slug: Option<&str>) -> Result<Option<String>, CliError> {
    let Some(slug) = slug.map(normalize_source_slug).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let id = conn
        .query_row(
            "SELECT id FROM sources WHERE slug = ?1",
            params![slug],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .ok_or_else(|| {
            CliError::Runtime(format!(
                "unknown source '{slug}' (run `brain source ensure ...`)"
            ))
        })?;
    Ok(Some(id))
}

/// Normalize an external-identity `kind`, defaulting blank to `record`.
pub(super) fn external_kind(raw: &str) -> String {
    normalize_optional(Some(raw)).unwrap_or_else(|| "record".to_string())
}

/// Whether an import names an upstream row: a source plus a non-blank external id.
pub(super) fn has_external_key(source_id: Option<&str>, external_id: Option<&str>) -> bool {
    source_id.is_some() && normalize_optional(external_id).is_some()
}

/// Find a non-archived record in `table` with this content hash (dedupe).
pub(super) fn find_duplicate(
    conn: &Connection,
    table: &str,
    hash: &str,
) -> Result<Option<String>, CliError> {
    let sql =
        format!("SELECT id FROM {table} WHERE content_hash = ?1 AND archived_at IS NULL LIMIT 1");
    let id = conn
        .query_row(&sql, params![hash], |row| row.get::<_, String>(0))
        .optional()?;
    Ok(id)
}

/// Like [`find_duplicate`], but only matches a record that no upstream row
/// claims. Identical text under two external ids is two upstream records.
pub(super) fn find_unclaimed_duplicate(
    conn: &Connection,
    entity_type: &str,
    hash: &str,
) -> Result<Option<String>, CliError> {
    let table = entity_table(entity_type)?.table;
    let sql = format!(
        "SELECT t.id FROM {table} t
         WHERE t.content_hash = ?1
           AND t.archived_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM external_identities ei
             WHERE ei.entity_type = ?2 AND ei.entity_id = t.id
           )
         LIMIT 1"
    );
    let id = conn
        .query_row(&sql, params![hash, entity_type], |row| {
            row.get::<_, String>(0)
        })
        .optional()?;
    Ok(id)
}

fn entity_table(entity_type: &str) -> Result<RecordTable, CliError> {
    record_table(entity_type).ok_or_else(|| {
        CliError::Runtime(format!(
            "unknown external identity entity type '{entity_type}'"
        ))
    })
}

/// SQL condition (over table alias `t`) for a record that can still own an
/// external identity. A transcript has no archived state of its own; it follows
/// its interaction, so a re-imported meeting can take its transcript identity.
fn live_condition(entity_type: &str, entity: &RecordTable) -> &'static str {
    if entity.has_archived_at {
        "t.archived_at IS NULL"
    } else if entity_type == "interaction_transcript" {
        "EXISTS (SELECT 1 FROM interactions i
                 WHERE i.id = t.interaction_id AND i.archived_at IS NULL)"
    } else {
        "1"
    }
}

fn is_live(conn: &Connection, entity_type: &str, entity_id: &str) -> Result<bool, CliError> {
    let entity = entity_table(entity_type)?;
    let sql = format!(
        "SELECT EXISTS(SELECT 1 FROM {table} t WHERE t.id = ?1 AND {live})",
        table = entity.table,
        live = live_condition(entity_type, &entity),
    );
    Ok(conn.query_row(&sql, params![entity_id], |row| row.get(0))?)
}

/// Resolve a record by its external identity, scoped to *active* records.
pub(super) fn find_external_identity(
    conn: &Connection,
    entity_type: &str,
    source_id: Option<&str>,
    kind: &str,
    external_id: Option<&str>,
) -> Result<Option<String>, CliError> {
    let (Some(source_id), Some(external_id)) = (
        source_id,
        normalize_optional(external_id).filter(|value| !value.is_empty()),
    ) else {
        return Ok(None);
    };
    // Only treat the external identity as an active duplicate when the linked
    // record still exists and is not archived. Other dedupe paths filter
    // `archived_at IS NULL`; without the join here a re-import with the same
    // --source/--external-id would enrich an archived record and report a
    // duplicate, leaving the data off normal active lists.
    let entity = entity_table(entity_type)?;
    let sql = format!(
        "SELECT ei.entity_id
         FROM external_identities ei
         JOIN {table} t ON t.id = ei.entity_id
         WHERE ei.entity_type = ?1
           AND ei.source_id = ?2
           AND ei.kind = ?3
           AND ei.external_id = ?4
           AND {live}
         LIMIT 1",
        table = entity.table,
        live = live_condition(entity_type, &entity),
    );
    let id = conn
        .query_row(
            &sql,
            params![entity_type, source_id, kind, external_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    Ok(id)
}

/// The inputs for one external-identity upsert.
pub(super) struct ExternalIdentityWrite<'a> {
    pub entity_type: &'a str,
    pub entity_id: &'a str,
    pub source_id: Option<&'a str>,
    pub kind: &'a str,
    pub external_id: Option<&'a str>,
    pub url: Option<&'a str>,
    /// The write enriches a record that was already stored, rather than a new one.
    pub matched_existing: bool,
    /// True for `--allow-duplicate` forks: never claim or re-point an existing
    /// identity, only insert when the (source, kind, external_id) row is free.
    pub force_duplicate: bool,
}

/// One durable provenance event for a typed record.
///
/// Importers use this for source imports, AI-generated/enriched artifacts, fact
/// extraction, memory promotion, and finalization. It is intentionally separate
/// from `external_identities`: an identity says "what upstream row is this?",
/// while provenance says "how did this Local Brain record get here?".
pub(super) struct RecordProvenanceWrite<'a> {
    pub record_type: &'a str,
    pub record_id: &'a str,
    pub provenance_kind: &'a str,
    pub source_id: Option<&'a str>,
    pub original_path: Option<&'a str>,
    pub original_url: Option<&'a str>,
    pub model: Option<&'a str>,
    pub prompt_fingerprint: Option<&'a str>,
    pub metadata_json: Option<&'a str>,
}

impl<'a> RecordProvenanceWrite<'a> {
    /// An event with only its required fields; set the rest with struct update.
    pub(super) fn new(record_type: &'a str, record_id: &'a str, provenance_kind: &'a str) -> Self {
        Self {
            record_type,
            record_id,
            provenance_kind,
            source_id: None,
            original_path: None,
            original_url: None,
            model: None,
            prompt_fingerprint: None,
            metadata_json: None,
        }
    }
}

/// Append one provenance event, stamped with the current time.
pub(super) fn insert_record_provenance(
    conn: &Connection,
    write: RecordProvenanceWrite,
) -> Result<(), CliError> {
    conn.execute(
        "INSERT INTO record_provenance
           (id, record_type, record_id, provenance_kind, source_id, original_path,
            original_url, imported_at, model, prompt_fingerprint, metadata_json)
         VALUES (?1,?2,?3,?4,?5,?6,?7,strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),?8,?9,?10)",
        params![
            new_id(),
            write.record_type,
            write.record_id,
            write.provenance_kind,
            write.source_id,
            normalize_optional(write.original_path),
            normalize_optional(write.original_url),
            normalize_optional(write.model),
            normalize_optional(write.prompt_fingerprint),
            normalize_optional(write.metadata_json),
        ],
    )?;
    Ok(())
}

/// Upsert the `(source, kind, external_id)` identity for `entity_id`, honoring
/// the active/archived and forced-duplicate rules described inline. Errors when an
/// active record of another type owns the key of a new record; call it inside the write's
/// transaction so nothing is left behind.
pub(super) fn insert_external_identity(
    conn: &Connection,
    write: ExternalIdentityWrite,
) -> Result<(), CliError> {
    let ExternalIdentityWrite {
        entity_type,
        entity_id,
        source_id,
        kind,
        external_id,
        url,
        matched_existing,
        force_duplicate,
    } = write;
    let (Some(source_id), Some(external_id)) = (
        source_id,
        normalize_optional(external_id).filter(|value| !value.is_empty()),
    ) else {
        return Ok(());
    };
    let owner = conn
        .query_row(
            "SELECT entity_type, entity_id FROM external_identities
             WHERE source_id = ?1 AND kind = ?2 AND external_id = ?3",
            params![source_id, kind, external_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?;
    // Liveness is judged in the owner's own table: an interaction id is never in
    // `documents`, so checking the incoming type would call every owner of
    // another type inactive and take its identity.
    let owner_is_live = match owner.as_ref() {
        Some((owner_type, owner_id)) => is_live(conn, owner_type, owner_id)?,
        None => false,
    };
    if let Some((owner_type, owner_id)) = owner.filter(|(owner_type, _)| owner_type != entity_type)
    {
        if owner_is_live && matched_existing {
            // Older versions let a second record type take over the key, so an
            // unchanged re-import can still arrive here. It found its record by
            // other means; failing it would stop every later sync.
            eprintln!(
                "warning: external id '{external_id}' (kind '{kind}') belongs to {owner_type} \
                 {owner_id}, not this {entity_type}; use a distinct --external-kind to track both"
            );
            return Ok(());
        }
        if owner_is_live {
            // One key maps to one record. Keeping the old owner silently would
            // leave this record without an identity, so its next re-import would
            // fork a duplicate.
            return Err(CliError::ExternalIdentityConflict {
                message: format!(
                    "external id '{external_id}' (kind '{kind}') already belongs to active \
                     {owner_type} {owner_id}; pass a distinct --external-kind for this {entity_type}"
                ),
                existing_record_id: owner_id,
                conflicting_fields: vec!["external_kind".to_string()],
            });
        }
    }
    // A `--allow-duplicate` import deliberately forks a *new* record even though a
    // match exists. The unique (source_id, kind, external_id) identity already
    // belongs to the matched record, so the new fork must never claim or re-point
    // it: `DO NOTHING` keeps the identity on its current owner and still inserts
    // cleanly when no row exists yet.
    let conflict_action = if force_duplicate {
        "DO NOTHING".to_string()
    } else {
        // `INSERT OR IGNORE` alone is wrong on a re-import of an archived record:
        // the unique (source_id, kind, external_id) row still points at the
        // archived entity, so the new active record would never get an identity
        // row and later imports would skip `find_external_identity` (which only
        // matches active rows). The `ON CONFLICT` update therefore handles two
        // cases:
        //   1. Re-point the conflicting identity at the new entity, but ONLY when
        //      the currently-referenced entity is no longer active. This mirrors
        //      `find_external_identity`'s active-only scope and never clobbers an
        //      identity that still maps to a live record.
        //   2. Refresh the stored `url` when the re-import dedupes onto the SAME
        //      active entity and carries a new/changed `--original-url`. Without
        //      this, a duplicate import that resolves to the existing active
        //      record would skip the update entirely and a fresh URL (including
        //      filling a previously null one) would never land. `COALESCE` keeps a
        //      real URL from being clobbered with NULL on a URL-less re-import.
        let repoint = i64::from(!owner_is_live);
        format!(
            "DO UPDATE SET
               entity_type = excluded.entity_type,
               entity_id = excluded.entity_id,
               url = COALESCE(excluded.url, external_identities.url),
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             WHERE (
                 external_identities.entity_id <> excluded.entity_id
                 AND {repoint}
               )
               OR (
                 external_identities.entity_id = excluded.entity_id
                 AND excluded.url IS NOT NULL
                 AND (
                   external_identities.url IS NULL
                   OR external_identities.url <> excluded.url
                 )
               )"
        )
    };
    let sql = format!(
        "INSERT INTO external_identities
           (id, entity_type, entity_id, source_id, kind, external_id, url)
         VALUES (?1,?2,?3,?4,?5,?6,?7)
         ON CONFLICT (source_id, kind, external_id) {conflict_action}",
    );
    conn.execute(
        &sql,
        params![
            new_id(),
            entity_type,
            entity_id,
            source_id,
            kind,
            external_id,
            normalize_optional(url),
        ],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn duplicate_lookups_distinguish_missing_records_from_database_errors() {
        let conn = brain_schema::open_in_memory().unwrap();
        assert_eq!(find_duplicate(&conn, "documents", "unknown").unwrap(), None);
        assert_eq!(
            find_external_identity(&conn, "document", Some("source"), "record", Some("unknown"))
                .unwrap(),
            None
        );

        // An unusable database must abort the import rather than authorize a
        // duplicate insert by pretending no record matched.
        let conn = Connection::open_in_memory().unwrap();
        assert!(find_duplicate(&conn, "documents", "unknown").is_err());
        assert!(find_external_identity(
            &conn,
            "document",
            Some("source"),
            "record",
            Some("unknown")
        )
        .is_err());
    }
}
