//! Person merge (`brain merge person`): plan and atomically merge a duplicate
//! person into a canonical target, moving all handles, relations, profile
//! fields, and references while preserving provenance on the archived source.

mod profile;
mod relations;
#[cfg(test)]
mod tests;

use rusqlite::{params, Connection};
use serde_json::{json, Value};

use super::{
    insert_cleanup_provenance, refresh_person_chunks, sync_person_current_affiliation,
    MergePersonArgs,
};
use crate::commands::add::participants::recompute_relationship_intelligence;
use crate::commands::now_iso;
use crate::commands::record_ref::require_record;
use crate::error::CliError;
use crate::output::print_json;

use profile::{
    ensure_external_identities_mergeable, fill_person_profile_from_source, insert_merge_provenance,
    move_affiliations, move_external_identities, move_person_relationships, notes_would_change,
    plan_person_relationships, profile_fields_filled, source_provenance_rows,
    PersonRelationshipMergeStats,
};
use relations::{
    apply_contact_decisions, classify_contact_moves, contact_stats, count, count_relation,
    move_relation, MoveStats, AFFILIATIONS, ASSET_LINKS, DOCUMENT_LINKS, EMAIL_CHANNEL,
    EVIDENCE_REFS, EXTERNAL_IDENTITIES, MEMORY_LINKS, PARTICIPANTS, PHONE_CHANNEL, PROJECT_LINKS,
    TAGGINGS, TASK_LINKS,
};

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
        json!({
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
        })
    }
}

fn is_self_person(conn: &Connection, person_id: &str) -> Result<bool, CliError> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM people WHERE id = ?1 AND is_self = 1 AND archived_at IS NULL)",
        params![person_id],
        |row| row.get(0),
    )?)
}

/// Build the dry-run merge plan: per-relation move/merge estimates plus the
/// profile/notes/provenance fields that describe the pre-merge state. Fails fast
/// if external identities can't be merged (a third-party owner conflict).
fn plan_person_merge(
    conn: &Connection,
    from_person_id: &str,
    to_person_id: &str,
) -> Result<MergePlan, CliError> {
    ensure_external_identities_mergeable(conn, from_person_id, to_person_id)?;
    let email_decisions =
        classify_contact_moves(conn, &EMAIL_CHANNEL, from_person_id, to_person_id)?;
    let phone_decisions =
        classify_contact_moves(conn, &PHONE_CHANNEL, from_person_id, to_person_id)?;
    let (emails, email_warnings) = contact_stats(&email_decisions, EMAIL_CHANNEL.noun);
    let (phones, phone_warnings) = contact_stats(&phone_decisions, PHONE_CHANNEL.noun);
    let mut warnings = email_warnings;
    warnings.extend(phone_warnings);
    Ok(MergePlan {
        emails,
        phones,
        affiliations: count_relation(conn, &AFFILIATIONS, from_person_id, to_person_id)?,
        person_relationships: plan_person_relationships(conn, from_person_id, to_person_id)?,
        participants: count_relation(conn, &PARTICIPANTS, from_person_id, to_person_id)?,
        document_links: count_relation(conn, &DOCUMENT_LINKS, from_person_id, to_person_id)?,
        project_links: count_relation(conn, &PROJECT_LINKS, from_person_id, to_person_id)?,
        task_links: count_relation(conn, &TASK_LINKS, from_person_id, to_person_id)?,
        asset_links: count_relation(conn, &ASSET_LINKS, from_person_id, to_person_id)?,
        memory_links: count_relation(conn, &MEMORY_LINKS, from_person_id, to_person_id)?,
        taggings: count_relation(conn, &TAGGINGS, from_person_id, to_person_id)?,
        external_identities: count_relation(
            conn,
            &EXTERNAL_IDENTITIES,
            from_person_id,
            to_person_id,
        )?,
        evidence_refs: count_relation(conn, &EVIDENCE_REFS, from_person_id, to_person_id)?,
        facts: count(
            conn,
            "SELECT COUNT(*) FROM extracted_facts WHERE subject_type = 'person' AND subject_id = ?1",
            &[from_person_id],
        )?,
        ai_notes: count(
            conn,
            "SELECT COUNT(*) FROM ai_notes WHERE subject_type = 'person' AND subject_id = ?1",
            &[from_person_id],
        )?,
        source_records: count(
            conn,
            "SELECT
               (SELECT COUNT(*) FROM extracted_facts WHERE source_record_type = 'person' AND source_record_id = ?1) +
               (SELECT COUNT(*) FROM tasks WHERE source_record_type = 'person' AND source_record_id = ?1) +
               (SELECT COUNT(*) FROM content_chunks WHERE source_record_type = 'person' AND source_record_id = ?1)",
            &[from_person_id],
        )?,
        source_provenance_rows_preserved: source_provenance_rows(conn, from_person_id)?,
        profile_fields_filled: profile_fields_filled(conn, from_person_id, to_person_id)?,
        notes_appended: notes_would_change(conn, from_person_id, to_person_id)?,
        warnings,
    })
}

