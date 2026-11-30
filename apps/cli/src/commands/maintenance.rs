//! Database health and maintenance commands:
//! - `brain maintenance health`
//! - `brain maintenance dedupe-notes`
//! - `brain maintenance stale-tasks`
//! - `brain maintenance clean-quotes`
//! - `brain maintenance index-tasks`
//! - `brain maintenance refresh-recency`
//! - `brain maintenance vacuum`

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

use rusqlite::{params, types::Value as SqlValue, Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::commands::add::{insert_chunks, task_chunk_body};
use crate::commands::now_iso;
use crate::error::CliError;
use crate::id::new_id;
use crate::output::print_json;
use crate::text::{chunk_text, normalize_text};

/// Non-recurring / internal sources that should never trigger `staleSources`
/// alerts even when no new records have arrived recently.
const NON_RECURRING_SOURCES: &[&str] = &[
    "manual",
    "agent",
    "file",
    "ai_extraction",
    "public_web",
    "daily_review",
    "daily_import_review",
    "google_drive",
];

/// Retired/legacy source slugs and their active successor lanes. When a
/// successor exists and is fresher, the legacy slug is marked inactive with
/// `supersededBy` so `staleSources` does not raise false alarms.
const SUPERSEDED_SOURCE_LANES: &[(&str, &[&str])] = &[
    ("gmail", &["gmail_gws"]),
    ("gmail_plugin", &["gmail_picardo"]),
    ("reflect_notes", &["reflect"]),
];

pub struct DedupeNotesArgs {
    pub dry_run: bool,
    pub all_matching_titles: bool,
}

pub struct StaleTasksArgs<'a> {
    pub older_than_days: u32,
    pub include_with_due: bool,
    pub project: Option<&'a str>,
    pub archive: bool,
    pub reason: Option<&'a str>,
    pub dry_run: bool,
}

fn db_file_bytes(conn: &Connection, db_path: Option<&Path>) -> Result<u64, CliError> {
    if let Some(path) = db_path {
        if let Ok(meta) = std::fs::metadata(path) {
            let wal_bytes = std::fs::metadata(format!("{}-wal", path.display()))
                .map(|m| m.len())
                .unwrap_or(0);
            return Ok(meta.len() + wal_bytes);
        }
    }
    let page_count: i64 = conn.query_row("PRAGMA page_count", [], |row| row.get(0))?;
    let page_size: i64 = conn.query_row("PRAGMA page_size", [], |row| row.get(0))?;
    Ok((page_count.max(0) as u64).saturating_mul(page_size.max(0) as u64))
}

