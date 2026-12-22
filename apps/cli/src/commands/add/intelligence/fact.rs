use rusqlite::{params, Connection, OptionalExtension};
use serde_json::json;

use crate::commands::add::identity::{
    external_kind, find_external_identity, insert_external_identity, insert_record_provenance,
    source_id, ExternalIdentityWrite, RecordProvenanceWrite,
};
use crate::commands::add::links::{insert_chunks, insert_evidence_refs, replace_chunks};
use crate::commands::add::normalize_json;
use crate::commands::add::text::normalize_optional;
use crate::commands::record_ref::{parse_record_ref, record_table, require_record};
use crate::commands::{now_iso, EvidenceRef};
use crate::error::CliError;
use crate::id::new_id;
use crate::output::print_json;

/// Inputs for `brain add fact`.
///
/// Facts are append-only structured claims. They can cite exact chunks and can
/// later be promoted into curated memories when the claim is worth preserving.
pub struct AddFactArgs<'a> {
    pub subject: &'a str,
    pub key: &'a str,
    pub value_text: Option<&'a str>,
    pub value_json: Option<&'a str>,
    pub confidence: Option<f64>,
    pub source_record: Option<&'a str>,
    pub source_excerpt: Option<&'a str>,
    pub observed_at: Option<&'a str>,
    pub model: Option<&'a str>,
    pub prompt_fingerprint: Option<&'a str>,
    pub metadata_json: Option<&'a str>,
    pub source_slug: Option<&'a str>,
    pub external_kind: &'a str,
    pub external_id: Option<&'a str>,
    pub refresh: bool,
    pub evidence: Vec<EvidenceRef>,
}

/// Inputs for `brain promote fact`.
///
/// Promotion turns one reviewed extracted fact into a hidden curated memory and
/// copies the fact's evidence refs onto the memory.
pub struct PromoteFactArgs<'a> {
    pub fact_id: &'a str,
    pub memory_kind: &'a str,
}

fn promoted_memory_claim(value_text: Option<String>, value_json: Option<String>) -> String {
    value_text
        .and_then(|value| normalize_optional(Some(&value)))
        .or_else(|| value_json.and_then(|value| normalize_optional(Some(&value))))
        .unwrap_or_default()
}

