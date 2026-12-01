//! Import audit/finalize checks for the staged agent write contract.
//!
//! The CLI deliberately separates *writing* an imported record from declaring it
//! complete. Finalize is the gate that asks whether the raw source, derived AI
//! artifacts, extracted structure, evidence, links, tags, and chunks are all in
//! place. Narrow waivers keep source limitations explicit instead of silently
//! weakening the default audit.

use rusqlite::{params, Connection};
use serde_json::{json, Value};

use super::identity::{insert_record_provenance, RecordProvenanceWrite};
use crate::commands::record_ref::{parse_record_ref, require_record};
use crate::error::CliError;
use crate::output::print_json;

pub struct ImportAuditArgs {
    /// Number of recent records to inspect per importable kind.
    pub limit: usize,
}

/// Inputs for `brain import finalize`.
///
/// Waivers are intentionally narrow. They mark real source limitations or
/// reviewed non-applicability; they should not be used to paper over incomplete
/// extraction.
pub struct ImportFinalizeArgs<'a> {
    /// Typed record reference, currently usually `interaction:<id>` or
    /// `document:<id>`.
    pub record: &'a str,
    /// Raw source text/transcript is unavailable after a good-faith fetch.
    pub raw_text_unavailable: bool,
    /// The record has no meaningful participants or entities to attach.
    pub no_entities: bool,
    /// The record is not part of a known project or task.
    pub no_project_or_task_link: bool,
    /// The record produced no durable tasks or memories.
    pub no_derived_actions: bool,
    /// The record produced no structured facts worth preserving.
    pub no_extracted_facts: bool,
}

#[derive(Clone, Copy, Default)]
struct CompletionPolicy {
    raw_text_unavailable: bool,
    no_entities: bool,
    no_project_or_task_link: bool,
    no_derived_actions: bool,
    no_extracted_facts: bool,
}

impl CompletionPolicy {
    fn from_finalize(args: &ImportFinalizeArgs<'_>) -> Self {
        Self {
            raw_text_unavailable: args.raw_text_unavailable,
            no_entities: args.no_entities,
            no_project_or_task_link: args.no_project_or_task_link,
            no_derived_actions: args.no_derived_actions,
            no_extracted_facts: args.no_extracted_facts,
        }
    }

    fn has_waivers(self) -> bool {
        self.raw_text_unavailable
            || self.no_entities
            || self.no_project_or_task_link
            || self.no_derived_actions
            || self.no_extracted_facts
    }

    fn to_json(self) -> Option<String> {
        self.has_waivers().then(|| {
            json!({
                "waivers": {
                    "rawTextUnavailable": self.raw_text_unavailable,
                    "noEntities": self.no_entities,
                    "noProjectOrTaskLink": self.no_project_or_task_link,
                    "noDerivedActions": self.no_derived_actions,
                    "noExtractedFacts": self.no_extracted_facts,
                }
            })
            .to_string()
        })
    }
}

pub fn import_finalize(
    conn: &Connection,
    json_output: bool,
    args: ImportFinalizeArgs,
) -> Result<(), CliError> {
    let (kind, id) = parse_record_ref(args.record, "--record")?;
    require_record(conn, &kind, &id)?;
    let policy = CompletionPolicy::from_finalize(&args);
    let missing = completion_missing(conn, &kind, &id, policy)?;
    if missing.is_empty() && !is_finalized(conn, &kind, &id)? {
        let metadata_json = policy.to_json();
        insert_record_provenance(
            conn,
            RecordProvenanceWrite {
                record_type: &kind,
                record_id: &id,
                provenance_kind: "finalized",
                source_id: None,
                original_path: None,
                original_url: None,
                model: None,
                prompt_fingerprint: None,
                metadata_json: metadata_json.as_deref(),
            },
        )?;
    }
    emit_finalize(json_output, &kind, &id, missing, policy)
}

struct AuditRecordChecks {
    id: String,
    title: String,
    is_finalized: bool,
    has_external_identity: bool,
    has_raw_text: bool,
    has_entities: bool,
    has_ai_note: bool,
    has_extracted_fact: bool,
    has_project_or_task_link: bool,
    has_evidence_backed_task_or_memory: bool,
    has_tags: bool,
    has_chunks: bool,
}