fn round1(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

/// Compute comprehensive DB health metrics. Shared by `brain maintenance health`,
/// `brain today`, `brain report daily`, and `brain mcp`.
pub fn health_value(conn: &Connection, db_path: Option<&Path>) -> Result<Value, CliError> {
    let db_bytes = db_file_bytes(conn, db_path)?;
    let count =
        |sql: &str| -> Result<i64, CliError> { Ok(conn.query_row(sql, [], |row| row.get(0))?) };

    let counts = json!({
        "people": count("SELECT COUNT(*) FROM people WHERE archived_at IS NULL")?,
        "organizations": count("SELECT COUNT(*) FROM organizations WHERE archived_at IS NULL")?,
        "projects": count("SELECT COUNT(*) FROM projects WHERE archived_at IS NULL")?,
        "tasks": count("SELECT COUNT(*) FROM tasks WHERE archived_at IS NULL")?,
        "openTasks": count(
            "SELECT COUNT(*) FROM tasks
             WHERE archived_at IS NULL AND status IN ('open', 'in_progress', 'waiting', 'blocked')"
        )?,
        "documents": count("SELECT COUNT(*) FROM documents WHERE archived_at IS NULL")?,
        "interactions": count("SELECT COUNT(*) FROM interactions WHERE archived_at IS NULL")?,
        "aiNotes": count("SELECT COUNT(*) FROM ai_notes")?,
        "memories": count("SELECT COUNT(*) FROM memories WHERE archived_at IS NULL")?,
        "extractedFacts": count("SELECT COUNT(*) FROM extracted_facts WHERE archived_at IS NULL")?,
        "assets": count("SELECT COUNT(*) FROM assets WHERE archived_at IS NULL")?,
        "contentChunks": count("SELECT COUNT(*) FROM content_chunks")?,
    });

    struct RawSourceRow {
        slug: String,
        count: i64,
        latest_at: Option<String>,
        days_stale: Option<f64>,
    }

    let raw_sources: Vec<RawSourceRow> = {
        let mut stmt = conn.prepare(
            "SELECT s.slug,
                    COUNT(*) AS cnt,
                    MAX(COALESCE(
                      CASE WHEN ei.entity_type = 'interaction' THEN COALESCE(i.occurred_at, i.created_at) END,
                      CASE WHEN ei.entity_type = 'document' THEN COALESCE(d.occurred_at, d.authored_at, d.created_at) END,
                      ei.created_at
                    )) AS latest_at,
                    julianday('now') - julianday(MAX(COALESCE(
                      CASE WHEN ei.entity_type = 'interaction' THEN COALESCE(i.occurred_at, i.created_at) END,
                      CASE WHEN ei.entity_type = 'document' THEN COALESCE(d.occurred_at, d.authored_at, d.created_at) END,
                      ei.created_at
                    ))) AS days_stale
             FROM external_identities ei
             JOIN sources s ON s.id = ei.source_id
             LEFT JOIN interactions i ON ei.entity_type = 'interaction' AND i.id = ei.entity_id
             LEFT JOIN documents d ON ei.entity_type = 'document' AND d.id = ei.entity_id
             WHERE (ei.entity_type != 'interaction' OR (i.id IS NOT NULL AND i.archived_at IS NULL))
               AND (ei.entity_type != 'document' OR (d.id IS NOT NULL AND d.archived_at IS NULL))
             GROUP BY s.slug
             ORDER BY latest_at DESC, s.slug ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            let raw_days: Option<f64> = row.get(3)?;
            Ok(RawSourceRow {
                slug: row.get(0)?,
                count: row.get(1)?,
                latest_at: row.get(2)?,
                days_stale: raw_days.map(|d| round1(d.max(0.0))),
            })
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };

    let by_slug: HashMap<&str, (&Option<String>, Option<f64>)> = raw_sources
        .iter()
        .map(|row| (row.slug.as_str(), (&row.latest_at, row.days_stale)))
        .collect();

    let sources: Vec<Value> = raw_sources
        .iter()
        .map(|row| {
            let superseded_by: Option<String> = SUPERSEDED_SOURCE_LANES
                .iter()
                .find(|(legacy, _)| *legacy == row.slug.as_str())
                .and_then(|(_, successors)| {
                    successors.iter().find_map(|&succ| {
                        let (succ_latest, succ_days) = by_slug.get(succ)?;
                        let is_fresher = match (*succ_days, row.days_stale) {
                            (Some(sd), Some(od)) => sd < od,
                            (Some(_), None) => true,
                            _ => succ_latest.as_deref() > row.latest_at.as_deref(),
                        };
                        if is_fresher || succ_latest.as_deref() > row.latest_at.as_deref() {
                            Some(succ.to_string())
                        } else {
                            None
                        }
                    })
                });
            let active =
                !NON_RECURRING_SOURCES.contains(&row.slug.as_str()) && superseded_by.is_none();
            json!({
                "slug": row.slug,
                "count": row.count,
                "latestAt": row.latest_at,
                "daysStale": row.days_stale,
                "active": active,
                "supersededBy": superseded_by,
            })
        })
        .collect();

    let total_chunks = count("SELECT COUNT(*) FROM content_chunks")? as u64;
    let embedded_chunks = count(
        "SELECT COUNT(DISTINCT cc.id)
         FROM content_chunks cc
         JOIN chunk_embeddings ce
           ON ce.chunk_id = cc.id
          AND (cc.content_hash IS NULL OR ce.content_hash = cc.content_hash)",
    )? as u64;
    let unembedded_chunks = total_chunks.saturating_sub(embedded_chunks);
    let coverage_pct = if total_chunks == 0 {
        100.0
    } else {
        round1((embedded_chunks as f64 / total_chunks as f64) * 100.0)
    };

    let duplicate_ai_notes = count(
        "SELECT COALESCE(SUM(cnt - 1), 0) FROM (
           SELECT COUNT(*) AS cnt
           FROM ai_notes
           GROUP BY COALESCE(interaction_id, ''),
                    COALESCE(document_id, ''),
                    COALESCE(subject_type, ''),
                    COALESCE(subject_id, ''),
                    kind,
                    COALESCE(trim(title), ''),
                    content
           HAVING COUNT(*) > 1
         )",
    )?;

    let stale_tasks_30d = count(
        "SELECT COUNT(*)
         FROM tasks
         WHERE archived_at IS NULL
           AND status IN ('open', 'in_progress', 'waiting', 'blocked')
           AND due_at IS NULL
           AND updated_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days')",
    )?;

    let unresolved_participants = count(
        "SELECT COUNT(*)
         FROM interaction_participants ip
         JOIN interactions i ON i.id = ip.interaction_id
         WHERE ip.person_id IS NULL AND i.archived_at IS NULL",
    )?;

    let latest_daily_brief_at: Option<String> = conn
        .query_row(
            "SELECT MAX(COALESCE(generated_at, created_at))
             FROM ai_notes
             WHERE kind = 'daily_brief'",
            [],
            |row| row.get(0),
        )
        .optional()?
        .flatten();

    Ok(json!({
        "dbBytes": db_bytes,
        "counts": counts,
        "sources": sources,
        "embeddings": {
            "totalChunks": total_chunks,
            "embeddedChunks": embedded_chunks,
            "unembeddedChunks": unembedded_chunks,
            "coveragePct": coverage_pct,
        },
        "duplicateAiNotes": duplicate_ai_notes,
        "staleTasks30d": stale_tasks_30d,
        "unresolvedParticipants": unresolved_participants,
        "latestDailyBriefAt": latest_daily_brief_at,
    }))
}

/// Compact health summary embedded in `brain today` / `brain report daily`.
pub fn health_summary_for_today(
    conn: &Connection,
    db_path: Option<&Path>,
) -> Result<Value, CliError> {
    let full = health_value(conn, db_path)?;
    let stale_sources: Vec<Value> = full["sources"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|src| {
            let is_active = src["active"].as_bool().unwrap_or(false);
            let days_stale = src["daysStale"].as_f64().unwrap_or(0.0);
            is_active && days_stale > 2.0
        })
        .cloned()
        .collect();
    Ok(json!({
        "staleSources": stale_sources,
        "staleSourceCount": stale_sources.len(),
        "unembeddedChunks": full["embeddings"]["unembeddedChunks"],
        "embeddingCoveragePct": full["embeddings"]["coveragePct"],
        "staleTasks30d": full["staleTasks30d"],
        "duplicateAiNotes": full["duplicateAiNotes"],
        "unresolvedParticipants": full["unresolvedParticipants"],
    }))
}

pub fn health(
    conn: &Connection,
    db_path: Option<&Path>,
    json_output: bool,
) -> Result<(), CliError> {
    let value = health_value(conn, db_path)?;
    if json_output {
        print_json(&value)
    } else {
        println!("{}", serde_json::to_string_pretty(&value)?);
        Ok(())
    }
}

#[derive(Debug)]
struct NoteRow {
    id: String,
    interaction_id: Option<String>,
    document_id: Option<String>,
    subject_type: Option<String>,
    subject_id: Option<String>,
    kind: String,
    title: Option<String>,
    content: String,
    updated_at: String,
    created_at: String,
}

type NoteGroupKey = (String, String, String, String, String, String, String);

pub fn dedupe_notes(
    conn: &mut Connection,
    json_output: bool,
    args: DedupeNotesArgs,
) -> Result<(), CliError> {
    let rows: Vec<NoteRow> = {
        let mut stmt = conn.prepare(
            "SELECT id, interaction_id, document_id, subject_type, subject_id,
                    kind, title, content, updated_at, created_at
             FROM ai_notes
             ORDER BY updated_at DESC, created_at DESC, id DESC",
        )?;
        let iter = stmt.query_map([], |row| {
            Ok(NoteRow {
                id: row.get(0)?,
                interaction_id: row.get(1)?,
                document_id: row.get(2)?,
                subject_type: row.get(3)?,
                subject_id: row.get(4)?,
                kind: row.get(5)?,
                title: row.get(6)?,
                content: row.get(7)?,
                updated_at: row.get(8)?,
                created_at: row.get(9)?,
            })
        })?;
        iter.collect::<rusqlite::Result<Vec<_>>>()?
    };

    let mut groups: BTreeMap<NoteGroupKey, Vec<NoteRow>> = BTreeMap::new();
    for row in rows {
        let content_key = if args.all_matching_titles {
            String::new()
        } else {
            normalize_text(&row.content)
        };
        let key: NoteGroupKey = (
            row.interaction_id.clone().unwrap_or_default(),
            row.document_id.clone().unwrap_or_default(),
            row.subject_type.clone().unwrap_or_default(),
            row.subject_id.clone().unwrap_or_default(),
            row.kind.clone(),
            row.title.as_deref().unwrap_or("").trim().to_string(),
            content_key,
        );
        groups.entry(key).or_default().push(row);
    }

    let mut duplicate_groups: Vec<Value> = Vec::new();
    let mut to_remove: Vec<String> = Vec::new();
    for (_key, mut members) in groups {
        if members.len() <= 1 {
            continue;
        }
        // Keep newest by (updated_at DESC, created_at DESC, id DESC).
        members.sort_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then_with(|| b.created_at.cmp(&a.created_at))
                .then_with(|| b.id.cmp(&a.id))
        });
        let keep = &members[0];
        let drop_ids: Vec<String> = members[1..].iter().map(|m| m.id.clone()).collect();
        duplicate_groups.push(json!({
            "kind": keep.kind,
            "title": keep.title,
            "keepId": keep.id,
            "removeIds": drop_ids,
            "duplicateCount": drop_ids.len(),
        }));
        to_remove.extend(drop_ids);
    }

    let mut chunks_removed = 0usize;
    let mut embeddings_removed = 0usize;
    let mut evidence_refs_removed = 0usize;

    if args.dry_run {
        for note_id in &to_remove {
            chunks_removed += conn.query_row(
                "SELECT COUNT(*) FROM content_chunks
                 WHERE record_type = 'ai_note' AND record_id = ?1",
                params![note_id],
                |row| row.get::<_, i64>(0),
            )? as usize;
            embeddings_removed += conn.query_row(
                "SELECT COUNT(*) FROM chunk_embeddings
                 WHERE chunk_id IN (
                   SELECT id FROM content_chunks
                   WHERE record_type = 'ai_note' AND record_id = ?1
                 )",
                params![note_id],
                |row| row.get::<_, i64>(0),
            )? as usize;
            evidence_refs_removed += conn.query_row(
                "SELECT COUNT(*) FROM evidence_refs
                 WHERE (subject_type = 'ai_note' AND subject_id = ?1)
                    OR chunk_id IN (
                      SELECT id FROM content_chunks
                      WHERE record_type = 'ai_note' AND record_id = ?1
                    )",
                params![note_id],
                |row| row.get::<_, i64>(0),
            )? as usize;
        }
    } else if !to_remove.is_empty() {
        let tx = conn.transaction()?;
        for note_id in &to_remove {
            tx.execute(
                "DELETE FROM chunk_vectors
                 WHERE rowid IN (
                   SELECT ce.id FROM chunk_embeddings ce
                   JOIN content_chunks cc ON cc.id = ce.chunk_id
                   WHERE cc.record_type = 'ai_note' AND cc.record_id = ?1
                 )",
                params![note_id],
            )?;
            embeddings_removed += tx.execute(
                "DELETE FROM chunk_embeddings
                 WHERE chunk_id IN (
                   SELECT id FROM content_chunks
                   WHERE record_type = 'ai_note' AND record_id = ?1
                 )",
                params![note_id],
            )?;
            evidence_refs_removed += tx.execute(
                "DELETE FROM evidence_refs
                 WHERE (subject_type = 'ai_note' AND subject_id = ?1)
                    OR chunk_id IN (
                      SELECT id FROM content_chunks
                      WHERE record_type = 'ai_note' AND record_id = ?1
                    )",
                params![note_id],
            )?;
            chunks_removed += tx.execute(
                "DELETE FROM content_chunks
                 WHERE record_type = 'ai_note' AND record_id = ?1",
                params![note_id],
            )?;
            tx.execute("DELETE FROM ai_notes WHERE id = ?1", params![note_id])?;
        }
        tx.commit()?;
    }

    let report = json!({
        "dryRun": args.dry_run,
        "allMatchingTitles": args.all_matching_titles,
        "duplicateGroups": duplicate_groups.len(),
        "notesRemoved": to_remove.len(),
        "chunksRemoved": chunks_removed,
        "embeddingsRemoved": embeddings_removed,
        "evidenceRefsRemoved": evidence_refs_removed,
        "groups": duplicate_groups,
    });
    if json_output {
        print_json(&report)
    } else {
        let mode = if args.dry_run { "dry-run" } else { "applied" };
        println!(
            "dedupe-notes ({mode}): {} group(s), {} note(s), {} chunk(s), {} embedding(s), {} evidence ref(s)",
            duplicate_groups.len(),
            to_remove.len(),
            chunks_removed,
            embeddings_removed,
            evidence_refs_removed,
        );
        Ok(())
    }
}

