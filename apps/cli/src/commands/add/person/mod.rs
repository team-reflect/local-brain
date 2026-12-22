//! `brain add person` and `brain add person-from-email`. People are deduped by
//! external identity first, then by email, then by normalized name; a matched
//! person is enriched in place (filling only blank fields) instead of forked.
//! Every write — new record, enrichment, handles, external identity — runs in one
//! transaction so a late failure can never leave a half-updated person.

mod dedupe;
mod handles;
mod self_person;
#[cfg(test)]
mod tests;

use rusqlite::{params, Connection};
use serde_json::json;

use super::affiliation::apply_affiliation;
use super::identity::{
    external_kind, find_external_identity, insert_external_identity, source_id,
    ExternalIdentityWrite,
};
use super::person_import::{assess_person_import, PersonImportAssessment};
use super::text::normalize_optional;
use crate::error::CliError;
use crate::id::new_id;
use crate::output::print_json;

pub(crate) use dedupe::{find_person_by_normalized_email, find_person_by_normalized_phone};
pub(crate) use self_person::{find_self_person_id, require_self_person_id};
pub use self_person::{set_self, show_self, SetSelfArgs};

use dedupe::{find_duplicate_person, guard_external_person_match};
use handles::{
    insert_person_handles, normalize_email_handles, normalize_values, primary_email_for,
    EmailHandle,
};

pub struct AddPersonArgs<'a> {
    pub full_name: &'a str,
    pub preferred_name: Option<&'a str>,
    pub emails: Vec<&'a str>,
    pub phones: Vec<&'a str>,
    pub headline: Option<&'a str>,
    pub location: Option<&'a str>,
    pub summary: Option<&'a str>,
    pub notes: Option<&'a str>,
    pub source_slug: Option<&'a str>,
    pub external_kind: &'a str,
    pub external_id: Option<&'a str>,
    pub original_url: Option<&'a str>,
    pub allow_duplicate: bool,
    pub org: Option<&'a str>,
    pub org_domain: Option<&'a str>,
    pub title: Option<&'a str>,
    pub role: Option<&'a str>,
    pub current: bool,
}

/// One person write, matched or new. Text fields are already in storage form;
/// `None` leaves an existing value alone and a new column NULL.
struct PersonWrite<'a> {
    full_name: &'a str,
    preferred_name: Option<String>,
    emails: &'a [EmailHandle],
    phones: &'a [String],
    headline: Option<String>,
    location: Option<String>,
    summary: Option<String>,
    notes: Option<String>,
    source_id: Option<&'a str>,
    external_kind: &'a str,
    external_id: Option<&'a str>,
    original_url: Option<&'a str>,
    org: Option<&'a str>,
    org_domain: Option<&'a str>,
    title: Option<&'a str>,
    role: Option<&'a str>,
    current: bool,
}

/// Enrich the matched person `id`: add handles, fill blank profile fields, record
/// the identity and affiliation, and rebuild their search text. The name is never
/// changed.
fn enrich_person(conn: &Connection, id: &str, write: PersonWrite<'_>) -> Result<(), CliError> {
    insert_person_handles(conn, id, write.emails, write.phones, write.source_id)?;
    super::fill_blanks(
        conn,
        "people",
        id,
        &[
            ("preferred_name", write.preferred_name),
            ("primary_email", primary_email_for(conn, id, write.emails)?),
            ("primary_phone", write.phones.first().cloned()),
            ("headline", write.headline),
            ("location", write.location),
            ("summary", write.summary),
            ("notes", write.notes),
        ],
    )?;
    insert_external_identity(
        conn,
        ExternalIdentityWrite {
            entity_type: "person",
            entity_id: id,
            source_id: write.source_id,
            kind: write.external_kind,
            external_id: write.external_id,
            url: write.original_url,
            matched_existing: true,
            force_duplicate: false,
        },
    )?;
    apply_affiliation(
        conn,
        id,
        write.org,
        write.org_domain,
        write.title,
        write.role,
        write.current,
    )?;
    super::refresh_person_chunks(conn, id)?;
    Ok(())
}

/// Insert a new person with its handles, identity, and affiliation, returning the
/// new id. `force_duplicate` marks a deliberate `--allow-duplicate` fork.
fn create_person(
    conn: &Connection,
    write: PersonWrite<'_>,
    force_duplicate: bool,
) -> Result<String, CliError> {
    let id = new_id();
    conn.execute(
        "INSERT INTO people (
           id, full_name, preferred_name, primary_email, primary_phone, headline,
           location, summary, notes
         ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        params![
            id,
            write.full_name,
            write.preferred_name,
            primary_email_for(conn, &id, write.emails)?,
            write.phones.first(),
            write.headline,
            write.location,
            write.summary,
            write.notes,
        ],
    )?;
    insert_person_handles(conn, &id, write.emails, write.phones, write.source_id)?;
    insert_external_identity(
        conn,
        ExternalIdentityWrite {
            entity_type: "person",
            entity_id: &id,
            source_id: write.source_id,
            kind: write.external_kind,
            external_id: write.external_id,
            url: write.original_url,
            matched_existing: false,
            force_duplicate,
        },
    )?;
    apply_affiliation(
        conn,
        &id,
        write.org,
        write.org_domain,
        write.title,
        write.role,
        write.current,
    )?;
    Ok(id)
}

