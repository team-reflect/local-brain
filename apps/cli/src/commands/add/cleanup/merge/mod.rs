//! Person merge (`brain merge person`): plan and atomically merge a duplicate
//! person into a canonical target, moving all handles, relations, profile
//! fields, and references while preserving provenance on the archived source.

mod notes;
mod profile;
mod relations;
mod relationships;
#[cfg(test)]
mod tests;

use rusqlite::{params, Connection};
use serde_json::{json, Value};

use super::contacts::{EMAIL, PHONE};
use super::{
    has_current_affiliation, insert_cleanup_provenance, sync_person_current_affiliation,
    CurrentRole, MergePersonArgs,
};
use crate::commands::add::participants::recompute_relationship_intelligence;
use crate::commands::add::refresh_person_chunks;
use crate::commands::now_iso;
use crate::commands::record_ref::require_record;
use crate::error::CliError;
use crate::output::print_json;

pub(crate) use notes::merge_ai_note_references;

use profile::{
    ensure_external_identities_mergeable, fill_person_profile_from_source, insert_merge_provenance,
    merged_notes, move_affiliations, move_external_identities, profile_fields_filled,
    source_provenance_rows,
};
use relations::{
    apply_contact_decisions, classify_contact_moves, contact_stats, move_relation, MoveStats,
    ASSET_LINKS, DOCUMENT_LINKS, EVIDENCE_REFS, MEMORY_LINKS, PARTICIPANTS, PROJECT_LINKS,
    SUGGESTION_LINKS, TAGGINGS, TASK_LINKS,
};
use relationships::{move_person_relationships, PersonRelationshipMergeStats};

#[derive(Debug, Default)]
struct MergePlan {
    emails: MoveStats,
    phones: MoveStats,
    affiliations: MoveStats,
    person_relationships: PersonRelationshipMergeStats,
    participants: MoveStats,
    document_links: MoveStats,
    project_links: MoveStats,
    task_links: MoveStats,
    asset_links: MoveStats,
    memory_links: MoveStats,
    suggestion_links: MoveStats,
    taggings: MoveStats,
    external_identities: MoveStats,
    evidence_refs: MoveStats,
    facts: usize,
    ai_notes: usize,
    source_records: usize,
    source_provenance_rows_preserved: usize,
    profile_fields_filled: usize,
    notes_appended: bool,
    warnings: Vec<String>,
}

impl MergePlan {
    fn json(&self, dry_run: bool, from_person_id: &str, to_person_id: &str) -> Value {
        let mut value = json!({
            "kind": "person_merge",
            "dryRun": dry_run,
            "fromPersonId": from_person_id,
            "toPersonId": to_person_id,
            "emailsMoved": self.emails.moved,
            "emailsMerged": self.emails.merged,
            "phonesMoved": self.phones.moved,
            "phonesMerged": self.phones.merged,
            "affiliationsMoved": self.affiliations.moved,
            "affiliationsMerged": self.affiliations.merged,
            "personRelationshipsMoved": self.person_relationships.moved,
            "personRelationshipsMerged": self.person_relationships.merged,
            "personRelationshipsDropped": self.person_relationships.dropped,
            "participantsRelinked": self.participants.moved,
            "participantsMerged": self.participants.merged,
            "documentLinksMoved": self.document_links.moved,
            "documentLinksMerged": self.document_links.merged,
            "projectLinksMoved": self.project_links.moved,
            "projectLinksMerged": self.project_links.merged,
            "taskLinksMoved": self.task_links.moved,
            "taskLinksMerged": self.task_links.merged,
            "assetLinksMoved": self.asset_links.moved,
            "assetLinksMerged": self.asset_links.merged,
            "memoryLinksMoved": self.memory_links.moved,
            "memoryLinksMerged": self.memory_links.merged,
            "taggingsMoved": self.taggings.moved,
            "taggingsMerged": self.taggings.merged,
            "externalIdentitiesMoved": self.external_identities.moved,
            "externalIdentitiesMerged": self.external_identities.merged,
            "evidenceRefsMoved": self.evidence_refs.moved,
            "evidenceRefsMerged": self.evidence_refs.merged,
            "factsMoved": self.facts,
            "aiNotesMoved": self.ai_notes,
            "sourceRecordRefsMoved": self.source_records,
            // Always 0: provenance rows are deliberately left on the archived
            // source as the record of where its data came from, never moved.
            "provenanceRowsMoved": 0,
            "sourceProvenanceRowsPreserved": self.source_provenance_rows_preserved,
            "profileFieldsFilled": self.profile_fields_filled,
            "notesAppended": self.notes_appended,
            "sourceArchived": !dry_run,
            "warnings": self.warnings,
        });
        // Set separately: one more pair would exceed the `json!` recursion limit.
        value["suggestionLinksMoved"] = json!(self.suggestion_links.moved);
        value["suggestionLinksMerged"] = json!(self.suggestion_links.merged);
        value
    }
}

