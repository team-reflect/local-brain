//! Person deduplication, normalized email/phone lookup, and external-identity
//! conflict guards.

use std::collections::BTreeSet;

use rusqlite::{params, Connection, OptionalExtension};

use super::handles::EmailHandle;
use crate::commands::add::cleanup::contacts::email_owned_by_other;
use crate::commands::add::text::{normalize_email, normalize_name};
use crate::error::CliError;

/// Find the oldest active person owning `normalized_email` (via `primary_email`
/// or `person_emails`).
pub(crate) fn find_person_by_normalized_email(
    conn: &Connection,
    normalized_email: &str,
) -> Result<Option<String>, CliError> {
    let id = conn
        .query_row(
            "SELECT p.id
             FROM people p
             LEFT JOIN person_emails pe ON pe.person_id = p.id
             WHERE p.archived_at IS NULL
               AND (
                 lower(p.primary_email) = ?1
                 OR pe.normalized_email = ?1
               )
             ORDER BY p.created_at ASC, p.id ASC
             LIMIT 1",
            params![normalized_email],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    Ok(id)
}

/// Find the oldest active person owning `normalized_phone` (via `primary_phone`
/// or `person_phones`).
pub(crate) fn find_person_by_normalized_phone(
    conn: &Connection,
    normalized_phone: &str,
) -> Result<Option<String>, CliError> {
    let id = conn
        .query_row(
            "SELECT p.id
             FROM people p
             LEFT JOIN person_phones pp ON pp.person_id = p.id
             WHERE p.archived_at IS NULL
               AND (
                 normalize_phone(p.primary_phone) = ?1
                 OR pp.normalized_phone = ?1
               )
             ORDER BY p.created_at ASC, p.id ASC
             LIMIT 1",
            params![normalized_phone],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    Ok(id)
}

/// Find an active person matching by any normalized email, else by normalized
/// name (only when the candidate carries no email handle, so two distinct people
/// who share a name but differ by email are not merged).
pub(super) fn find_duplicate_person(
    conn: &Connection,
    full_name: &str,
    emails: &[EmailHandle],
) -> Result<Option<String>, CliError> {
    for email in emails {
        if let Some(id) = find_person_by_normalized_email(conn, &email.normalized)? {
            return Ok(Some(id));
        }
    }

    let name = normalize_name(full_name);
    if name.is_empty() {
        return Ok(None);
    }
    let mut stmt = conn.prepare(
        "SELECT p.id,
                p.full_name,
                p.primary_email,
                EXISTS (
                  SELECT 1 FROM person_emails pe
                  WHERE pe.person_id = p.id
                  LIMIT 1
                ) AS has_email_handle
         FROM people p
         WHERE p.archived_at IS NULL
         ORDER BY p.created_at ASC, p.id ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, i64>(3)?,
        ))
    })?;
    for row in rows {
        let (id, candidate, candidate_email, has_email_handle) = row?;
        if normalize_name(&candidate) == name {
            if !emails.is_empty()
                && (normalize_email(candidate_email.as_deref()).is_some() || has_email_handle != 0)
            {
                continue;
            }
            return Ok(Some(id));
        }
    }
    Ok(None)
}

fn person_identity_snapshot(
    conn: &Connection,
    person_id: &str,
) -> Result<(String, BTreeSet<String>), CliError> {
    let (full_name, primary_email): (String, Option<String>) = conn.query_row(
        "SELECT full_name, primary_email FROM people WHERE id = ?1",
        params![person_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let mut emails = BTreeSet::new();
    if let Some(email) = normalize_email(primary_email.as_deref()) {
        emails.insert(email);
    }
    let mut stmt =
        conn.prepare("SELECT normalized_email FROM person_emails WHERE person_id = ?1")?;
    let rows = stmt.query_map(params![person_id], |row| row.get::<_, String>(0))?;
    for row in rows {
        emails.insert(row?);
    }
    Ok((full_name, emails))
}

fn external_person_conflicts(
    conn: &Connection,
    existing_person_id: &str,
    incoming_name: &str,
    incoming_emails: &[EmailHandle],
) -> Result<Vec<String>, CliError> {
    let (existing_name, existing_emails) = person_identity_snapshot(conn, existing_person_id)?;
    let mut fields = Vec::new();
    if normalize_name(&existing_name) != normalize_name(incoming_name) {
        fields.push("full_name".to_string());
    }
    // One shared address confirms the person, so further addresses are additions
    // rather than a different contact.
    let unconfirmed = !existing_emails.is_empty()
        && !incoming_emails
            .iter()
            .any(|email| existing_emails.contains(&email.normalized));
    for email in incoming_emails {
        if existing_emails.contains(&email.normalized) {
            continue;
        }
        if unconfirmed || email_owned_by_other(conn, existing_person_id, &email.normalized)? {
            fields.push("email".to_string());
            break;
        }
    }
    Ok(fields)
}

pub(super) fn guard_external_person_match(
    conn: &Connection,
    existing_person_id: Option<&str>,
    incoming_name: &str,
    incoming_emails: &[EmailHandle],
) -> Result<(), CliError> {
    let Some(existing_person_id) = existing_person_id else {
        return Ok(());
    };
    let conflicts =
        external_person_conflicts(conn, existing_person_id, incoming_name, incoming_emails)?;
    if conflicts.is_empty() {
        Ok(())
    } else {
        Err(CliError::external_identity_conflict(
            existing_person_id,
            conflicts,
        ))
    }
}