pub fn add_person(conn: &mut Connection, json: bool, args: AddPersonArgs) -> Result<(), CliError> {
    let full_name = args.full_name.trim();
    if full_name.is_empty() {
        return Err(CliError::Runtime("--full-name cannot be blank".into()));
    }
    let emails = normalize_email_handles(args.emails.iter().copied());
    let phones = normalize_values(args.phones.iter().copied(), normalize_optional);
    let tx = conn.transaction()?;
    let source_id = source_id(&tx, args.source_slug)?;
    let kind = external_kind(args.external_kind);

    let existing_by_external =
        find_external_identity(&tx, "person", source_id.as_deref(), &kind, args.external_id)?;
    if !args.allow_duplicate {
        guard_external_person_match(&tx, existing_by_external.as_deref(), full_name, &emails)?;
    }
    let existing = match existing_by_external {
        Some(id) => Some(id),
        None => find_duplicate_person(&tx, full_name, &emails)?,
    };
    let write = PersonWrite {
        full_name,
        preferred_name: normalize_optional(args.preferred_name),
        emails: &emails,
        phones: &phones,
        headline: normalize_optional(args.headline),
        location: normalize_optional(args.location),
        summary: normalize_optional(args.summary),
        notes: normalize_optional(args.notes),
        source_id: source_id.as_deref(),
        external_kind: &kind,
        external_id: args.external_id,
        original_url: args.original_url,
        org: args.org,
        org_domain: args.org_domain,
        title: args.title,
        role: args.role,
        current: args.current,
    };
    match existing {
        Some(existing) if !args.allow_duplicate => {
            enrich_person(&tx, &existing, write)?;
            tx.commit()?;
            report_person(json, &existing, true)
        }
        existing => {
            let id = create_person(&tx, write, existing.is_some())?;
            tx.commit()?;
            report_person(json, &id, false)
        }
    }
}

pub struct AddPersonFromEmailArgs<'a> {
    pub full_name: &'a str,
    pub email: &'a str,
    pub source_slug: Option<&'a str>,
    pub external_id: Option<&'a str>,
    pub headline: Option<&'a str>,
    pub phone: Option<&'a str>,
    pub location: Option<&'a str>,
    pub org: Option<&'a str>,
    pub org_domain: Option<&'a str>,
    pub title: Option<&'a str>,
    pub current: bool,
}

pub fn add_person_from_email(
    conn: &mut Connection,
    json: bool,
    args: AddPersonFromEmailArgs,
) -> Result<(), CliError> {
    let assessment = assess_person_import(args.full_name, args.email);
    if !assessment.should_create_person {
        return report_person_assessment(json, None, false, false, &assessment);
    }
    let tx = conn.transaction()?;
    let source_id = source_id(&tx, args.source_slug)?;
    let emails = normalize_email_handles([args.email]);
    let phones = normalize_values(args.phone, normalize_optional);
    let existing_by_email = match emails.first() {
        Some(email) => find_person_by_normalized_email(&tx, &email.normalized)?,
        None => None,
    };
    let existing_by_external = find_external_identity(
        &tx,
        "person",
        source_id.as_deref(),
        "contact",
        args.external_id,
    )?;
    if let (Some(external), Some(email_match)) = (
        existing_by_external.as_deref(),
        existing_by_email.as_deref(),
    ) {
        if external != email_match {
            return Err(CliError::external_identity_conflict(
                external,
                vec!["email".to_string()],
            ));
        }
    }
    guard_external_person_match(
        &tx,
        existing_by_external.as_deref(),
        &assessment.normalized_name,
        &emails,
    )?;
    let existing = match existing_by_email.or(existing_by_external) {
        Some(id) => Some(id),
        None => find_duplicate_person(&tx, &assessment.normalized_name, &emails)?,
    };
    let write = PersonWrite {
        full_name: &assessment.normalized_name,
        preferred_name: None,
        emails: &emails,
        phones: &phones,
        headline: normalize_optional(args.headline),
        location: normalize_optional(args.location),
        summary: None,
        notes: None,
        source_id: source_id.as_deref(),
        external_kind: "contact",
        external_id: args.external_id,
        original_url: None,
        org: args.org,
        org_domain: args.org_domain,
        title: args.title,
        role: None,
        current: args.current,
    };
    if let Some(existing) = existing {
        enrich_person(&tx, &existing, write)?;
        tx.commit()?;
        return report_person_assessment(json, Some(&existing), false, true, &assessment);
    }

    // Only a newly minted person carries the untrusted-import note.
    let write = PersonWrite {
        notes: Some(format!(
            "Imported from untrusted email display name: {}",
            args.full_name
        )),
        ..write
    };
    let id = create_person(&tx, write, false)?;
    tx.commit()?;
    report_person_assessment(json, Some(&id), true, false, &assessment)
}

fn report_person(json: bool, id: &str, duplicate: bool) -> Result<(), CliError> {
    super::report_entity(json, "person", id, duplicate, "duplicate, skipped")
}

fn report_person_assessment(
    json: bool,
    id: Option<&str>,
    created: bool,
    duplicate: bool,
    assessment: &PersonImportAssessment,
) -> Result<(), CliError> {
    if json {
        print_json(&json!({
            "kind": "person",
            "id": id,
            "created": created,
            "isDuplicate": duplicate,
            "normalizedName": assessment.normalized_name,
            "reasonCodes": assessment.reason_codes,
        }))
    } else {
        match id {
            Some(id) if duplicate => println!("person {id} (duplicate, skipped)"),
            Some(id) => println!("person {id}"),
            None => println!("person skipped: {}", assessment.reason_codes.join(", ")),
        }
        Ok(())
    }
}
