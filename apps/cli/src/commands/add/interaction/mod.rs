//! `brain add interaction` — ingest a human interaction (meeting, call, note, …)
//! with its participants, links, and derived chunks in one transaction.
//! Deduped by external identity first, then by content hash; a matched
//! interaction is enriched (links, participants, identity, blank fields) rather
//! than re-created.

mod event;
mod participants;
#[cfg(test)]
mod tests;

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::json;

use super::identity::{
    external_kind, find_duplicate, find_external_identity, insert_external_identity,
    insert_record_provenance, source_id, ExternalIdentityWrite, RecordProvenanceWrite,
};
use super::links::{insert_chunks, insert_links, replace_chunks};
use super::normalize_json;
use super::participants::recompute_relationship_intelligence;
use super::text::{normalize_optional, normalize_title};
use crate::commands::LinkRef;
use crate::error::CliError;
use crate::id::new_id;
use crate::output::print_json;
use crate::text::{content_hash, normalize_text, strip_quoted_replies};

use event::{apply_event_payload, parse_event_payload, EventPayload};
use participants::{insert_raw_participants, insert_self_participants};

pub struct AddInteractionArgs<'a> {
    pub title: Option<&'a str>,
    pub kind: &'a str,
    pub occurred_at: Option<&'a str>,
    pub ended_at: Option<&'a str>,
    pub location: Option<&'a str>,
    pub source_slug: Option<&'a str>,
    pub external_kind: &'a str,
    pub external_id: Option<&'a str>,
    pub original_url: Option<&'a str>,
    pub summary: Option<&'a str>,
    pub body: Option<String>,
    pub metadata_json: Option<String>,
    pub event_json: Option<String>,
    pub links: Vec<LinkRef>,
    pub raw_participants: Vec<&'a str>,
    pub self_participants: Vec<&'a str>,
    pub allow_duplicate: bool,
    pub replace_body: bool,
    /// On a source-backed re-import whose body changed, re-chunk like
    /// `--replace-body` instead of only filling blank fields. A no-op when the
    /// stored body already matches, so a daily automation can pass it freely.
    /// Like `--replace-body`, it also lets a supplied time or location overwrite
    /// the stored one, so a rescheduled event moves.
    pub refresh: bool,
    /// Strip quoted email reply chains before storing/chunking body text.
    pub strip_quoted_replies: bool,
}

fn prepare_interaction_body(raw: Option<&str>, strip_quoted: bool) -> Option<String> {
    raw.map(|text| {
        if strip_quoted {
            strip_quoted_replies(text)
        } else {
            normalize_text(text)
        }
    })
    .filter(|body| !body.is_empty())
}