impl AuditRecordChecks {
    fn missing_fields(&self) -> Vec<String> {
        let mut missing = Vec::new();
        if !self.has_external_identity {
            missing.push("sourceIdentity".to_string());
        }
        if !self.has_raw_text {
            missing.push("rawText".to_string());
        }
        if !self.has_entities {
            missing.push("participantsOrEntities".to_string());
        }
        if !self.has_ai_note {
            missing.push("aiNote".to_string());
        }
        if !self.has_extracted_fact {
            missing.push("extractedFacts".to_string());
        }
        if !self.has_project_or_task_link {
            missing.push("projectOrTaskLinks".to_string());
        }
        if !self.has_evidence_backed_task_or_memory {
            missing.push("evidenceBackedTasksOrMemories".to_string());
        }
        if !self.has_tags {
            missing.push("tags".to_string());
        }
        if !self.has_chunks {
            missing.push("chunks".to_string());
        }
        missing
    }
}

fn fetch_audit_checks_for_kind(
    conn: &Connection,
    kind: &str,
    limit: usize,
) -> Result<Vec<AuditRecordChecks>, CliError> {
    let sql = match kind {
        "interaction" => {
            "WITH candidates AS (
               SELECT id, COALESCE(title, '(untitled)') AS title, body_text
               FROM interactions
               WHERE archived_at IS NULL
               ORDER BY updated_at DESC
               LIMIT ?1
             )
             SELECT c.id,
                    c.title,
                    EXISTS(SELECT 1 FROM record_provenance rp WHERE rp.record_type = 'interaction' AND rp.record_id = c.id AND rp.provenance_kind = 'finalized'),
                    EXISTS(SELECT 1 FROM external_identities ei WHERE ei.entity_type = 'interaction' AND ei.entity_id = c.id),
                    (
                      (c.body_text IS NOT NULL AND trim(c.body_text) != '')
                      OR EXISTS(SELECT 1 FROM interaction_transcripts tr WHERE tr.interaction_id = c.id AND trim(tr.raw_text) != '')
                    ),
                    (
                      EXISTS(SELECT 1 FROM interaction_participants ip WHERE ip.interaction_id = c.id)
                      OR EXISTS(SELECT 1 FROM interaction_organizations io WHERE io.interaction_id = c.id)
                    ),
                    EXISTS(SELECT 1 FROM ai_notes an WHERE an.interaction_id = c.id OR (an.subject_type = 'interaction' AND an.subject_id = c.id)),
                    EXISTS(SELECT 1 FROM extracted_facts ef WHERE ef.archived_at IS NULL AND ((ef.subject_type = 'interaction' AND ef.subject_id = c.id) OR (ef.source_record_type = 'interaction' AND ef.source_record_id = c.id))),
                    (
                      EXISTS(SELECT 1 FROM project_interactions pi WHERE pi.interaction_id = c.id)
                      OR EXISTS(SELECT 1 FROM task_interactions ti WHERE ti.interaction_id = c.id)
                      OR EXISTS(SELECT 1 FROM tasks t WHERE t.origin_interaction_id = c.id AND t.archived_at IS NULL)
                    ),
                    EXISTS(
                      SELECT 1
                      FROM evidence_refs er
                      JOIN content_chunks cc ON cc.id = er.chunk_id
                      WHERE er.subject_type IN ('task', 'memory')
                        AND (
                          (cc.record_type = 'interaction' AND cc.record_id = c.id)
                          OR (
                            cc.record_type = 'interaction_transcript'
                            AND cc.record_id IN (SELECT id FROM interaction_transcripts WHERE interaction_id = c.id)
                          )
                        )
                    ),
                    EXISTS(SELECT 1 FROM taggings tg WHERE tg.record_type = 'interaction' AND tg.record_id = c.id),
                    (
                      EXISTS(SELECT 1 FROM content_chunks cc WHERE cc.record_type = 'interaction' AND cc.record_id = c.id)
                      OR EXISTS(
                        SELECT 1 FROM content_chunks cc
                        WHERE cc.record_type = 'interaction_transcript'
                          AND cc.record_id IN (SELECT id FROM interaction_transcripts WHERE interaction_id = c.id)
                      )
                    )
             FROM candidates c"
        }
        "document" => {
            "WITH candidates AS (
               SELECT id, COALESCE(title, '(untitled)') AS title, body_text
               FROM documents
               WHERE archived_at IS NULL
               ORDER BY updated_at DESC
               LIMIT ?1
             )
             SELECT c.id,
                    c.title,
                    EXISTS(SELECT 1 FROM record_provenance rp WHERE rp.record_type = 'document' AND rp.record_id = c.id AND rp.provenance_kind = 'finalized'),
                    EXISTS(SELECT 1 FROM external_identities ei WHERE ei.entity_type = 'document' AND ei.entity_id = c.id),
                    (c.body_text IS NOT NULL AND trim(c.body_text) != ''),
                    (
                      EXISTS(SELECT 1 FROM document_people dp WHERE dp.document_id = c.id)
                      OR EXISTS(SELECT 1 FROM document_organizations do WHERE do.document_id = c.id)
                    ),
                    EXISTS(SELECT 1 FROM ai_notes an WHERE an.document_id = c.id OR (an.subject_type = 'document' AND an.subject_id = c.id)),
                    EXISTS(SELECT 1 FROM extracted_facts ef WHERE ef.archived_at IS NULL AND ((ef.subject_type = 'document' AND ef.subject_id = c.id) OR (ef.source_record_type = 'document' AND ef.source_record_id = c.id))),
                    (
                      EXISTS(SELECT 1 FROM project_documents pd WHERE pd.document_id = c.id)
                      OR EXISTS(SELECT 1 FROM task_documents td WHERE td.document_id = c.id)
                      OR EXISTS(SELECT 1 FROM tasks t WHERE t.origin_document_id = c.id AND t.archived_at IS NULL)
                    ),
                    EXISTS(
                      SELECT 1
                      FROM evidence_refs er
                      JOIN content_chunks cc ON cc.id = er.chunk_id
                      WHERE cc.record_type = 'document'
                        AND cc.record_id = c.id
                        AND er.subject_type IN ('task', 'memory')
                    ),
                    EXISTS(SELECT 1 FROM taggings tg WHERE tg.record_type = 'document' AND tg.record_id = c.id),
                    EXISTS(SELECT 1 FROM content_chunks cc WHERE cc.record_type = 'document' AND cc.record_id = c.id)
             FROM candidates c"
        }
        _ => return Ok(Vec::new()),
    };

    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map(params![limit as i64], |row| {
        Ok(AuditRecordChecks {
            id: row.get(0)?,
            title: row.get(1)?,
            is_finalized: row.get(2)?,
            has_external_identity: row.get(3)?,
            has_raw_text: row.get(4)?,
            has_entities: row.get(5)?,
            has_ai_note: row.get(6)?,
            has_extracted_fact: row.get(7)?,
            has_project_or_task_link: row.get(8)?,
            has_evidence_backed_task_or_memory: row.get(9)?,
            has_tags: row.get(10)?,
            has_chunks: row.get(11)?,
        })
    })?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(CliError::from)
}