fn apply_person_merge(
    conn: &Connection,
    from_person_id: &str,
    to_person_id: &str,
    reason: Option<&str>,
) -> Result<MergePlan, CliError> {
    // Fail before mutating anything if an external identity can't be merged.
    ensure_external_identities_mergeable(conn, from_person_id, to_person_id)?;

    // Snapshot the fields that describe the pre-merge source/target before any
    // mutation, since `fill_person_profile_from_source` and the moves below would
    // otherwise change what these report.
    let profile_fields_filled = profile_fields_filled(conn, from_person_id, to_person_id)?;
    let notes_appended = notes_would_change(conn, from_person_id, to_person_id)?;
    let source_provenance_rows_preserved = source_provenance_rows(conn, from_person_id)?;

    let email_decisions =
        classify_contact_moves(conn, &EMAIL_CHANNEL, from_person_id, to_person_id)?;
    let phone_decisions =
        classify_contact_moves(conn, &PHONE_CHANNEL, from_person_id, to_person_id)?;

    fill_person_profile_from_source(conn, from_person_id, to_person_id)?;

    apply_contact_decisions(conn, &EMAIL_CHANNEL, to_person_id, &email_decisions)?;
    apply_contact_decisions(conn, &PHONE_CHANNEL, to_person_id, &phone_decisions)?;
    let (emails, email_warnings) = contact_stats(&email_decisions, EMAIL_CHANNEL.noun);
    let (phones, phone_warnings) = contact_stats(&phone_decisions, PHONE_CHANNEL.noun);
    let mut warnings = email_warnings;
    warnings.extend(phone_warnings);
    super::contacts::normalize_primary_email(conn, to_person_id)?;
    super::contacts::normalize_primary_phone(conn, to_person_id)?;
    let affiliations = move_affiliations(conn, from_person_id, to_person_id)?;
    sync_person_current_affiliation(conn, to_person_id)?;
    sync_person_current_affiliation(conn, from_person_id)?;
    let person_relationships = move_person_relationships(conn, from_person_id, to_person_id)?;
    let participants = move_relation(conn, &PARTICIPANTS, from_person_id, to_person_id)?;
    let document_links = move_relation(conn, &DOCUMENT_LINKS, from_person_id, to_person_id)?;
    let project_links = move_relation(conn, &PROJECT_LINKS, from_person_id, to_person_id)?;
    let task_links = move_relation(conn, &TASK_LINKS, from_person_id, to_person_id)?;
    let asset_links = move_relation(conn, &ASSET_LINKS, from_person_id, to_person_id)?;
    let memory_links = move_relation(conn, &MEMORY_LINKS, from_person_id, to_person_id)?;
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
/// the source. `--dry-run` reports the same plan without writing. Refuses to merge
/// the self person away. Provenance rows stay on the archived source.
pub fn merge_person(
    conn: &mut Connection,
    json_output: bool,
    args: MergePersonArgs,
) -> Result<(), CliError> {
    require_record(conn, "person", args.from_person_id)?;
    require_record(conn, "person", args.to_person_id)?;
    if args.from_person_id == args.to_person_id {
        return Err(CliError::Runtime(
            "--from and --to must be different people".into(),
        ));
    }
    if is_self_person(conn, args.from_person_id)? {
        return Err(CliError::Runtime(
            "cannot merge away the self person; merge duplicates into self instead".into(),
        ));
    }
    if args.dry_run {
        let plan = plan_person_merge(conn, args.from_person_id, args.to_person_id)?;
        if json_output {
            return print_json(&plan.json(true, args.from_person_id, args.to_person_id));
        }
        println!(
            "would merge person {} -> {}",
            args.from_person_id, args.to_person_id
        );
        return Ok(());
    }
    let tx = conn.transaction()?;
    let plan = apply_person_merge(&tx, args.from_person_id, args.to_person_id, args.reason)?;
    tx.commit()?;
    if json_output {
        print_json(&plan.json(false, args.from_person_id, args.to_person_id))
    } else {
        println!(
            "merged person {} -> {}",
            args.from_person_id, args.to_person_id
        );
        Ok(())
    }
}
