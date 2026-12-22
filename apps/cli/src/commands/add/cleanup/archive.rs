use rusqlite::{params, Connection};
use serde_json::json;

use super::super::identity::{insert_record_provenance, RecordProvenanceWrite};
use super::super::links::delete_record_chunks_and_vectors;
use super::super::participants::recompute_relationship_intelligence;
use super::super::text::normalize_optional;
use super::{ArchiveArgs, ArchiveKind};
use crate::commands::now_iso;
use crate::commands::record_ref::require_record;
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
            let (mut embeddings_removed, mut chunks_removed) =
                delete_record_chunks_and_vectors(conn, "interaction", record_id, true)?;
            let transcript_ids: Vec<String> = {
                let mut stmt = conn
                    .prepare("SELECT id FROM interaction_transcripts WHERE interaction_id = ?1")?;
                let rows = stmt.query_map(params![record_id], |row| row.get::<_, String>(0))?;
                rows.collect::<rusqlite::Result<Vec<_>>>()?
            };
            for transcript_id in transcript_ids {
                let (emb, chk) = delete_record_chunks_and_vectors(
                    conn,
                    "interaction_transcript",
                    &transcript_id,
                    true,
                )?;
                embeddings_removed += emb;
                chunks_removed += chk;
            }
            Ok((embeddings_removed, chunks_removed))
        }
        ArchiveKind::Document => {
            delete_record_chunks_and_vectors(conn, "document", record_id, true)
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
    require_record(conn, args.kind.record_type(), args.id)?;
    match args.kind {
        ArchiveKind::Person => {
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
        ArchiveKind::Interaction | ArchiveKind::Document => {}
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
    if matches!(args.kind, ArchiveKind::Interaction) {
        // Recency only counts non-archived interactions, so it can move back.
        let participants: Vec<String> = {
            let mut stmt = tx.prepare(
                "SELECT DISTINCT person_id FROM interaction_participants
                 WHERE interaction_id = ?1 AND person_id IS NOT NULL",
            )?;
            let rows = stmt.query_map(params![args.id], |row| row.get(0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        for person_id in &participants {
            recompute_relationship_intelligence(&tx, person_id)?;
        }
    }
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