pub fn import_audit(
    conn: &Connection,
    json_output: bool,
    args: ImportAuditArgs,
) -> Result<(), CliError> {
    let mut rows: Vec<Value> = Vec::new();
    for kind in ["interaction", "document"] {
        for candidate in fetch_audit_checks_for_kind(conn, kind, args.limit)? {
            if candidate.is_finalized {
                continue;
            }
            let missing = candidate.missing_fields();
            if !missing.is_empty() {
                rows.push(json!({
                    "kind": kind,
                    "id": candidate.id,
                    "title": candidate.title,
                    "missing": missing,
                }));
            }
        }
    }
    if json_output {
        print_json(&json!({
            "checkedPerKind": args.limit,
            "incomplete": rows,
            "incompleteCount": rows.len(),
        }))
    } else {
        if rows.is_empty() {
            println!("all checked imports are complete");
        } else {
            for row in &rows {
                println!(
                    "{}:{} missing {}",
                    row["kind"].as_str().unwrap_or("record"),
                    row["id"].as_str().unwrap_or(""),
                    row["missing"].as_array().map_or(0, Vec::len)
                );
            }
        }
        Ok(())
    }
}

fn completion_missing(
    conn: &Connection,
    kind: &str,
    id: &str,
    policy: CompletionPolicy,
) -> Result<Vec<String>, CliError> {
    let mut missing = Vec::new();
    if !has_external_identity(conn, kind, id)? {
        missing.push("sourceIdentity".to_string());
    }
    if !has_raw_text(conn, kind, id, policy)? {
        missing.push("rawText".to_string());
    }
    if !has_entities(conn, kind, id, policy)? {
        missing.push("participantsOrEntities".to_string());
    }
    if !has_ai_note(conn, kind, id)? {
        missing.push("aiNote".to_string());
    }
    if !has_extracted_fact(conn, kind, id, policy)? {
        missing.push("extractedFacts".to_string());
    }
    if !has_project_or_task_link(conn, kind, id, policy)? {
        missing.push("projectOrTaskLinks".to_string());
    }
    if !has_evidence_backed_task_or_memory(conn, kind, id, policy)? {
        missing.push("evidenceBackedTasksOrMemories".to_string());
    }
    if !has_tags(conn, kind, id)? {
        missing.push("tags".to_string());
    }
    if !has_chunks(conn, kind, id, policy)? {
        missing.push("chunks".to_string());
    }
    Ok(missing)
}