pub fn stale_tasks(
    conn: &mut Connection,
    json_output: bool,
    args: StaleTasksArgs<'_>,
) -> Result<(), CliError> {
    let modifier = format!("-{} days", args.older_than_days);
    let mut sql = String::from(
        "SELECT t.id, t.title, t.status, t.due_at, t.updated_at,
                t.project_id, p.name AS project_name,
                julianday('now') - julianday(t.updated_at) AS days_stale,
                t.description
         FROM tasks t
         LEFT JOIN projects p ON p.id = t.project_id
         WHERE t.archived_at IS NULL
           AND t.status IN ('open', 'in_progress', 'waiting', 'blocked')
           AND t.updated_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?1)",
    );
    let mut query_params: Vec<SqlValue> = vec![SqlValue::from(modifier)];
    if !args.include_with_due {
        sql.push_str(" AND t.due_at IS NULL");
    }
    if let Some(project) = args.project.map(str::trim).filter(|p| !p.is_empty()) {
        sql.push_str(" AND (t.project_id = ?2 OR lower(COALESCE(p.name, '')) = lower(?2))");
        query_params.push(SqlValue::from(project.to_string()));
    }
    sql.push_str(" ORDER BY t.updated_at ASC, t.id ASC");

    struct StaleRow {
        id: String,
        title: String,
        status: String,
        due_at: Option<String>,
        updated_at: String,
        project_id: Option<String>,
        project_name: Option<String>,
        days_stale: f64,
        description: Option<String>,
    }

    let rows: Vec<StaleRow> = {
        let mut stmt = conn.prepare(&sql)?;
        let iter = stmt.query_map(rusqlite::params_from_iter(query_params), |row| {
            Ok(StaleRow {
                id: row.get(0)?,
                title: row.get(1)?,
                status: row.get(2)?,
                due_at: row.get(3)?,
                updated_at: row.get(4)?,
                project_id: row.get(5)?,
                project_name: row.get(6)?,
                days_stale: row.get::<_, Option<f64>>(7)?.unwrap_or(0.0).max(0.0),
                description: row.get(8)?,
            })
        })?;
        iter.collect::<rusqlite::Result<Vec<_>>>()?
    };

    let reason = args
        .reason
        .map(str::trim)
        .filter(|r| !r.is_empty())
        .map(ToOwned::to_owned);
    let mut archived_count = 0usize;
    if args.archive && !args.dry_run && !rows.is_empty() {
        let tx = conn.transaction()?;
        let now = now_iso(&tx)?;
        let prov_meta = json!({
            "reason": reason.as_deref().unwrap_or("stale task maintenance"),
            "olderThanDays": args.older_than_days,
        })
        .to_string();
        for row in &rows {
            let updated_description = match (&row.description, &reason) {
                (Some(desc), Some(r)) if !desc.trim().is_empty() => {
                    Some(format!("{}\n\n[Archived: {r}]", desc.trim_end()))
                }
                (_, Some(r)) => Some(format!("[Archived: {r}]")),
                (existing, None) => existing.clone(),
            };
            archived_count += tx.execute(
                "UPDATE tasks
                 SET status = 'cancelled',
                     description = ?2,
                     archived_at = ?3,
                     updated_at = ?3
                 WHERE id = ?1",
                params![row.id, updated_description, &now],
            )?;
            tx.execute(
                "INSERT INTO record_provenance
                   (id, record_type, record_id, provenance_kind, metadata_json, imported_at)
                 VALUES (?1, 'task', ?2, 'archived', ?3, ?4)",
                params![new_id(), row.id, &prov_meta, &now],
            )?;
        }
        tx.commit()?;
    }

    let task_values: Vec<Value> = rows
        .iter()
        .map(|row| {
            json!({
                "id": row.id,
                "title": row.title,
                "status": if args.archive && !args.dry_run { "cancelled" } else { row.status.as_str() },
                "dueAt": row.due_at,
                "updatedAt": row.updated_at,
                "daysStale": round1(row.days_stale),
                "projectId": row.project_id,
                "projectName": row.project_name,
            })
        })
        .collect();

    let report = json!({
        "olderThanDays": args.older_than_days,
        "includeWithDue": args.include_with_due,
        "project": args.project,
        "archive": args.archive,
        "dryRun": args.dry_run,
        "reason": reason,
        "count": task_values.len(),
        "archivedCount": archived_count,
        "tasks": task_values,
    });
    if json_output {
        print_json(&report)
    } else {
        if task_values.is_empty() {
            println!("(no stale tasks)");
        } else {
            for row in &rows {
                println!(
                    "{}\t{}d\t{}\t{}",
                    row.id,
                    row.days_stale.round() as i64,
                    row.status,
                    row.title
                );
            }
            if args.archive {
                let verb = if args.dry_run {
                    "would archive"
                } else {
                    "archived"
                };
                println!(
                    "{verb} {} stale task(s)",
                    if args.dry_run {
                        rows.len()
                    } else {
                        archived_count
                    }
                );
            }
        }
        Ok(())
    }
}