/// Whether the stored interaction's body differs from the incoming one, so a
/// re-imported thread/transcript that grew can be detected and re-digested.
fn body_changed(
    conn: &Connection,
    existing: &str,
    incoming_hash: Option<&str>,
) -> Result<bool, CliError> {
    let Some(incoming_hash) = incoming_hash else {
        return Ok(false);
    };
    let stored_body: Option<String> = conn
        .query_row(
            "SELECT body_text FROM interactions WHERE id = ?1",
            params![existing],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten();
    let stored_hash = stored_body
        .as_deref()
        .map(normalize_text)
        .filter(|body| !body.is_empty())
        .map(|body| content_hash(&body));
    Ok(stored_hash.as_deref() != Some(incoming_hash))
}

fn find_duplicate_interaction(
    conn: &Connection,
    hash: &str,
    identity_kind: &str,
    external_id: Option<&str>,
    source_id: Option<&str>,
) -> Result<Option<String>, CliError> {
    if identity_kind == "record" {
        if let Some(external_id) = normalize_optional(external_id) {
            let id = conn
                .query_row(
                    "SELECT i.id FROM interactions i
                     WHERE i.archived_at IS NULL
                       AND i.external_id IS NOT NULL
                       AND i.external_id = ?1
                       AND NOT EXISTS (
                         SELECT 1 FROM external_identities ei
                         WHERE ei.entity_type = 'interaction'
                           AND ei.entity_id = i.id
                       )
                     LIMIT 1",
                    params![external_id],
                    |row| row.get::<_, String>(0),
                )
                .optional()?;
            if id.is_some() {
                return Ok(id);
            }
            if source_id.is_some() {
                return Ok(None);
            }
        }
    }
    if source_id.is_some() && normalize_optional(external_id).is_some() {
        return Ok(None);
    }
    find_duplicate(conn, "interactions", hash)
}

fn enrich_duplicate_interaction(
    conn: &Connection,
    id: &str,
    args: &AddInteractionArgs,
) -> Result<(), CliError> {
    super::fill_blanks(
        conn,
        "interactions",
        id,
        &[
            ("external_id", normalize_optional(args.external_id)),
            ("title", normalize_title(args.title)),
            ("original_url", normalize_optional(args.original_url)),
            ("summary", normalize_optional(args.summary)),
            ("occurred_at", normalize_optional(args.occurred_at)),
            ("ended_at", normalize_optional(args.ended_at)),
            ("location", normalize_optional(args.location)),
        ],
    )
}

/// Move a source-backed interaction to the schedule the source now reports. A
/// field the import does not supply keeps its stored value, except an end time
/// the new start has overtaken: that belonged to the old slot.
fn overwrite_schedule(
    conn: &Connection,
    id: &str,
    args: &AddInteractionArgs,
) -> Result<(), CliError> {
    conn.execute(
        "UPDATE interactions
         SET occurred_at = COALESCE(?2, occurred_at),
             ended_at = CASE
               WHEN ?3 IS NOT NULL THEN ?3
               WHEN julianday(ended_at) < julianday(?2) THEN NULL
               ELSE ended_at
             END,
             location = COALESCE(?4, location),
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?1
           AND (
             occurred_at IS NOT COALESCE(?2, occurred_at)
             OR ended_at IS NOT COALESCE(?3, ended_at)
             OR location IS NOT COALESCE(?4, location)
           )",
        params![
            id,
            normalize_optional(args.occurred_at),
            normalize_optional(args.ended_at),
            normalize_optional(args.location),
        ],
    )?;
    Ok(())
}

/// Recompute `last_interaction_at` for everyone linked to an interaction.
fn refresh_participant_recency(conn: &Connection, interaction_id: &str) -> Result<(), CliError> {
    let mut stmt = conn.prepare(
        "SELECT DISTINCT person_id FROM interaction_participants
         WHERE interaction_id = ?1 AND person_id IS NOT NULL",
    )?;
    let person_ids = stmt
        .query_map(params![interaction_id], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for person_id in person_ids {
        recompute_relationship_intelligence(conn, &person_id)?;
    }
    Ok(())
}

struct ExistingInteractionEnrichment<'a> {
    source_id: Option<&'a str>,
    identity_kind: &'a str,
    replace_body: bool,
    overwrite_schedule: bool,
    metadata_json: Option<&'a str>,
    event_payload: Option<&'a EventPayload>,
}

fn enrich_existing_interaction(
    tx: &Connection,
    existing: &str,
    args: &AddInteractionArgs,
    enrichment: ExistingInteractionEnrichment<'_>,
) -> Result<usize, CliError> {
    enrich_duplicate_interaction(tx, existing, args)?;
    if enrichment.overwrite_schedule {
        overwrite_schedule(tx, existing, args)?;
    }
    let mut chunk_count = 0;
    if enrichment.replace_body {
        let body = prepare_interaction_body(args.body.as_deref(), args.strip_quoted_replies)
            .ok_or_else(|| CliError::Runtime("--replace-body requires body text".into()))?;
        let hash = content_hash(&body);
        tx.execute(
            "UPDATE interactions
             SET body_text = ?1,
                 summary = CASE WHEN ?2 IS NOT NULL THEN ?2 ELSE summary END,
                 content_hash = ?3,
                 metadata_json = CASE WHEN ?4 IS NOT NULL THEN ?4 ELSE metadata_json END,
                 updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             WHERE id = ?5",
            params![
                &body,
                normalize_optional(args.summary),
                hash,
                enrichment.metadata_json,
                existing,
            ],
        )?;
        chunk_count = replace_chunks(tx, "interaction", existing, &body)?;
    } else if enrichment.metadata_json.is_some() {
        tx.execute(
            "UPDATE interactions
             SET metadata_json = ?1,
                 updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             WHERE id = ?2",
            params![enrichment.metadata_json, existing],
        )?;
    }
    apply_event_payload(tx, existing, enrichment.event_payload)?;
    insert_links(tx, "interaction", existing, &args.links)?;
    insert_raw_participants(tx, existing, enrichment.source_id, &args.raw_participants)?;
    insert_self_participants(tx, existing, enrichment.source_id, &args.self_participants)?;
    refresh_participant_recency(tx, existing)?;
    insert_external_identity(
        tx,
        ExternalIdentityWrite {
            entity_type: "interaction",
            entity_id: existing,
            source_id: enrichment.source_id,
            kind: enrichment.identity_kind,
            external_id: args.external_id,
            url: args.original_url,
            matched_existing: true,
            force_duplicate: false,
        },
    )?;
    insert_record_provenance(
        tx,
        RecordProvenanceWrite {
            record_type: "interaction",
            record_id: existing,
            provenance_kind: "imported",
            source_id: enrichment.source_id,
            original_path: None,
            original_url: args.original_url,
            model: None,
            prompt_fingerprint: None,
            metadata_json: None,
        },
    )?;
    Ok(chunk_count)
}

/// Policy helper: legacy source slugs whose imports emit the post-analysis
/// checklist in JSON output (`postAnalysisRequired`). Isolated here to preserve
/// existing agent import automations without spreading source-specific checks.
const POST_ANALYSIS_REQUIRED_SOURCES: &[&str] = &["granola"];

fn requires_post_analysis(args: &AddInteractionArgs) -> bool {
    args.source_slug.is_some_and(|slug| {
        POST_ANALYSIS_REQUIRED_SOURCES
            .iter()
            .any(|policy| slug.eq_ignore_ascii_case(policy))
    })
}

fn report_interaction(
    json_output: bool,
    id: &str,
    duplicate: bool,
    chunk_count: usize,
    post_analysis_required: bool,
    body_changed: bool,
) -> Result<(), CliError> {
    if json_output {
        let mut value = json!({
            "kind": "interaction",
            "id": id,
            "isDuplicate": duplicate,
            "chunkCount": chunk_count,
        });
        if body_changed {
            value["bodyChanged"] = json!(true);
        }
        if post_analysis_required {
            value["postAnalysisRequired"] = json!(true);
            value["postAnalysisChecklist"] = json!([
                "summary",
                "people",
                "existingProjectLinks",
                "followUpTasks",
                "stableMemories",
            ]);
        }
        print_json(&value)
    } else {
        if duplicate {
            println!("interaction {id} (duplicate, skipped)");
        } else {
            println!("interaction {id} ({chunk_count} chunks)");
        }
        if post_analysis_required {
            eprintln!(
                "brain: post-analysis required: summary, people, existing project links, follow-up tasks, stable memories"
            );
        }
        Ok(())
    }
}

pub fn add_interaction(
    conn: &mut Connection,
    json: bool,
    args: AddInteractionArgs,
) -> Result<(), CliError> {
    let body = prepare_interaction_body(args.body.as_deref(), args.strip_quoted_replies);
    let title = normalize_title(args.title);
    if title.is_none() && body.is_none() {
        return Err(CliError::Runtime(
            "an interaction needs a title or body text".into(),
        ));
    }
    let metadata_json = normalize_json(args.metadata_json.as_deref(), "--metadata-json")?;
    let event_payload = parse_event_payload(args.event_json.as_deref(), args.kind)?;
    let hash = body.as_deref().map(content_hash);
    let tx = conn.transaction()?;
    let source_id = source_id(&tx, args.source_slug)?;
    let identity_kind = external_kind(args.external_kind);
    if args.replace_body && body.is_none() {
        return Err(CliError::Runtime(
            "--replace-body requires body text".into(),
        ));
    }
    if args.replace_body && (source_id.is_none() || normalize_optional(args.external_id).is_none())
    {
        return Err(CliError::Runtime(
            "--replace-body requires --source and --external-id".into(),
        ));
    }
    let existing_by_external = find_external_identity(
        &tx,
        "interaction",
        source_id.as_deref(),
        &identity_kind,
        args.external_id,
    )?;
    if let Some(existing) = existing_by_external.as_deref() {
        if !args.allow_duplicate {
            let changed = body_changed(&tx, existing, hash.as_deref())?;
            let do_replace = args.replace_body || (args.refresh && changed);
            let count = enrich_existing_interaction(
                &tx,
                existing,
                &args,
                ExistingInteractionEnrichment {
                    source_id: source_id.as_deref(),
                    identity_kind: &identity_kind,
                    replace_body: do_replace,
                    overwrite_schedule: args.replace_body || args.refresh,
                    metadata_json: metadata_json.as_deref(),
                    event_payload: event_payload.as_ref(),
                },
            )?;
            tx.commit()?;
            let still_stale = changed && !do_replace;
            return report_interaction(
                json,
                existing,
                true,
                count,
                requires_post_analysis(&args),
                still_stale,
            );
        }
    }
    let existing_by_dup = match hash.as_deref() {
        Some(hash) => find_duplicate_interaction(
            &tx,
            hash,
            &identity_kind,
            args.external_id,
            source_id.as_deref(),
        )?,
        None => None,
    };
    if let Some(existing) = existing_by_dup.as_deref() {
        if !args.allow_duplicate {
            let count = enrich_existing_interaction(
                &tx,
                existing,
                &args,
                ExistingInteractionEnrichment {
                    source_id: source_id.as_deref(),
                    identity_kind: &identity_kind,
                    replace_body: args.replace_body,
                    overwrite_schedule: false,
                    metadata_json: metadata_json.as_deref(),
                    event_payload: event_payload.as_ref(),
                },
            )?;
            tx.commit()?;
            return report_interaction(
                json,
                existing,
                true,
                count,
                requires_post_analysis(&args),
                false,
            );
        }
    }
    let force_duplicate = existing_by_external.is_some() || existing_by_dup.is_some();
    let id = new_id();
    tx.execute(
        "INSERT INTO interactions
         (id, kind, title, body_text, summary, occurred_at, ended_at, location,
          external_id, original_url, content_hash, metadata_json)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
        params![
            id,
            args.kind,
            title,
            body.as_deref(),
            normalize_optional(args.summary),
            normalize_optional(args.occurred_at),
            normalize_optional(args.ended_at),
            normalize_optional(args.location),
            normalize_optional(args.external_id),
            normalize_optional(args.original_url),
            hash.as_deref(),
            metadata_json.as_deref()
        ],
    )?;
    let count = match body.as_deref() {
        Some(body) => insert_chunks(&tx, "interaction", &id, body)?,
        None => 0,
    };
    insert_links(&tx, "interaction", &id, &args.links)?;
    apply_event_payload(&tx, &id, event_payload.as_ref())?;
    insert_raw_participants(&tx, &id, source_id.as_deref(), &args.raw_participants)?;
    insert_self_participants(&tx, &id, source_id.as_deref(), &args.self_participants)?;
    refresh_participant_recency(&tx, &id)?;
    insert_external_identity(
        &tx,
        ExternalIdentityWrite {
            entity_type: "interaction",
            entity_id: &id,
            source_id: source_id.as_deref(),
            kind: &identity_kind,
            external_id: args.external_id,
            url: args.original_url,
            matched_existing: false,
            force_duplicate,
        },
    )?;
    insert_record_provenance(
        &tx,
        RecordProvenanceWrite {
            record_type: "interaction",
            record_id: &id,
            provenance_kind: "imported",
            source_id: source_id.as_deref(),
            original_path: None,
            original_url: args.original_url,
            model: None,
            prompt_fingerprint: None,
            metadata_json: None,
        },
    )?;
    tx.commit()?;
    report_interaction(
        json,
        &id,
        false,
        count,
        requires_post_analysis(&args),
        false,
    )
}