fn exists(conn: &Connection, sql: &str, id: &str) -> Result<bool, CliError> {
    Ok(conn.query_row(sql, params![id], |row| row.get::<_, bool>(0))?)
}

fn exists2(conn: &Connection, sql: &str, first: &str, second: &str) -> Result<bool, CliError> {
    Ok(conn.query_row(sql, params![first, second], |row| row.get::<_, bool>(0))?)
}

fn has_external_identity(conn: &Connection, kind: &str, id: &str) -> Result<bool, CliError> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM external_identities WHERE entity_type = ?1 AND entity_id = ?2)",
        params![kind, id],
        |row| row.get::<_, bool>(0),
    )?)
}

fn is_finalized(conn: &Connection, kind: &str, id: &str) -> Result<bool, CliError> {
    Ok(conn.query_row(
        "SELECT EXISTS(
           SELECT 1 FROM record_provenance
           WHERE record_type = ?1 AND record_id = ?2 AND provenance_kind = 'finalized'
         )",
        params![kind, id],
        |row| row.get::<_, bool>(0),
    )?)
}

fn has_raw_text(
    conn: &Connection,
    kind: &str,
    id: &str,
    policy: CompletionPolicy,
) -> Result<bool, CliError> {
    if policy.raw_text_unavailable {
        return Ok(true);
    }
    match kind {
        "interaction" => conn
            .query_row(
                "SELECT EXISTS(
                   SELECT 1 FROM interactions
                   WHERE id = ?1 AND body_text IS NOT NULL AND trim(body_text) != ''
                   UNION
                   SELECT 1 FROM interaction_transcripts
                   WHERE interaction_id = ?1 AND trim(raw_text) != ''
                 )",
                params![id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(CliError::from),
        "document" => exists(
            conn,
            "SELECT EXISTS(SELECT 1 FROM documents WHERE id = ?1 AND body_text IS NOT NULL AND trim(body_text) != '')",
            id,
        ),
        _ => Ok(true),
    }
}

fn has_entities(
    conn: &Connection,
    kind: &str,
    id: &str,
    policy: CompletionPolicy,
) -> Result<bool, CliError> {
    if policy.no_entities {
        return Ok(true);
    }
    match kind {
        "interaction" => conn
            .query_row(
                "SELECT EXISTS(
                   SELECT 1 FROM interaction_participants WHERE interaction_id = ?1
                   UNION
                   SELECT 1 FROM interaction_organizations WHERE interaction_id = ?1
                 )",
                params![id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(CliError::from),
        "document" => conn
            .query_row(
                "SELECT EXISTS(
                   SELECT 1 FROM document_people WHERE document_id = ?1
                   UNION
                   SELECT 1 FROM document_organizations WHERE document_id = ?1
                 )",
                params![id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(CliError::from),
        _ => Ok(true),
    }
}

fn has_ai_note(conn: &Connection, kind: &str, id: &str) -> Result<bool, CliError> {
    match kind {
        "interaction" => exists(
            conn,
            "SELECT EXISTS(
               SELECT 1 FROM ai_notes
               WHERE interaction_id = ?1
                  OR (subject_type = 'interaction' AND subject_id = ?1)
             )",
            id,
        ),
        "document" => exists(
            conn,
            "SELECT EXISTS(
               SELECT 1 FROM ai_notes
               WHERE document_id = ?1
                  OR (subject_type = 'document' AND subject_id = ?1)
             )",
            id,
        ),
        _ => exists2(
            conn,
            "SELECT EXISTS(SELECT 1 FROM ai_notes WHERE subject_type = ?1 AND subject_id = ?2)",
            kind,
            id,
        ),
    }
}

fn has_extracted_fact(
    conn: &Connection,
    kind: &str,
    id: &str,
    policy: CompletionPolicy,
) -> Result<bool, CliError> {
    if policy.no_extracted_facts {
        return Ok(true);
    }
    Ok(conn.query_row(
        "SELECT EXISTS(
           SELECT 1 FROM extracted_facts
           WHERE archived_at IS NULL
             AND (
               (subject_type = ?1 AND subject_id = ?2)
               OR (source_record_type = ?1 AND source_record_id = ?2)
             )
         )",
        params![kind, id],
        |row| row.get::<_, bool>(0),
    )?)
}