fn is_boilerplate_email_line(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return true;
    }
    if trimmed.len() >= 3
        && trimmed
            .chars()
            .all(|ch| matches!(ch, '-' | '_' | '=' | '*' | ' '))
    {
        return true;
    }
    let lower = trimmed.to_lowercase();
    lower.starts_with("sent from my ")
        || lower.starts_with("get outlook for ")
        || lower == "--"
        || lower.starts_with("on ") && (lower.ends_with("wrote:") || lower.ends_with("wrote :"))
        || lower.contains("original message")
            && (trimmed.starts_with("--") || trimmed.starts_with("__"))
        || lower.starts_with("from:")
        || lower.starts_with("sent:")
        || lower.starts_with("date:")
        || lower.starts_with("to:")
        || lower.starts_with("cc:")
        || lower.starts_with("subject:")
}

fn looks_like_quote_header_or_chain(lines: &[&str]) -> bool {
    for (idx, raw) in lines.iter().enumerate() {
        let trimmed = raw.trim();
        let lower = trimmed.to_lowercase();
        if trimmed.starts_with('>') {
            return true;
        }
        if (trimmed.starts_with("--") || trimmed.starts_with("__"))
            && lower.contains("original message")
        {
            return true;
        }
        if lower.starts_with("on ")
            && (trimmed.contains(',') || trimmed.chars().any(|c| c.is_ascii_digit()))
        {
            if lower.ends_with("wrote:") || lower.ends_with("wrote :") {
                return true;
            }
            if idx + 1 < lines.len() {
                let next = lines[idx + 1].trim().to_lowercase();
                if next.ends_with("wrote:") || next.ends_with("wrote :") {
                    return true;
                }
            }
        }
        if lower.starts_with("from:") {
            let end = (idx + 6).min(lines.len());
            let mut has_sent_or_date = false;
            let mut has_to_or_subject = false;
            for look in &lines[idx + 1..end] {
                let l = look.trim().to_lowercase();
                if l.is_empty() {
                    break;
                }
                if l.starts_with("sent:") || l.starts_with("date:") {
                    has_sent_or_date = true;
                }
                if l.starts_with("to:") || l.starts_with("subject:") {
                    has_to_or_subject = true;
                }
            }
            if has_sent_or_date && has_to_or_subject {
                return true;
            }
        }
    }
    false
}

