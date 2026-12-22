use rusqlite::{params, Connection};
use serde_json::json;

use super::report_written;
use crate::commands::add::identity::{insert_record_provenance, source_id, RecordProvenanceWrite};
use crate::commands::add::links::{insert_chunks, insert_evidence_refs, replace_chunks};
use crate::commands::add::normalize_json;
use crate::commands::add::text::normalize_optional;
use crate::commands::record_ref::{parse_record_ref, require_record};
use crate::commands::{now_iso, EvidenceRef};
use crate::error::CliError;
use crate::id::new_id;
use crate::output::print_json;
use crate::text::normalize_text;

/// Inputs for `brain add ai-note`.
///
/// AI notes are narrative model artifacts such as summaries, decisions, risks,
/// or coaching notes. They are visible records with citations; they are not
/// hidden memories.
pub struct AddAiNoteArgs<'a> {
    pub kind: &'a str,
    pub interaction_id: Option<&'a str>,
    pub document_id: Option<&'a str>,
    pub subject: Option<&'a str>,
    pub title: Option<&'a str>,
    pub content: String,
    pub content_format: &'a str,
    pub model: Option<&'a str>,
    pub prompt_fingerprint: Option<&'a str>,
    pub source_slug: Option<&'a str>,
    pub metadata_json: Option<&'a str>,
    pub evidence: Vec<EvidenceRef>,
    pub upsert: bool,
}

pub fn add_ai_note(
    conn: &mut Connection,
    json_output: bool,
    args: AddAiNoteArgs,
) -> Result<(), CliError> {
    let content = normalize_text(&args.content);
    if content.is_empty() {
        return Err(CliError::Runtime("an AI note needs content".into()));
    }
    // The duplicate lookup shares the write transaction, so a parallel write of the
    // same note waits and then finds this one.
    let tx = conn.transaction()?;
    let (subject_type, subject_id) = match args.subject {
        Some(subject) => {
            let (kind, id) = parse_record_ref(subject, "--subject")?;
            require_record(&tx, &kind, &id)?;
            (Some(kind), Some(id))
        }
        None => (None, None),
    };
    let anchor_count = usize::from(args.interaction_id.is_some())
        + usize::from(args.document_id.is_some())
        + usize::from(subject_type.is_some());
    if anchor_count != 1 {
        return Err(CliError::Runtime(
            "provide exactly one of --interaction, --document, or --subject".into(),
        ));
    }
    if let Some(id) = args.interaction_id {
        require_record(&tx, "interaction", id)?;
    }
    if let Some(id) = args.document_id {
        require_record(&tx, "document", id)?;
    }
    let metadata_json = normalize_json(args.metadata_json, "--metadata-json")?;
    let source_id = source_id(&tx, args.source_slug)?;
    let kind = normalize_optional(Some(args.kind)).unwrap_or_else(|| "summary".into());
    let title = normalize_optional(args.title);
    let content_format =
        normalize_optional(Some(args.content_format)).unwrap_or_else(|| "markdown".into());
    let model = normalize_optional(args.model);
    let prompt_fingerprint = normalize_optional(args.prompt_fingerprint);

    let existing_matches: Vec<(String, String)> = {
        let mut stmt = tx.prepare(
            "SELECT id, content
             FROM ai_notes
             WHERE COALESCE(interaction_id, '') = ?1
               AND COALESCE(document_id, '') = ?2
               AND COALESCE(subject_type, '') = ?3
               AND COALESCE(subject_id, '') = ?4
               AND kind = ?5
               AND COALESCE(trim(title), '') = ?6
             ORDER BY updated_at DESC, created_at DESC, id DESC",
        )?;
        let rows = stmt.query_map(
            params![
                args.interaction_id.unwrap_or(""),
                args.document_id.unwrap_or(""),
                subject_type.as_deref().unwrap_or(""),
                subject_id.as_deref().unwrap_or(""),
                &kind,
                title.as_deref().unwrap_or(""),
            ],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };

    if args.upsert {
        if let Some((existing_id, _)) = existing_matches.first() {
            let now = now_iso(&tx)?;
            tx.execute(
                "UPDATE ai_notes
                 SET title = ?2,
                     content = ?3,
                     content_format = ?4,
                     model = COALESCE(?5, model),
                     prompt_fingerprint = COALESCE(?6, prompt_fingerprint),
                     source_id = COALESCE(?7, source_id),
                     metadata_json = COALESCE(?8, metadata_json),
                     generated_at = ?9,
                     updated_at = ?9
                 WHERE id = ?1",
                params![
                    existing_id,
                    title.as_deref(),
                    &content,
                    &content_format,
                    model.as_deref(),
                    prompt_fingerprint.as_deref(),
                    source_id.as_deref(),
                    metadata_json.as_deref(),
                    &now,
                ],
            )?;
            let count = replace_chunks(&tx, "ai_note", existing_id, &content)?;
            if !args.evidence.is_empty() {
                insert_evidence_refs(&tx, "ai_note", existing_id, &args.evidence)?;
            }
            insert_record_provenance(
                &tx,
                RecordProvenanceWrite {
                    record_type: "ai_note",
                    record_id: existing_id,
                    provenance_kind: "refreshed",
                    source_id: source_id.as_deref(),
                    original_path: None,
                    original_url: None,
                    model: args.model,
                    prompt_fingerprint: args.prompt_fingerprint,
                    metadata_json: metadata_json.as_deref(),
                },
            )?;
            tx.commit()?;
            if json_output {
                return print_json(&json!({
                    "kind": "ai_note",
                    "id": existing_id,
                    "updated": true,
                    "chunkCount": count,
                }));
            }
            println!("ai_note {existing_id} (updated, {count} chunks)");
            return Ok(());
        }
    } else if let Some((existing_id, _)) = existing_matches
        .iter()
        .find(|(_, existing_content)| normalize_text(existing_content) == content)
    {
        let chunk_count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM content_chunks
             WHERE record_type = 'ai_note' AND record_id = ?1",
            params![existing_id],
            |row| row.get(0),
        )?;
        // Preserve `"duplicate": true` JSON key for backward compatibility.
        if json_output {
            return print_json(&json!({
                "kind": "ai_note",
                "id": existing_id,
                "duplicate": true,
                "chunkCount": chunk_count,
            }));
        }
        println!("ai_note {existing_id} (duplicate, skipped)");
        return Ok(());
    }

    let id = new_id();
    tx.execute(
        "INSERT INTO ai_notes
           (id, kind, interaction_id, document_id, subject_type, subject_id, title,
            content, content_format, model, prompt_fingerprint, source_id,
            metadata_json, generated_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
        params![
            id,
            kind,
            args.interaction_id,
            args.document_id,
            subject_type.as_deref(),
            subject_id.as_deref(),
            title,
            content,
            content_format,
            model,
            prompt_fingerprint,
            source_id.as_deref(),
            metadata_json,
            now_iso(&tx)?,
        ],
    )?;
    let count = insert_chunks(&tx, "ai_note", &id, &content)?;
    insert_evidence_refs(&tx, "ai_note", &id, &args.evidence)?;
    insert_record_provenance(
        &tx,
        RecordProvenanceWrite {
            record_type: "ai_note",
            record_id: &id,
            provenance_kind: "generated",
            source_id: source_id.as_deref(),
            original_path: None,
            original_url: None,
            model: args.model,
            prompt_fingerprint: args.prompt_fingerprint,
            metadata_json: metadata_json.as_deref(),
        },
    )?;
    tx.commit()?;
    report_written(json_output, "ai_note", &id, count)
}