fn has_project_or_task_link(
    conn: &Connection,
    kind: &str,
    id: &str,
    policy: CompletionPolicy,
) -> Result<bool, CliError> {
    if policy.no_project_or_task_link {
        return Ok(true);
    }
    match kind {
        "interaction" => conn
            .query_row(
                "SELECT EXISTS(
                   SELECT 1 FROM project_interactions WHERE interaction_id = ?1
                   UNION
                   SELECT 1 FROM task_interactions WHERE interaction_id = ?1
                   UNION
                   SELECT 1 FROM tasks WHERE origin_interaction_id = ?1 AND archived_at IS NULL
                 )",
                params![id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(CliError::from),
        "document" => conn
            .query_row(
                "SELECT EXISTS(
                   SELECT 1 FROM project_documents WHERE document_id = ?1
                   UNION
                   SELECT 1 FROM task_documents WHERE document_id = ?1
                   UNION
                   SELECT 1 FROM tasks WHERE origin_document_id = ?1 AND archived_at IS NULL
                 )",
                params![id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(CliError::from),
        _ => Ok(true),
    }
}

fn has_evidence_backed_task_or_memory(
    conn: &Connection,
    kind: &str,
    id: &str,
    policy: CompletionPolicy,
) -> Result<bool, CliError> {
    if policy.no_derived_actions {
        return Ok(true);
    }
    if kind == "interaction" {
        return Ok(conn.query_row(
            "SELECT EXISTS(
               SELECT 1
               FROM evidence_refs er
               JOIN content_chunks cc ON cc.id = er.chunk_id
               WHERE er.subject_type IN ('task', 'memory')
                 AND (
                   (cc.record_type = 'interaction' AND cc.record_id = ?1)
                   OR (
                     cc.record_type = 'interaction_transcript'
                     AND cc.record_id IN (
                       SELECT id FROM interaction_transcripts WHERE interaction_id = ?1
                     )
                   )
                 )
             )",
            params![id],
            |row| row.get::<_, bool>(0),
        )?);
    }
    Ok(conn.query_row(
        "SELECT EXISTS(
           SELECT 1
           FROM evidence_refs er
           JOIN content_chunks cc ON cc.id = er.chunk_id
           WHERE cc.record_type = ?1
             AND cc.record_id = ?2
             AND er.subject_type IN ('task', 'memory')
         )",
        params![kind, id],
        |row| row.get::<_, bool>(0),
    )?)
}

fn has_tags(conn: &Connection, kind: &str, id: &str) -> Result<bool, CliError> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM taggings WHERE record_type = ?1 AND record_id = ?2)",
        params![kind, id],
        |row| row.get::<_, bool>(0),
    )?)
}

fn has_chunks(
    conn: &Connection,
    kind: &str,
    id: &str,
    policy: CompletionPolicy,
) -> Result<bool, CliError> {
    let present = if kind == "interaction" {
        conn.query_row(
            "SELECT EXISTS(
               SELECT 1 FROM content_chunks
               WHERE record_type = 'interaction' AND record_id = ?1
               UNION
               SELECT 1
               FROM content_chunks
               WHERE record_type = 'interaction_transcript'
                 AND record_id IN (
                   SELECT id FROM interaction_transcripts WHERE interaction_id = ?1
                 )
             )",
            params![id],
            |row| row.get::<_, bool>(0),
        )?
    } else {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM content_chunks WHERE record_type = ?1 AND record_id = ?2)",
            params![kind, id],
            |row| row.get::<_, bool>(0),
        )?
    };
    if present {
        return Ok(true);
    }
    if policy.raw_text_unavailable {
        return Ok(true);
    }
    Ok(false)
}

fn emit_finalize(
    json_output: bool,
    kind: &str,
    id: &str,
    missing: Vec<String>,
    policy: CompletionPolicy,
) -> Result<(), CliError> {
    let complete = missing.is_empty();
    if json_output {
        print_json(&json!({
            "record": { "kind": kind, "id": id },
            "complete": complete,
            "missing": missing,
            "waivers": {
                "rawTextUnavailable": policy.raw_text_unavailable,
                "noEntities": policy.no_entities,
                "noProjectOrTaskLink": policy.no_project_or_task_link,
                "noDerivedActions": policy.no_derived_actions,
                "noExtractedFacts": policy.no_extracted_facts,
            },
        }))
    } else {
        if complete {
            println!("{kind}:{id} complete");
        } else {
            println!("{kind}:{id} incomplete: {}", missing.join(", "));
        }
        Ok(())
    }
}