pub fn add_fact(
    conn: &mut Connection,
    json_output: bool,
    args: AddFactArgs,
) -> Result<(), CliError> {
    let (subject_type, subject_id) = parse_record_ref(args.subject, "--subject")?;
    // The duplicate lookup shares the write transaction, so a parallel import of
    // the same fact waits and then finds this one.
    let tx = conn.transaction()?;
    require_record(&tx, &subject_type, &subject_id)?;
    let key = normalize_optional(Some(args.key))
        .ok_or_else(|| CliError::Runtime("--key cannot be blank".into()))?;
    let value_text = normalize_optional(args.value_text);
    let value_json = normalize_json(args.value_json, "--value-json")?;
    if value_text.is_none() && value_json.is_none() {
        return Err(CliError::Runtime(
            "provide --value-text or --value-json".into(),
        ));
    }
    let (source_record_type, source_record_id) = match args.source_record {
        Some(record) => {
            let (kind, id) = parse_record_ref(record, "--source-record")?;
            require_record(&tx, &kind, &id)?;
            (Some(kind), Some(id))
        }
        None => (None, None),
    };
    let metadata_json = normalize_json(args.metadata_json, "--metadata-json")?;
    let source_id = source_id(&tx, args.source_slug)?;
    let identity_kind = external_kind(args.external_kind);
    let existing_by_identity = find_external_identity(
        &tx,
        "extracted_fact",
        source_id.as_deref(),
        &identity_kind,
        args.external_id,
    )?;
    if let Some(existing_id) = existing_by_identity.as_deref() {
        if !args.refresh {
            let chunk_count: i64 = tx.query_row(
                "SELECT COUNT(*) FROM content_chunks
                 WHERE record_type = 'extracted_fact' AND record_id = ?1",
                params![existing_id],
                |row| row.get(0),
            )?;
            if json_output {
                return print_json(&json!({
                    "kind": "extracted_fact",
                    "id": existing_id,
                    "isDuplicate": true,
                    "refreshed": false,
                    "chunkCount": chunk_count,
                }));
            }
            println!("extracted_fact {existing_id} (duplicate)");
            return Ok(());
        }
        tx.execute(
            "UPDATE extracted_facts
             SET subject_type = ?2,
                 subject_id = ?3,
                 key = ?4,
                 value_text = ?5,
                 value_json = ?6,
                 confidence = ?7,
                 source_record_type = ?8,
                 source_record_id = ?9,
                 source_excerpt = ?10,
                 observed_at = ?11,
                 model = ?12,
                 prompt_fingerprint = ?13,
                 metadata_json = ?14,
                 updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             WHERE id = ?1",
            params![
                existing_id,
                subject_type,
                subject_id,
                key,
                value_text,
                value_json,
                args.confidence,
                source_record_type.as_deref(),
                source_record_id.as_deref(),
                normalize_optional(args.source_excerpt),
                normalize_optional(args.observed_at),
                normalize_optional(args.model),
                normalize_optional(args.prompt_fingerprint),
                metadata_json,
            ],
        )?;
        tx.execute(
            "DELETE FROM evidence_refs
             WHERE subject_type = 'extracted_fact' AND subject_id = ?1",
            params![existing_id],
        )?;
        let chunk_text = fact_chunk_text(&tx, existing_id)?;
        let count = replace_chunks(&tx, "extracted_fact", existing_id, &chunk_text)?;
        insert_evidence_refs(&tx, "extracted_fact", existing_id, &args.evidence)?;
        insert_record_provenance(
            &tx,
            RecordProvenanceWrite {
                record_type: "extracted_fact",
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
                "kind": "extracted_fact",
                "id": existing_id,
                "isDuplicate": true,
                "refreshed": true,
                "chunkCount": count,
            }));
        }
        println!("extracted_fact {existing_id} (refreshed)");
        return Ok(());
    }
    let id = new_id();
    tx.execute(
        "INSERT INTO extracted_facts
           (id, subject_type, subject_id, key, value_text, value_json, confidence,
            source_record_type, source_record_id, source_excerpt, observed_at,
            model, prompt_fingerprint, metadata_json)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
        params![
            id,
            subject_type,
            subject_id,
            key,
            value_text,
            value_json,
            args.confidence,
            source_record_type.as_deref(),
            source_record_id.as_deref(),
            normalize_optional(args.source_excerpt),
            normalize_optional(args.observed_at),
            normalize_optional(args.model),
            normalize_optional(args.prompt_fingerprint),
            metadata_json,
        ],
    )?;
    let chunk_text = fact_chunk_text(&tx, &id)?;
    let count = insert_chunks(&tx, "extracted_fact", &id, &chunk_text)?;
    insert_evidence_refs(&tx, "extracted_fact", &id, &args.evidence)?;
    insert_external_identity(
        &tx,
        ExternalIdentityWrite {
            entity_type: "extracted_fact",
            entity_id: &id,
            source_id: source_id.as_deref(),
            kind: &identity_kind,
            external_id: args.external_id,
            url: None,
            matched_existing: false,
            force_duplicate: false,
        },
    )?;
    insert_record_provenance(
        &tx,
        RecordProvenanceWrite {
            record_type: "extracted_fact",
            record_id: &id,
            provenance_kind: "extracted",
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
        print_json(&json!({
            "kind": "extracted_fact",
            "id": id,
            "isDuplicate": false,
            "refreshed": false,
            "chunkCount": count,
        }))
    } else {
        println!("extracted_fact {id} ({count} chunks)");
        Ok(())
    }
}