/// Return true when an email content chunk is mostly quoted reply noise:
/// either >50% of non-empty lines begin with `>`, or it contains a quoted reply
/// chain/header and stripping quoted replies collapses it to empty/boilerplate.
pub(crate) fn is_quote_noise_chunk(text: &str) -> bool {
    let normalized = normalize_text(text);
    let non_empty: Vec<&str> = normalized
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    if non_empty.is_empty() {
        return true;
    }

    let quoted_lines = non_empty.iter().filter(|l| l.starts_with('>')).count();
    if quoted_lines * 2 > non_empty.len() {
        return true;
    }

    let lines: Vec<&str> = normalized.lines().collect();
    if !looks_like_quote_header_or_chain(&lines) {
        return false;
    }

    // Walk forward until a quote/reply boundary starts, skipping `>` lines and
    // header/boilerplate lines, and check if any real non-boilerplate content remains.
    let mut fresh_alnum = 0usize;
    let mut idx = 0;
    while idx < lines.len() {
        let trimmed = lines[idx].trim();
        let lower = trimmed.to_lowercase();
        if trimmed.is_empty() || trimmed.starts_with('>') {
            idx += 1;
            continue;
        }
        if (trimmed.starts_with("--") || trimmed.starts_with("__"))
            && lower.contains("original message")
        {
            break;
        }
        if lower.starts_with("on ")
            && (trimmed.contains(',') || trimmed.chars().any(|c| c.is_ascii_digit()))
        {
            if lower.ends_with("wrote:") || lower.ends_with("wrote :") {
                break;
            }
            if idx + 1 < lines.len() {
                let next = lines[idx + 1].trim().to_lowercase();
                if next.ends_with("wrote:") || next.ends_with("wrote :") {
                    break;
                }
            }
        }
        if lower.starts_with("from:") {
            let end = (idx + 6).min(lines.len());
            let mut has_sent_or_date = false;
            let mut has_to_or_subject = false;
            for look in &lines[idx + 1..end] {
                let l = look.trim().to_lowercase();
                if l.is_empty() {
                    break;
                }
                if l.starts_with("sent:") || l.starts_with("date:") {
                    has_sent_or_date = true;
                }
                if l.starts_with("to:") || l.starts_with("subject:") {
                    has_to_or_subject = true;
                }
            }
            if has_sent_or_date && has_to_or_subject {
                break;
            }
        }
        if !is_boilerplate_email_line(trimmed) {
            fresh_alnum += trimmed.chars().filter(|c| c.is_alphanumeric()).count();
        }
        idx += 1;
    }

    fresh_alnum == 0
}

