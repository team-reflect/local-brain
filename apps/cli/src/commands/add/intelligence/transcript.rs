use rusqlite::{params, Connection, OptionalExtension};

use super::report_written;
use crate::commands::add::identity::{
    external_kind, find_external_identity, insert_external_identity, insert_record_provenance,
    source_id, ExternalIdentityWrite, RecordProvenanceWrite,
};
use crate::commands::add::links::replace_chunks;
use crate::commands::add::normalize_json;
use crate::commands::add::text::normalize_optional;
use crate::commands::record_ref::require_record;
use crate::error::CliError;
use crate::id::new_id;
use crate::text::{content_hash, normalize_text};

/// Inputs for `brain import transcript`.
///
/// A transcript is raw evidence attached to an interaction. It is chunked for
/// retrieval separately from the interaction shell so citations can point at
/// the exact transcript text rather than a lossy meeting summary.
pub struct AddTranscriptArgs<'a> {
    pub interaction_id: &'a str,
    pub body: String,
    pub format: &'a str,
    pub language: Option<&'a str>,
    pub segments_json: Option<&'a str>,
    pub recording_url: Option<&'a str>,
    pub storage_path: Option<&'a str>,
    pub source_slug: Option<&'a str>,
    pub external_kind: &'a str,
    pub external_id: Option<&'a str>,
    pub transcribed_by: Option<&'a str>,
    pub transcribed_at: Option<&'a str>,
    pub metadata_json: Option<&'a str>,
}

pub fn add_transcript(
    conn: &mut Connection,
    json_output: bool,
    args: AddTranscriptArgs,
) -> Result<(), CliError> {
    let body = normalize_text(&args.body);
    if body.is_empty() {
        return Err(CliError::Runtime("a transcript needs body text".into()));
    }
    let segments_json = normalize_json(args.segments_json, "--segments-json")?;
    let metadata_json = normalize_json(args.metadata_json, "--metadata-json")?;
    let tx = conn.transaction()?;
    require_record(&tx, "interaction", args.interaction_id)?;
    let source_id = source_id(&tx, args.source_slug)?;
    let identity_kind = external_kind(args.external_kind);
    let hash = content_hash(&body);

    let existing_by_identity = find_external_identity(
        &tx,
        "interaction_transcript",
        source_id.as_deref(),
        &identity_kind,
        args.external_id,
    )?;
    if let Some(existing_id) = existing_by_identity.as_deref() {
        let linked_interaction_id = tx.query_row(
            "SELECT interaction_id FROM interaction_transcripts WHERE id = ?1",
            params![existing_id],
            |row| row.get::<_, String>(0),
        )?;
        if linked_interaction_id != args.interaction_id {
            return Err(CliError::Runtime(format!(
                "transcript external identity belongs to interaction {linked_interaction_id}, not {}",
                args.interaction_id
            )));
        }
    }
    let existing_by_interaction = tx
        .query_row(
            "SELECT id FROM interaction_transcripts WHERE interaction_id = ?1 LIMIT 1",
            params![args.interaction_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let existing = existing_by_identity.or(existing_by_interaction);

    // (source_id, source_external_id) is unique, so a transcript left on an
    // archived interaction must give up the key. Its text stays where it was.
    tx.execute(
        "UPDATE interaction_transcripts
         SET source_external_id = NULL,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE source_id = ?1
           AND source_external_id = ?2
           AND interaction_id IN (SELECT id FROM interactions WHERE archived_at IS NOT NULL)",
        params![source_id.as_deref(), normalize_optional(args.external_id)],
    )?;

    let id = match existing {
        Some(id) => {
            tx.execute(
                "UPDATE interaction_transcripts
                 SET raw_text = ?2,
                     format = ?3,
                     language = COALESCE(?4, language),
                     segments_json = COALESCE(?5, segments_json),
                     recording_url = COALESCE(?6, recording_url),
                     storage_path = COALESCE(?7, storage_path),
                     source_id = COALESCE(?8, source_id),
                     source_external_id = COALESCE(?9, source_external_id),
                     transcribed_by = COALESCE(?10, transcribed_by),
                     transcribed_at = COALESCE(?11, transcribed_at),
                     content_hash = ?12,
                     metadata_json = COALESCE(?13, metadata_json),
                     updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                 WHERE id = ?1",
                params![
                    id,
                    body,
                    normalize_optional(Some(args.format)).unwrap_or_else(|| "plain_text".into()),
                    normalize_optional(args.language),
                    segments_json,
                    normalize_optional(args.recording_url),
                    normalize_optional(args.storage_path),
                    source_id.as_deref(),
                    normalize_optional(args.external_id),
                    normalize_optional(args.transcribed_by),
                    normalize_optional(args.transcribed_at),
                    hash,
                    metadata_json,
                ],
            )?;
            id
        }
        None => {
            let id = new_id();
            tx.execute(
                "INSERT INTO interaction_transcripts
                   (id, interaction_id, raw_text, format, language, segments_json,
                    recording_url, storage_path, source_id, source_external_id,
                    transcribed_by, transcribed_at, content_hash, metadata_json)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
                params![
                    id,
                    args.interaction_id,
                    body,
                    normalize_optional(Some(args.format)).unwrap_or_else(|| "plain_text".into()),
                    normalize_optional(args.language),
                    segments_json,
                    normalize_optional(args.recording_url),
                    normalize_optional(args.storage_path),
                    source_id.as_deref(),
                    normalize_optional(args.external_id),
                    normalize_optional(args.transcribed_by),
                    normalize_optional(args.transcribed_at),
                    hash,
                    metadata_json,
                ],
            )?;
            id
        }
    };
    insert_external_identity(
        &tx,
        ExternalIdentityWrite {
            entity_type: "interaction_transcript",
            entity_id: &id,
            source_id: source_id.as_deref(),
            kind: &identity_kind,
            external_id: args.external_id,
            url: args.recording_url,
            matched_existing: false,
            force_duplicate: false,
        },
    )?;
    insert_record_provenance(
        &tx,
        RecordProvenanceWrite {
            record_type: "interaction_transcript",
            record_id: &id,
            provenance_kind: "imported",
            source_id: source_id.as_deref(),
            original_path: args.storage_path,
            original_url: args.recording_url,
            model: args.transcribed_by,
            prompt_fingerprint: None,
            metadata_json: metadata_json.as_deref(),
        },
    )?;
    let count = replace_chunks(&tx, "interaction_transcript", &id, &body)?;
    tx.commit()?;
    report_written(json_output, "interaction_transcript", &id, count)
}