pub fn promote_fact(
    conn: &mut Connection,
    json_output: bool,
    args: PromoteFactArgs,
) -> Result<(), CliError> {
    let tx = conn.transaction()?;
    let fact = tx
        .query_row(
            "SELECT subject_type, subject_id, value_text, value_json, confidence, observed_at
             FROM extracted_facts
             WHERE id = ?1 AND archived_at IS NULL",
            params![args.fact_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<f64>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| CliError::NotFound(format!("fact {} not found", args.fact_id)))?;
    let (subject_type, subject_id, value_text, value_json, confidence, observed_at) = fact;
    let claim = promoted_memory_claim(value_text, value_json);
    if let Some(existing_id) = tx
        .query_row(
            "SELECT id FROM memories
             WHERE promoted_from_fact_id = ?1 AND archived_at IS NULL
             LIMIT 1",
            params![args.fact_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    {
        tx.execute(
            "UPDATE memories SET claim = ?1, updated_at = ?2 WHERE id = ?3",
            params![claim.as_str(), now_iso(&tx)?, existing_id],
        )?;
        let count = replace_chunks(&tx, "memory", &existing_id, &claim)?;
        tx.commit()?;
        if json_output {
            return print_json(&json!({
                "kind": "memory",
                "id": existing_id,
                "promotedFromFactId": args.fact_id,
                "isDuplicate": true,
                "chunkCount": count,
            }));
        }
        println!("memory {existing_id}");
        return Ok(());
    }
    let id = new_id();
    let memory_kind = normalize_optional(Some(args.memory_kind)).unwrap_or_else(|| "fact".into());
    tx.execute(
        "INSERT INTO memories
           (id, kind, claim, confidence, valid_from, promoted_from_fact_id)
         VALUES (?1,?2,?3,?4,?5,?6)",
        params![
            id,
            memory_kind,
            claim.as_str(),
            confidence,
            observed_at.or(Some(now_iso(&tx)?)),
            args.fact_id,
        ],
    )?;
    let count = insert_chunks(&tx, "memory", &id, &claim)?;
    if record_table(&subject_type).is_some() {
        tx.execute(
            "INSERT INTO memory_links (id, memory_id, record_type, record_id)
             VALUES (?1,?2,?3,?4)",
            params![new_id(), id, subject_type, subject_id],
        )?;
    }
    insert_record_provenance(
        &tx,
        RecordProvenanceWrite {
            record_type: "memory",
            record_id: &id,
            provenance_kind: "promoted",
            source_id: None,
            original_path: None,
            original_url: None,
            model: None,
            prompt_fingerprint: None,
            metadata_json: None,
        },
    )?;
    let mut stmt = tx.prepare(
        "SELECT chunk_id, quote_start, quote_end, note
         FROM evidence_refs
         WHERE subject_type = 'extracted_fact' AND subject_id = ?1",
    )?;
    let rows = stmt.query_map(params![args.fact_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<i64>>(1)?,
            row.get::<_, Option<i64>>(2)?,
            row.get::<_, Option<String>>(3)?,
        ))
    })?;
    for row in rows {
        let (chunk_id, quote_start, quote_end, note) = row?;
        tx.execute(
            "INSERT INTO evidence_refs
               (id, subject_type, subject_id, chunk_id, quote_start, quote_end, note)
             VALUES (?1,'memory',?2,?3,?4,?5,?6)",
            params![new_id(), id, chunk_id, quote_start, quote_end, note],
        )?;
    }
    drop(stmt);
    tx.commit()?;
    if json_output {
        print_json(&json!({
            "kind": "memory",
            "id": id,
            "promotedFromFactId": args.fact_id,
            "isDuplicate": false,
            "chunkCount": count,
        }))
    } else {
        println!("memory {id}");
        Ok(())
    }
}

fn fact_chunk_text(conn: &Connection, id: &str) -> Result<String, CliError> {
    let text = conn.query_row(
        "SELECT subject_type || ':' || subject_id || ' ' || key || ': ' ||
                COALESCE(value_text, value_json, '') ||
                CASE WHEN source_excerpt IS NOT NULL THEN '\nEvidence excerpt: ' || source_excerpt ELSE '' END
         FROM extracted_facts WHERE id = ?1",
        params![id],
        |row| row.get::<_, String>(0),
    )?;
    Ok(text)
}