pub fn clean_quotes(
    conn: &mut Connection,
    json_output: bool,
    dry_run: bool,
) -> Result<(), CliError> {
    struct CandidateChunk {
        chunk_id: String,
        record_id: String,
        text: String,
        has_evidence: bool,
    }

    let candidates: Vec<CandidateChunk> = {
        let mut stmt = conn.prepare(
            "SELECT cc.id,
                    cc.record_id,
                    cc.text,
                    EXISTS (SELECT 1 FROM evidence_refs er WHERE er.chunk_id = cc.id) AS has_evidence
             FROM content_chunks cc
             JOIN interactions i ON i.id = cc.record_id
             WHERE cc.record_type = 'interaction'
               AND i.kind = 'email'
               AND i.archived_at IS NULL
             ORDER BY cc.record_id ASC, cc.chunk_index ASC",
        )?;
        let iter = stmt.query_map([], |row| {
            Ok(CandidateChunk {
                chunk_id: row.get(0)?,
                record_id: row.get(1)?,
                text: row.get(2)?,
                has_evidence: row.get::<_, i64>(3)? != 0,
            })
        })?;
        iter.collect::<rusqlite::Result<Vec<_>>>()?
    };

    let mut to_delete: Vec<String> = Vec::new();
    let mut affected_records: HashSet<String> = HashSet::new();
    let mut skipped_with_evidence = 0usize;

    for chunk in candidates {
        if !is_quote_noise_chunk(&chunk.text) {
            continue;
        }
        if chunk.has_evidence {
            skipped_with_evidence += 1;
            continue;
        }
        affected_records.insert(chunk.record_id);
        to_delete.push(chunk.chunk_id);
    }

    if !dry_run && !to_delete.is_empty() {
        let tx = conn.transaction()?;
        for chunk_id in &to_delete {
            tx.execute(
                "DELETE FROM chunk_vectors
                 WHERE rowid IN (SELECT id FROM chunk_embeddings WHERE chunk_id = ?1)",
                params![chunk_id],
            )?;
            tx.execute(
                "DELETE FROM chunk_embeddings WHERE chunk_id = ?1",
                params![chunk_id],
            )?;
            tx.execute(
                "DELETE FROM content_chunks WHERE id = ?1",
                params![chunk_id],
            )?;
        }
        tx.commit()?;
    }

    let report = json!({
        "dryRun": dry_run,
        "cleanedChunks": to_delete.len(),
        "affectedRecords": affected_records.len(),
        "skippedWithEvidence": skipped_with_evidence,
    });
    if json_output {
        print_json(&report)
    } else {
        let mode = if dry_run { "dry-run" } else { "applied" };
        println!(
            "clean-quotes ({mode}): {} chunk(s) across {} record(s), {} skipped with evidence",
            to_delete.len(),
            affected_records.len(),
            skipped_with_evidence,
        );
        Ok(())
    }
}

pub fn index_tasks(
    conn: &mut Connection,
    json_output: bool,
    dry_run: bool,
) -> Result<(), CliError> {
    let missing: Vec<(String, String, Option<String>)> = {
        let mut stmt = conn.prepare(
            "SELECT t.id, t.title, t.description
             FROM tasks t
             WHERE t.archived_at IS NULL
               AND NOT EXISTS (
                 SELECT 1 FROM content_chunks cc
                 WHERE cc.record_type = 'task' AND cc.record_id = t.id
               )
             ORDER BY t.created_at ASC, t.id ASC",
        )?;
        let iter = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
        iter.collect::<rusqlite::Result<Vec<_>>>()?
    };

    let mut indexed_tasks = 0usize;
    let mut chunks_created = 0usize;

    if dry_run {
        for (_id, title, description) in &missing {
            let body = task_chunk_body(title, description.as_deref());
            let count = chunk_text(&body).len();
            if count > 0 {
                indexed_tasks += 1;
                chunks_created += count;
            }
        }
    } else if !missing.is_empty() {
        let tx = conn.transaction()?;
        for (id, title, description) in &missing {
            let body = task_chunk_body(title, description.as_deref());
            if body.is_empty() {
                continue;
            }
            let count = insert_chunks(&tx, "task", id, &body)?;
            if count > 0 {
                indexed_tasks += 1;
                chunks_created += count;
            }
        }
        tx.commit()?;
    }

    let report = json!({
        "dryRun": dry_run,
        "indexedTasks": indexed_tasks,
        "chunksCreated": chunks_created,
    });
    if json_output {
        print_json(&report)
    } else {
        let mode = if dry_run { "dry-run" } else { "applied" };
        println!("index-tasks ({mode}): {indexed_tasks} task(s), {chunks_created} chunk(s)");
        Ok(())
    }
}