fn is_self_person(conn: &Connection, person_id: &str) -> Result<bool, CliError> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM people WHERE id = ?1 AND is_self = 1 AND archived_at IS NULL)",
        params![person_id],
        |row| row.get(0),
    )?)
}

fn apply_person_merge(
    conn: &Connection,
    from_person_id: &str,
    to_person_id: &str,
    reason: Option<&str>,
) -> Result<MergePlan, CliError> {
    // Fail before mutating anything if an external identity can't be merged.
    ensure_external_identities_mergeable(conn, from_person_id, to_person_id)?;

    super::contacts::materialize_primary_handles(conn, from_person_id)?;
    super::contacts::materialize_primary_handles(conn, to_person_id)?;

    // A current affiliation defines the whole role. Mixing in a title or department
    // from the other person would describe a different employer, so the loose role
    // columns are only filled when neither person has one.
    let target_had_current = has_current_affiliation(conn, to_person_id)?;
    let fill_current_role = !target_had_current && !has_current_affiliation(conn, from_person_id)?;
    let source_role = CurrentRole::load(conn, from_person_id)?;

    // Snapshot the fields that describe the pre-merge source/target before any
    // mutation, since `fill_person_profile_from_source` and the moves below would
    // otherwise change what these report.
    let profile_fields_filled =
        profile_fields_filled(conn, from_person_id, to_person_id, fill_current_role)?;
    let notes_appended = merged_notes(conn, from_person_id, to_person_id)?.is_some();
    let source_provenance_rows_preserved = source_provenance_rows(conn, from_person_id)?;

    let email_decisions = classify_contact_moves(conn, &EMAIL, from_person_id, to_person_id)?;
    let phone_decisions = classify_contact_moves(conn, &PHONE, from_person_id, to_person_id)?;

    fill_person_profile_from_source(conn, from_person_id, to_person_id, fill_current_role)?;

    apply_contact_decisions(conn, &EMAIL, to_person_id, &email_decisions)?;
    apply_contact_decisions(conn, &PHONE, to_person_id, &phone_decisions)?;
    let (emails, email_warnings) = contact_stats(&email_decisions, EMAIL.noun);
    let (phones, phone_warnings) = contact_stats(&phone_decisions, PHONE.noun);
    let mut warnings = email_warnings;
    warnings.extend(phone_warnings);
    super::contacts::normalize_primary_email(conn, to_person_id)?;
    super::contacts::normalize_primary_phone(conn, to_person_id)?;
    let target_role = CurrentRole::load(conn, to_person_id)?;
    let affiliations = move_affiliations(conn, from_person_id, to_person_id)?;
    if !target_had_current && has_current_affiliation(conn, to_person_id)? {
        // The target takes over the source's current job, title and all.
        target_role.complete_current_affiliation(conn, to_person_id)?;
        sync_person_current_affiliation(conn, to_person_id)?;
        let merged_role = CurrentRole::load(conn, to_person_id)?;
        if let Some(title) = target_role.title_replaced_by(&merged_role) {
            warnings.push(format!(
                "current title '{title}' was replaced by the source's current job"
            ));
        }
    } else {
        // Moving rows resyncs both people, which blanks roles no affiliation backs.
        target_role.restore(conn, to_person_id)?;
    }
    source_role.restore(conn, from_person_id)?;
    let person_relationships = move_person_relationships(conn, from_person_id, to_person_id)?;
    let participants = move_relation(conn, &PARTICIPANTS, from_person_id, to_person_id)?;
    let document_links = move_relation(conn, &DOCUMENT_LINKS, from_person_id, to_person_id)?;
    let project_links = move_relation(conn, &PROJECT_LINKS, from_person_id, to_person_id)?;
    let task_links = move_relation(conn, &TASK_LINKS, from_person_id, to_person_id)?;
    let asset_links = move_relation(conn, &ASSET_LINKS, from_person_id, to_person_id)?;
    let memory_links = move_relation(conn, &MEMORY_LINKS, from_person_id, to_person_id)?;
    let suggestion_links = move_relation(conn, &SUGGESTION_LINKS, from_person_id, to_person_id)?;
    let taggings = move_relation(conn, &TAGGINGS, from_person_id, to_person_id)?;
    let external_identities = move_external_identities(conn, from_person_id, to_person_id)?;

    recompute_relationship_intelligence(conn, to_person_id)?;
    recompute_relationship_intelligence(conn, from_person_id)?;

    let evidence_refs = move_relation(conn, &EVIDENCE_REFS, from_person_id, to_person_id)?;
    let facts = conn.execute(
        "UPDATE extracted_facts
         SET subject_id = ?2,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE subject_type = 'person' AND subject_id = ?1",
        params![from_person_id, to_person_id],
    )?;
    let ai_notes = conn.execute(
        "UPDATE ai_notes
         SET subject_id = ?2,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE subject_type = 'person' AND subject_id = ?1",
        params![from_person_id, to_person_id],
    )?;
    let source_facts = conn.execute(
        "UPDATE extracted_facts
         SET source_record_id = ?2,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE source_record_type = 'person' AND source_record_id = ?1",
        params![from_person_id, to_person_id],
    )?;
    let source_tasks = conn.execute(
        "UPDATE tasks
         SET source_record_id = ?2,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE source_record_type = 'person' AND source_record_id = ?1",
        params![from_person_id, to_person_id],
    )?;
    let source_chunks = conn.execute(
        "UPDATE content_chunks
         SET source_record_id = ?2
         WHERE source_record_type = 'person' AND source_record_id = ?1",
        params![from_person_id, to_person_id],
    )?;
    let source_records = source_facts + source_tasks + source_chunks;
    refresh_person_chunks(conn, to_person_id)?;
    let now = now_iso(conn)?;
    conn.execute(
        "UPDATE people
         SET archived_at = COALESCE(archived_at, ?2),
             updated_at = ?2
         WHERE id = ?1",
        params![from_person_id, now],
    )?;
    insert_merge_provenance(conn, from_person_id, to_person_id, reason)?;
    insert_cleanup_provenance(conn, "person", from_person_id, "archived", reason)?;

    Ok(MergePlan {
        emails,
        phones,
        affiliations,
        person_relationships,
        participants,
        document_links,
        project_links,
        task_links,
        asset_links,
        memory_links,
        suggestion_links,
        taggings,
        external_identities,
        evidence_refs,
        facts,
        ai_notes,
        source_records,
        source_provenance_rows_preserved,
        profile_fields_filled,
        notes_appended,
        warnings,
    })
}

