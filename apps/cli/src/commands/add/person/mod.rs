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
use super::cleanup::contacts::email_owned_by_other;
use super::identity::{
    external_kind, find_external_identity, insert_external_identity, source_id,
    ExternalIdentityWrite,
};
use super::links::replace_chunks;
use super::person_import::{assess_person_import, PersonImportAssessment};
use super::person_profile_text;
use super::text::{normalize_email, normalize_optional};
use crate::error::CliError;
use crate::id::new_id;
use crate::output::print_json;

pub(crate) use dedupe::{find_person_by_normalized_email, find_person_by_normalized_phone};
pub(crate) use self_person::find_self_person_id;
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

/// Rebuild a person's search text after a profile write, in that write's
/// transaction, so search never serves a superseded name or note.
fn refresh_profile_chunks(conn: &Connection, id: &str) -> Result<(), CliError> {
    let text = person_profile_text(conn, id)?;
    replace_chunks(conn, "person", id, &text)?;
    Ok(())
}

fn enrich_duplicate_person(
    conn: &Connection,
    id: &str,
    args: &AddPersonArgs,
    emails: &[EmailHandle],
    phones: &[String],
) -> Result<(), CliError> {
    super::fill_blanks(
        conn,
        "people",
        id,
        &[
            ("preferred_name", normalize_optional(args.preferred_name)),
            ("primary_email", primary_email_for(conn, id, emails)?),
            ("primary_phone", phones.first().cloned()),
            ("headline", normalize_optional(args.headline)),
            ("location", normalize_optional(args.location)),
            ("summary", normalize_optional(args.summary)),
            ("notes", normalize_optional(args.notes)),
        ],
    )
}

fn enrich_duplicate_person_email(conn: &Connection, id: &str, email: &str) -> Result<(), CliError> {
    let value = match normalize_email(Some(email)) {
        Some(addr) if !email_owned_by_other(conn, id, &addr)? => normalize_optional(Some(email)),
        _ => None,
    };
    super::fill_blanks(conn, "people", id, &[("primary_email", value)])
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
    let force_duplicate = existing.is_some() && args.allow_duplicate;
    if let Some(existing) = existing {
        if !args.allow_duplicate {
            insert_person_handles(&tx, &existing, &emails, &phones, source_id.as_deref())?;
            enrich_duplicate_person(&tx, &existing, &args, &emails, &phones)?;
            insert_external_identity(
                &tx,
                ExternalIdentityWrite {
                    entity_type: "person",
                    entity_id: &existing,
                    source_id: source_id.as_deref(),
                    kind: &kind,
                    external_id: args.external_id,
                    url: args.original_url,
                    matched_existing: true,
                    force_duplicate: false,
                },
            )?;
            apply_affiliation(
                &tx,
                &existing,
                args.org,
                args.org_domain,
                args.title,
                args.role,
                args.current,
            )?;
            refresh_profile_chunks(&tx, &existing)?;
            tx.commit()?;
            return report_person(json, &existing, true);
        }
    }

    let id = new_id();
    let primary_email = primary_email_for(&tx, &id, &emails)?;
    tx.execute(
        "INSERT INTO people (
           id, full_name, preferred_name, primary_email, primary_phone, headline,
           location, summary, notes
         ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        params![
            id,
            full_name,
            normalize_optional(args.preferred_name),
            primary_email,
            phones.first(),
            normalize_optional(args.headline),
            normalize_optional(args.location),
            normalize_optional(args.summary),
            normalize_optional(args.notes),
        ],
    )?;
    insert_person_handles(&tx, &id, &emails, &phones, source_id.as_deref())?;
    insert_external_identity(
        &tx,
        ExternalIdentityWrite {
            entity_type: "person",
            entity_id: &id,
            source_id: source_id.as_deref(),
            kind: &kind,
            external_id: args.external_id,
            url: args.original_url,
            matched_existing: false,
            force_duplicate,
        },
    )?;
    apply_affiliation(
        &tx,
        &id,
        args.org,
        args.org_domain,
        args.title,
        args.role,
        args.current,
    )?;
    tx.commit()?;
    report_person(json, &id, false)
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

fn fill_blank_contact_fields(
    conn: &Connection,
    id: &str,
    headline: Option<&str>,
    location: Option<&str>,
    phone: Option<&str>,
) -> Result<(), CliError> {
    super::fill_blanks(
        conn,
        "people",
        id,
        &[
            ("headline", normalize_optional(headline)),
            ("location", normalize_optional(location)),
            ("primary_phone", normalize_optional(phone)),
        ],
    )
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
    if let Some(existing) = existing {
        insert_person_handles(&tx, &existing, &emails, &phones, source_id.as_deref())?;
        enrich_duplicate_person_email(
            &tx,
            &existing,
            emails.first().map_or(args.email, |e| e.email.as_str()),
        )?;
        fill_blank_contact_fields(
            &tx,
            &existing,
            args.headline,
            args.location,
            phones.first().map(String::as_str),
        )?;
        insert_external_identity(
            &tx,
            ExternalIdentityWrite {
                entity_type: "person",
                entity_id: &existing,
                source_id: source_id.as_deref(),
                kind: "contact",
                external_id: args.external_id,
                url: None,
                matched_existing: true,
                force_duplicate: false,
            },
        )?;
        apply_affiliation(
            &tx,
            &existing,
            args.org,
            args.org_domain,
            args.title,
            None,
            args.current,
        )?;
        refresh_profile_chunks(&tx, &existing)?;
        tx.commit()?;
        return report_person_assessment(json, Some(&existing), false, true, &assessment);
    }

    let id = new_id();
    tx.execute(
        "INSERT INTO people (id, full_name, primary_email, primary_phone, headline, location, notes)
         VALUES (?1,?2,?3,?4,?5,?6,?7)",
        params![
            id,
            &assessment.normalized_name,
            emails.first().map(|email| email.email.as_str()),
            phones.first(),
            normalize_optional(args.headline),
            normalize_optional(args.location),
            format!(
                "Imported from untrusted email display name: {}",
                args.full_name
            ),
        ],
    )?;
    insert_person_handles(&tx, &id, &emails, &phones, source_id.as_deref())?;
    insert_external_identity(
        &tx,
        ExternalIdentityWrite {
            entity_type: "person",
            entity_id: &id,
            source_id: source_id.as_deref(),
            kind: "contact",
            external_id: args.external_id,
            url: None,
            matched_existing: false,
            force_duplicate: false,
        },
    )?;
    apply_affiliation(
        &tx,
        &id,
        args.org,
        args.org_domain,
        args.title,
        None,
        args.current,
    )?;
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