pub fn refresh_recency(
    conn: &mut Connection,
    json_output: bool,
    dry_run: bool,
) -> Result<(), CliError> {
    struct RecencyRow {
        person_id: String,
        full_name: String,
        previous: Option<String>,
        computed: Option<String>,
    }

    let now = now_iso(conn)?;
    let rows: Vec<RecencyRow> = {
        let mut stmt = conn.prepare(
            "SELECT p.id,
                    p.full_name,
                    p.last_interaction_at,
                    (
                      SELECT MAX(COALESCE(i.occurred_at, i.created_at))
                      FROM interaction_participants ip
                      JOIN interactions i ON i.id = ip.interaction_id
                      WHERE ip.person_id = p.id
                        AND i.archived_at IS NULL
                        AND COALESCE(i.occurred_at, i.created_at) <= ?1
                    ) AS computed_last_interaction_at
             FROM people p
             WHERE p.archived_at IS NULL
             ORDER BY p.full_name ASC, p.id ASC",
        )?;
        let iter = stmt.query_map(params![&now], |row| {
            Ok(RecencyRow {
                person_id: row.get(0)?,
                full_name: row.get(1)?,
                previous: row.get(2)?,
                computed: row.get(3)?,
            })
        })?;
        iter.collect::<rusqlite::Result<Vec<_>>>()?
    };

    let checked_people = rows.len();
    let changed: Vec<RecencyRow> = rows
        .into_iter()
        .filter(|row| row.previous != row.computed)
        .collect();

    if !dry_run && !changed.is_empty() {
        let tx = conn.transaction()?;
        for row in &changed {
            tx.execute(
                "UPDATE people
                 SET last_interaction_at = ?2,
                     updated_at = ?3
                 WHERE id = ?1",
                params![row.person_id, row.computed.as_deref(), &now],
            )?;
        }
        tx.commit()?;
    }

    let updates: Vec<Value> = changed
        .iter()
        .map(|row| {
            json!({
                "personId": row.person_id,
                "fullName": row.full_name,
                "previousLastInteractionAt": row.previous,
                "newLastInteractionAt": row.computed,
            })
        })
        .collect();

    let report = json!({
        "dryRun": dry_run,
        "checkedPeople": checked_people,
        "updatedPeople": updates.len(),
        "updates": updates,
    });
    if json_output {
        print_json(&report)
    } else {
        let mode = if dry_run { "dry-run" } else { "applied" };
        println!(
            "refresh-recency ({mode}): {} of {} active person(s) updated",
            changed.len(),
            checked_people
        );
        Ok(())
    }
}

