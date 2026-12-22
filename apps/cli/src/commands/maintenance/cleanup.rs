//! Database hygiene and compaction commands:
//! - `brain maintenance dedupe-notes`
//! - `brain maintenance clean-quotes`
//! - `brain maintenance refresh-recency`
//! - `brain maintenance vacuum`

use std::collections::{BTreeMap, HashSet};
use std::path::Path;

use rusqlite::{params, Connection};
use serde_json::{json, Value};

use super::db_file_bytes;
use crate::commands::add::{
    delete_chunks_by_ids, delete_record_chunks_and_vectors, merge_ai_note_references,
};
use crate::commands::{compute_last_interaction_at, now_iso};
use crate::error::CliError;
use crate::output::print_json;
use crate::text::{is_quote_boundary, normalize_text};

pub struct DedupeNotesArgs {
    pub dry_run: bool,
    pub all_matching_titles: bool,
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

/// Deduplicate `ai_notes` sharing subject/kind/title (and normalized content
/// unless `--all-matching-titles` is set), keeping the newest row. Citations, tags,
/// and links move to it; the older rows go with their chunks, embeddings, and
/// vectors. An older note is left in place when another record cites text the kept
/// note does not have. `--dry-run` runs the same steps and rolls them back.
pub fn dedupe_notes(
    conn: &mut Connection,
    json_output: bool,
    args: DedupeNotesArgs,
) -> Result<(), CliError> {
    let tx = conn.transaction()?;
    let rows: Vec<NoteRow> = {
        let mut stmt = tx.prepare(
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
        let title_key = row.title.as_deref().unwrap_or("").trim().to_string();
        // Untitled notes have no title to match on, so they always compare content.
        let content_key = if args.all_matching_titles && !title_key.is_empty() {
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
            title_key,
            content_key,
        );
        groups.entry(key).or_default().push(row);
    }

    let mut duplicate_groups: Vec<Value> = Vec::new();
    let mut notes_removed = 0usize;
    let mut notes_kept_for_citations = 0usize;
    let mut chunks_removed = 0usize;
    let mut embeddings_removed = 0usize;
    let mut evidence_refs_moved = 0usize;
    let mut evidence_refs_removed = 0usize;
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
        let mut drop_ids: Vec<&str> = Vec::new();
        for duplicate in &members[1..] {
            let Some(references) = merge_ai_note_references(&tx, &duplicate.id, &keep.id)? else {
                notes_kept_for_citations += 1;
                continue;
            };
            evidence_refs_moved += references.evidence_refs_moved;
            evidence_refs_removed += references.evidence_refs_removed;
            let (embeddings, chunks) =
                delete_record_chunks_and_vectors(&tx, "ai_note", &duplicate.id, false)?;
            embeddings_removed += embeddings;
            chunks_removed += chunks;
            notes_removed +=
                tx.execute("DELETE FROM ai_notes WHERE id = ?1", params![duplicate.id])?;
            drop_ids.push(&duplicate.id);
        }
        if drop_ids.is_empty() {
            continue;
        }
        duplicate_groups.push(json!({
            "kind": keep.kind,
            "title": keep.title,
            "keepId": keep.id,
            "removeIds": drop_ids,
            "duplicateCount": drop_ids.len(),
        }));
    }
    if args.dry_run {
        tx.rollback()?;
    } else {
        tx.commit()?;
    }

    let report = json!({
        "dryRun": args.dry_run,
        "allMatchingTitles": args.all_matching_titles,
        "duplicateGroups": duplicate_groups.len(),
        "notesRemoved": notes_removed,
        "notesKeptForCitations": notes_kept_for_citations,
        "chunksRemoved": chunks_removed,
        "embeddingsRemoved": embeddings_removed,
        "evidenceRefsMoved": evidence_refs_moved,
        "evidenceRefsRemoved": evidence_refs_removed,
        "groups": duplicate_groups,
    });
    if json_output {
        print_json(&report)
    } else {
        let mode = if args.dry_run { "dry-run" } else { "applied" };
        println!(
            "dedupe-notes ({mode}): {} group(s), {} note(s), {} chunk(s), {} embedding(s), {} evidence ref(s) moved, {} removed, {} note(s) kept for citations",
            duplicate_groups.len(),
            notes_removed,
            chunks_removed,
            embeddings_removed,
            evidence_refs_moved,
            evidence_refs_removed,
            notes_kept_for_citations,
        );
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
    lines
        .iter()
        .enumerate()
        .any(|(idx, raw)| raw.trim().starts_with('>') || is_quote_boundary(lines, idx))
}

/// Return true when an email content chunk is only quoted reply noise: it contains
/// `>` lines or a quoted reply chain/header, and nothing but boilerplate precedes
/// it. A short reply above a long quote is content, however lopsided the ratio.
fn is_quote_noise_chunk(text: &str) -> bool {
    let normalized = normalize_text(text);
    if normalized.is_empty() {
        return true;
    }

    let lines: Vec<&str> = normalized.lines().collect();
    if !looks_like_quote_header_or_chain(&lines) {
        return false;
    }

    // Walk forward until a quote/reply boundary starts, skipping `>` lines and
    // header/boilerplate lines, and check if any real non-boilerplate content remains.
    let mut fresh_alnum = 0usize;
    for (idx, raw) in lines.iter().enumerate() {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.starts_with('>') {
            continue;
        }
        if is_quote_boundary(&lines, idx) {
            break;
        }
        if !is_boilerplate_email_line(trimmed) {
            fresh_alnum += trimmed.chars().filter(|c| c.is_alphanumeric()).count();
        }
    }

    fresh_alnum == 0
}

/// Delete email `content_chunks` (and their embeddings/vectors) that consist
/// solely of quoted reply noise, skipping any chunk cited by `evidence_refs`.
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
        delete_chunks_by_ids(&tx, &to_delete)?;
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

/// Recompute `people.last_interaction_at` for all active people from
/// non-archived interactions occurring on or before now.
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
    let people: Vec<(String, String, Option<String>)> = {
        let mut stmt = conn.prepare(
            "SELECT p.id, p.full_name, p.last_interaction_at
             FROM people p
             WHERE p.archived_at IS NULL
             ORDER BY p.full_name ASC, p.id ASC",
        )?;
        let iter = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
        iter.collect::<rusqlite::Result<Vec<_>>>()?
    };

    let mut rows = Vec::with_capacity(people.len());
    for (person_id, full_name, previous) in people {
        let computed = compute_last_interaction_at(conn, &person_id)?;
        rows.push(RecencyRow {
            person_id,
            full_name,
            previous,
            computed,
        });
    }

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

/// Compact the database and truncate the WAL file **after** `VACUUM` so WAL
/// mode does not leave a full compacted copy stranded in `brain.sqlite-wal`.
fn vacuum_value(conn: &mut Connection, db_path: &Path) -> Result<Value, CliError> {
    let before_bytes = db_file_bytes(conn, Some(db_path))?;
    // Run VACUUM first, then truncate-checkpoint the WAL that VACUUM wrote,
    // run PRAGMA optimize against the clean DB, and run a final truncate
    // checkpoint in case PRAGMA optimize updated sqlite_stat1.
    conn.execute_batch(
        "VACUUM;
         PRAGMA wal_checkpoint(TRUNCATE);
         PRAGMA optimize;
         PRAGMA wal_checkpoint(TRUNCATE);",
    )?;
    let after_bytes = db_file_bytes(conn, Some(db_path))?;
    let saved_bytes = before_bytes.saturating_sub(after_bytes);
    Ok(json!({
        "beforeBytes": before_bytes,
        "afterBytes": after_bytes,
        "savedBytes": saved_bytes,
    }))
}

/// CLI entrypoint for `brain maintenance vacuum`.
pub fn vacuum(conn: &mut Connection, db_path: &Path, json_output: bool) -> Result<(), CliError> {
    let report = vacuum_value(conn, db_path)?;
    if json_output {
        print_json(&report)
    } else {
        println!(
            "vacuum: {} -> {} bytes (saved {} bytes)",
            report["beforeBytes"].as_u64().unwrap_or(0),
            report["afterBytes"].as_u64().unwrap_or(0),
            report["savedBytes"].as_u64().unwrap_or(0),
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::maintenance::sidecar_path;
    use crate::id::new_id;
    use tempfile::TempDir;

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

    #[test]
    fn vacuum_reclaims_space_and_truncates_wal_after_compaction() {
        let dir = TempDir::new().unwrap();
        let db_path = dir.path().join("brain.sqlite");
        let mut conn = brain_schema::open_and_migrate(&db_path).unwrap();

        let journal_mode: String = conn
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .unwrap();
        assert_eq!(journal_mode.to_lowercase(), "wal");

        // Write a sizable batch of interactions and checkpoint them into the
        // main database file, then delete them so free pages accumulate.
        let payload = "x".repeat(4096);
        {
            let tx = conn.transaction().unwrap();
            for i in 0..200 {
                tx.execute(
                    "INSERT INTO interactions (id, kind, title, body_text)
                     VALUES (?1, 'note', ?2, ?3)",
                    params![format!("i-{i}"), format!("Bulk note {i}"), &payload],
                )
                .unwrap();
            }
            tx.commit().unwrap();
        }
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
            .unwrap();
        conn.execute("DELETE FROM interactions WHERE id LIKE 'i-%'", [])
            .unwrap();
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
            .unwrap();

        let report = vacuum_value(&mut conn, &db_path).unwrap();
        let before_bytes = report["beforeBytes"].as_u64().unwrap();
        let after_bytes = report["afterBytes"].as_u64().unwrap();
        let saved_bytes = report["savedBytes"].as_u64().unwrap();

        assert!(
            after_bytes <= before_bytes,
            "expected afterBytes ({after_bytes}) <= beforeBytes ({before_bytes})"
        );
        assert!(
            saved_bytes > 0,
            "expected vacuum to reclaim deleted rows (before={before_bytes}, after={after_bytes})"
        );
        assert_eq!(saved_bytes, before_bytes - after_bytes);

        let wal_path = sidecar_path(&db_path, "-wal");
        let wal_len = std::fs::metadata(&wal_path).map(|m| m.len()).unwrap_or(0);
        assert_eq!(
            wal_len, 0,
            "expected post-vacuum WAL file to be 0 bytes or absent, got {wal_len}"
        );

        // Re-running vacuum on an already-compacted WAL DB must never strand a
        // duplicate copy in `-wal` or report inflated `afterBytes`.
        let second = vacuum_value(&mut conn, &db_path).unwrap();
        assert!(
            second["afterBytes"].as_u64().unwrap() <= second["beforeBytes"].as_u64().unwrap(),
            "expected second vacuum afterBytes <= beforeBytes: {second}"
        );
        let wal_len_after_second = std::fs::metadata(&wal_path).map(|m| m.len()).unwrap_or(0);
        assert_eq!(
            wal_len_after_second, 0,
            "expected WAL file to remain 0 bytes after second vacuum, got {wal_len_after_second}"
        );
    }

    #[test]
    fn matching_titles_mode_still_compares_untitled_notes_by_content() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        conn.execute_batch(
            "INSERT INTO interactions (id, title) VALUES ('i', 'Sync');
             INSERT INTO ai_notes (id, interaction_id, title, content, updated_at) VALUES
               ('u1', 'i', NULL, 'Alpha', '2026-01-01'),
               ('u2', 'i', ' ', 'Beta', '2026-01-02'),
               ('u3', 'i', NULL, 'Beta', '2026-01-03'),
               ('t1', 'i', 'Summary', 'Alpha', '2026-01-01'),
               ('t2', 'i', 'Summary', 'Beta', '2026-01-02');",
        )
        .unwrap();
        dedupe_notes(
            &mut conn,
            true,
            DedupeNotesArgs {
                dry_run: false,
                all_matching_titles: true,
            },
        )
        .unwrap();
        let mut stmt = conn.prepare("SELECT id FROM ai_notes ORDER BY id").unwrap();
        let left: Vec<String> = stmt
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(left, ["t2", "u1", "u3"]);
    }
}