/// Merge a duplicate person into a canonical target: move every handle, link,
/// and reference onto the target, fill blank profile fields, then soft-archive
/// the source. `--dry-run` runs the same merge and rolls it back, so its report is
/// exactly what applying would do. Refuses to merge the self person away.
/// Provenance rows stay on the archived source.
pub fn merge_person(
    conn: &mut Connection,
    json_output: bool,
    args: MergePersonArgs,
) -> Result<(), CliError> {
    let tx = conn.transaction()?;
    require_record(&tx, "person", args.from_person_id)?;
    require_record(&tx, "person", args.to_person_id)?;
    if args.from_person_id == args.to_person_id {
        return Err(CliError::Runtime(
            "--from and --to must be different people".into(),
        ));
    }
    if is_self_person(&tx, args.from_person_id)? {
        return Err(CliError::Runtime(
            "cannot merge away the self person; merge duplicates into self instead".into(),
        ));
    }
    let plan = apply_person_merge(&tx, args.from_person_id, args.to_person_id, args.reason)?;
    if args.dry_run {
        tx.rollback()?;
    } else {
        tx.commit()?;
    }
    if json_output {
        print_json(&plan.json(args.dry_run, args.from_person_id, args.to_person_id))
    } else {
        let action = if args.dry_run {
            "would merge"
        } else {
            "merged"
        };
        println!(
            "{action} person {} -> {}",
            args.from_person_id, args.to_person_id
        );
        Ok(())
    }
}