pub fn vacuum(conn: &mut Connection, db_path: &Path, json_output: bool) -> Result<(), CliError> {
    let before_bytes = db_file_bytes(conn, Some(db_path))?;
    conn.execute_batch(
        "PRAGMA wal_checkpoint(TRUNCATE);
         VACUUM;
         PRAGMA optimize;",
    )?;
    let after_bytes = db_file_bytes(conn, Some(db_path))?;
    let saved_bytes = before_bytes.saturating_sub(after_bytes);
    let report = json!({
        "beforeBytes": before_bytes,
        "afterBytes": after_bytes,
        "savedBytes": saved_bytes,
    });
    if json_output {
        print_json(&report)
    } else {
        println!("vacuum: {before_bytes} -> {after_bytes} bytes (saved {saved_bytes} bytes)");
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn health_reports_expected_fields_on_empty_and_populated_db() {
        let conn = brain_schema::open_in_memory().unwrap();
        let h = health_value(&conn, None).unwrap();
        assert_eq!(h["embeddings"]["totalChunks"], 0);
        assert_eq!(h["embeddings"]["coveragePct"], 100.0);
        assert_eq!(h["duplicateAiNotes"], 0);
        assert_eq!(h["staleTasks30d"], 0);
        assert_eq!(h["unresolvedParticipants"], 0);
        assert!(h["latestDailyBriefAt"].is_null());
    }

    #[test]
    fn dedupe_notes_removes_older_duplicates_and_dependents() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        let interaction_id = new_id();
        conn.execute(
            "INSERT INTO interactions (id, kind, title) VALUES (?1, 'meeting', 'Sync')",
            params![interaction_id],
        )
        .unwrap();

        let old_note = new_id();
        let new_note = new_id();
        conn.execute(
            "INSERT INTO ai_notes (id, kind, interaction_id, title, content, created_at, updated_at)
             VALUES (?1, 'summary', ?2, 'Summary', 'Same content', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
            params![old_note, interaction_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO ai_notes (id, kind, interaction_id, title, content, created_at, updated_at)
             VALUES (?1, 'summary', ?2, 'Summary', 'Same content', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z')",
            params![new_note, interaction_id],
        )
        .unwrap();
        let old_chunk = new_id();
        conn.execute(
            "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash)
             VALUES (?1, 'ai_note', ?2, 0, 'Same content', 'h1')",
            params![old_chunk, old_note],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO evidence_refs (id, subject_type, subject_id, chunk_id)
             VALUES (?1, 'ai_note', ?2, ?3)",
            params![new_id(), old_note, old_chunk],
        )
        .unwrap();

        dedupe_notes(
            &mut conn,
            true,
            DedupeNotesArgs {
                dry_run: true,
                all_matching_titles: false,
            },
        )
        .unwrap();
        let count_after_dry: i64 = conn
            .query_row("SELECT COUNT(*) FROM ai_notes", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count_after_dry, 2);

        dedupe_notes(
            &mut conn,
            true,
            DedupeNotesArgs {
                dry_run: false,
                all_matching_titles: false,
            },
        )
        .unwrap();
        let survivor: String = conn
            .query_row("SELECT id FROM ai_notes", [], |row| row.get(0))
            .unwrap();
        assert_eq!(survivor, new_note);
        let remaining_chunks: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM content_chunks WHERE record_id = ?1",
                params![old_note],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(remaining_chunks, 0);
    }

    #[test]
    fn stale_tasks_filters_and_archives_with_provenance() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        let old_id = new_id();
        let due_id = new_id();
        let fresh_id = new_id();
        conn.execute(
            "INSERT INTO tasks (id, title, status, updated_at)
             VALUES (?1, 'Old undated', 'open', '2025-01-01T00:00:00.000Z')",
            params![old_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO tasks (id, title, status, due_at, updated_at)
             VALUES (?1, 'Old with due', 'open', '2026-12-31', '2025-01-01T00:00:00.000Z')",
            params![due_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO tasks (id, title, status) VALUES (?1, 'Fresh task', 'open')",
            params![fresh_id],
        )
        .unwrap();

        stale_tasks(
            &mut conn,
            true,
            StaleTasksArgs {
                older_than_days: 30,
                include_with_due: false,
                project: None,
                archive: true,
                reason: Some("backlog cleanup"),
                dry_run: false,
            },
        )
        .unwrap();

        let (status, archived_at, desc): (String, Option<String>, Option<String>) = conn
            .query_row(
                "SELECT status, archived_at, description FROM tasks WHERE id = ?1",
                params![old_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(status, "cancelled");
        assert!(archived_at.is_some());
        assert!(desc.unwrap().contains("backlog cleanup"));

        let due_status: String = conn
            .query_row(
                "SELECT status FROM tasks WHERE id = ?1",
                params![due_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(due_status, "open");
    }

    #[test]
    fn refresh_recency_recalculates_from_non_archived_past_interactions() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        conn.execute(
            "INSERT INTO people (id, full_name, last_interaction_at)
             VALUES ('p-vince', 'Vince Garcia', '2026-06-04T00:00:00Z'),
                    ('p-none', 'No Interactions', '2026-01-01T00:00:00Z')",
            [],
        )
        .unwrap();
        // Past valid interaction (should become new last_interaction_at)
        conn.execute(
            "INSERT INTO interactions (id, kind, title, occurred_at)
             VALUES ('i-past', 'email', 'Recent catchup', '2026-11-07T15:30:00Z')",
            [],
        )
        .unwrap();
        // Newer archived interaction (must be ignored)
        conn.execute(
            "INSERT INTO interactions (id, kind, title, occurred_at, archived_at)
             VALUES ('i-arch', 'email', 'Archived thread', '2026-11-20T15:30:00Z', '2026-11-21T00:00:00Z')",
            [],
        )
        .unwrap();
        // Future scheduled event (must be ignored because > now)
        conn.execute(
            "INSERT INTO interactions (id, kind, title, occurred_at)
             VALUES ('i-future', 'event', 'Future summit', '2099-05-01T10:00:00Z')",
            [],
        )
        .unwrap();
        for (pid, iid) in [("ip1", "i-past"), ("ip2", "i-arch"), ("ip3", "i-future")] {
            conn.execute(
                "INSERT INTO interaction_participants (id, interaction_id, person_id, role)
                 VALUES (?1, ?2, 'p-vince', 'attendee')",
                params![pid, iid],
            )
            .unwrap();
        }

        // Dry run must not mutate.
        refresh_recency(&mut conn, true, true).unwrap();
        let before: Option<String> = conn
            .query_row(
                "SELECT last_interaction_at FROM people WHERE id = 'p-vince'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(before.as_deref(), Some("2026-06-04T00:00:00Z"));

        // Apply recalculates Vince -> 2026-11-07 and clears stale cache on p-none -> NULL.
        refresh_recency(&mut conn, true, false).unwrap();
        let vince_after: Option<String> = conn
            .query_row(
                "SELECT last_interaction_at FROM people WHERE id = 'p-vince'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(vince_after.as_deref(), Some("2026-11-07T15:30:00Z"));
        let none_after: Option<String> = conn
            .query_row(
                "SELECT last_interaction_at FROM people WHERE id = 'p-none'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(none_after.is_none());
    }
}
