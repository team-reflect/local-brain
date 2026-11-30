use rusqlite::{params, Connection};
use serde_json::json;

use super::super::identity::{insert_record_provenance, RecordProvenanceWrite};
use super::super::text::normalize_optional;
use super::{
    require_active_document, require_active_interaction, require_active_organization,
    require_active_person, ArchiveArgs, ArchiveKind,
};
use crate::commands::now_iso;
use crate::error::CliError;
use crate::output::print_json;

/// Clean up `chunk_vectors`, `chunk_embeddings`, and uncited `content_chunks`
/// belonging to an archived interaction (including its transcripts) or document
/// so `brain embed --status` and FTS5 counts stay accurate while preserving any
/// chunks still referenced by `evidence_refs`.
fn cleanup_archived_record_chunks(
    conn: &Connection,
    kind: ArchiveKind,
    record_id: &str,
) -> Result<(usize, usize), CliError> {
    match kind {
        ArchiveKind::Interaction => {
            conn.execute(
                "DELETE FROM chunk_vectors
                 WHERE rowid IN (
                   SELECT ce.id
                   FROM chunk_embeddings ce
                   JOIN content_chunks cc ON cc.id = ce.chunk_id
                   WHERE (cc.record_type = 'interaction' AND cc.record_id = ?1)
                      OR (
                        cc.record_type = 'interaction_transcript'
                        AND cc.record_id IN (
                          SELECT id FROM interaction_transcripts WHERE interaction_id = ?1
                        )
                      )
                 )",
                params![record_id],
            )?;
            let embeddings_removed = conn.execute(
                "DELETE FROM chunk_embeddings
                 WHERE chunk_id IN (
                   SELECT id FROM content_chunks
                   WHERE (record_type = 'interaction' AND record_id = ?1)
                      OR (
                        record_type = 'interaction_transcript'
                        AND record_id IN (
                          SELECT id FROM interaction_transcripts WHERE interaction_id = ?1
                        )
                      )
                 )",
                params![record_id],
            )?;
            let chunks_removed = conn.execute(
                "DELETE FROM content_chunks
                 WHERE (
                   (record_type = 'interaction' AND record_id = ?1)
                   OR (
                     record_type = 'interaction_transcript'
                     AND record_id IN (
                       SELECT id FROM interaction_transcripts WHERE interaction_id = ?1
                     )
                   )
                 )
                   AND NOT EXISTS (
                     SELECT 1 FROM evidence_refs er WHERE er.chunk_id = content_chunks.id
                   )",
                params![record_id],
            )?;
            Ok((embeddings_removed, chunks_removed))
        }
        ArchiveKind::Document => {
            conn.execute(
                "DELETE FROM chunk_vectors
                 WHERE rowid IN (
                   SELECT ce.id
                   FROM chunk_embeddings ce
                   JOIN content_chunks cc ON cc.id = ce.chunk_id
                   WHERE cc.record_type = 'document' AND cc.record_id = ?1
                 )",
                params![record_id],
            )?;
            let embeddings_removed = conn.execute(
                "DELETE FROM chunk_embeddings
                 WHERE chunk_id IN (
                   SELECT id FROM content_chunks
                   WHERE record_type = 'document' AND record_id = ?1
                 )",
                params![record_id],
            )?;
            let chunks_removed = conn.execute(
                "DELETE FROM content_chunks
                 WHERE record_type = 'document'
                   AND record_id = ?1
                   AND NOT EXISTS (
                     SELECT 1 FROM evidence_refs er WHERE er.chunk_id = content_chunks.id
                   )",
                params![record_id],
            )?;
            Ok((embeddings_removed, chunks_removed))
        }
        ArchiveKind::Person | ArchiveKind::Organization => Ok((0, 0)),
    }
}

/// Soft-archive a person, organization, interaction, or document (set
/// `archived_at`) and record archive provenance. Refuses to archive the self
/// person, and blocks organization archival while any active person still holds
/// a current affiliation, so callers unlink first. For interactions and
/// documents, also cleans up associated chunk embeddings/vectors and uncited
/// chunks so embedding status stays accurate.
pub fn archive_record(
    conn: &mut Connection,
    json_output: bool,
    args: ArchiveArgs,
) -> Result<(), CliError> {
    let reason = match args.reason {
        Some(raw) => match normalize_optional(Some(raw)) {
            Some(clean) => Some(clean),
            None => return Err(CliError::Runtime("--reason cannot be blank".into())),
        },
        None => {
            if matches!(args.kind, ArchiveKind::Person | ArchiveKind::Organization) {
                return Err(CliError::Runtime("--reason cannot be blank".into()));
            }
            None
        }
    };
    match args.kind {
        ArchiveKind::Person => {
            require_active_person(conn, args.id)?;
            let is_self: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM people WHERE id = ?1 AND is_self = 1)",
                params![args.id],
                |row| row.get(0),
            )?;
            if is_self {
                return Err(CliError::Runtime("cannot archive the self person".into()));
            }
        }
        ArchiveKind::Organization => {
            require_active_organization(conn, args.id)?;
            let current_affiliations: i64 = conn.query_row(
                "SELECT COUNT(*)
                 FROM affiliations a
                 JOIN people p ON p.id = a.person_id AND p.archived_at IS NULL
                 WHERE a.organization_id = ?1 AND a.is_current = 1",
                params![args.id],
                |row| row.get(0),
            )?;
            if current_affiliations > 0 {
                return Err(CliError::Runtime(format!(
                    "organization {} still has {current_affiliations} current active affiliation(s); unlink first",
                    args.id
                )));
            }
        }
        ArchiveKind::Interaction => {
            require_active_interaction(conn, args.id)?;
        }
        ArchiveKind::Document => {
            require_active_document(conn, args.id)?;
        }
    }
    let tx = conn.transaction()?;
    let now = now_iso(&tx)?;
    let sql = format!(
        "UPDATE {}
         SET archived_at = COALESCE(archived_at, ?2),
             updated_at = ?2
         WHERE id = ?1 AND archived_at IS NULL",
        args.kind.table()
    );
    let changed = tx.execute(&sql, params![args.id, now])?;
    let (embeddings_removed, chunks_removed) =
        cleanup_archived_record_chunks(&tx, args.kind, args.id)?;
    let metadata = match reason.as_deref() {
        Some(r) => json!({ "action": "archive", "reason": r }).to_string(),
        None => json!({ "action": "archive" }).to_string(),
    };
    insert_record_provenance(
        &tx,
        RecordProvenanceWrite {
            record_type: args.kind.record_type(),
            record_id: args.id,
            provenance_kind: "archived",
            source_id: None,
            original_path: None,
            original_url: None,
            model: None,
            prompt_fingerprint: None,
            metadata_json: Some(&metadata),
        },
    )?;
    tx.commit()?;
    if json_output {
        print_json(&json!({
            "kind": "archive",
            "recordType": args.kind.record_type(),
            "id": args.id,
            "archived": changed > 0,
            "embeddingsRemoved": embeddings_removed,
            "chunksRemoved": chunks_removed,
        }))
    } else {
        println!("archived {}:{}", args.kind.record_type(), args.id);
        Ok(())
    }
}
