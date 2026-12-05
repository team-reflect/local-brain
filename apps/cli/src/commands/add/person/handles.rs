//! Person email/phone handle normalization and persistence.

use rusqlite::{params, Connection};

use crate::commands::add::cleanup::contacts::{email_owned_by_other, phone_owned_by_other};
use crate::commands::add::participants::relink_participants_for_handle;
use crate::commands::add::text::{normalize_email, normalize_phone, valid_email};
use crate::error::CliError;
use crate::id::new_id;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct EmailHandle {
    pub(super) email: String,
    pub(super) normalized: String,
}

pub(super) fn normalize_email_handles<'a>(
    raw: impl IntoIterator<Item = &'a str>,
) -> Vec<EmailHandle> {
    let mut values = Vec::new();
    for item in raw {
        let Some(normalized) = normalize_email(Some(item)) else {
            continue;
        };
        if values
            .iter()
            .any(|existing: &EmailHandle| existing.normalized == normalized)
        {
            continue;
        }
        values.push(EmailHandle {
            email: item.trim().to_string(),
            normalized,
        });
    }
    values
}

pub(super) fn normalize_values<'a>(
    raw: impl IntoIterator<Item = &'a str>,
    normalize: fn(Option<&str>) -> Option<String>,
) -> Vec<String> {
    let mut values = Vec::new();
    for item in raw {
        if let Some(value) = normalize(Some(item)) {
            if !values.iter().any(|existing| existing == &value) {
                values.push(value);
            }
        }
    }
    values
}

/// Collapse a blank-or-missing string column to `None` so callers can treat an
/// empty denormalized value the same as an absent one.
fn blank_to_none(value: Option<String>) -> Option<String> {
    value.filter(|text| !text.trim().is_empty())
}

/// The display email to use as a person's denormalized `primary_email`: the first
/// provided address, unless another active person already owns it.
pub(super) fn primary_email_for(
    conn: &Connection,
    id: &str,
    emails: &[EmailHandle],
) -> Result<Option<String>, CliError> {
    Ok(match emails.first() {
        Some(email) if !email_owned_by_other(conn, id, &email.normalized)? => {
            Some(email.email.clone())
        }
        _ => None,
    })
}

pub(super) fn insert_person_handles(
    conn: &Connection,
    person_id: &str,
    emails: &[EmailHandle],
    phones: &[String],
    source_id: Option<&str>,
) -> Result<(), CliError> {
    let (primary_email, primary_phone): (Option<String>, Option<String>) = conn.query_row(
        "SELECT primary_email, primary_phone FROM people WHERE id = ?1",
        params![person_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let primary_email = blank_to_none(primary_email);
    let primary_phone = blank_to_none(primary_phone);

    let has_primary_email: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM person_emails WHERE person_id = ?1 AND is_primary = 1)",
        params![person_id],
        |row| row.get(0),
    )?;
    for (index, email) in emails.iter().enumerate() {
        if email_owned_by_other(conn, person_id, &email.normalized)? {
            continue;
        }
        let is_primary_handle = !has_primary_email
            && match primary_email.as_deref() {
                Some(primary) => {
                    normalize_email(Some(primary)).as_deref() == Some(email.normalized.as_str())
                }
                None => index == 0,
            };
        let is_primary = i64::from(is_primary_handle);
        conn.execute(
            "INSERT OR IGNORE INTO person_emails
             (id, person_id, email, normalized_email, is_primary, source_id)
             VALUES (?1,?2,?3,?4,?5,?6)",
            params![
                new_id(),
                person_id,
                &email.email,
                &email.normalized,
                is_primary,
                source_id
            ],
        )?;
        if valid_email(&email.normalized) {
            relink_participants_for_handle(
                conn,
                &email.normalized,
                person_id,
                None,
                false,
                Some(&email.email),
                None,
            )?;
        }
    }

    let has_primary_phone: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM person_phones WHERE person_id = ?1 AND is_primary = 1)",
        params![person_id],
        |row| row.get(0),
    )?;
    for (index, phone) in phones.iter().enumerate() {
        let normalized_phone = normalize_phone(Some(phone));
        let is_primary_handle = !has_primary_phone
            && match primary_phone.as_deref() {
                Some(primary) => {
                    let normalized_primary = normalize_phone(Some(primary));
                    normalized_primary.is_some() && normalized_primary == normalized_phone
                }
                None => index == 0,
            };
        let is_primary = i64::from(is_primary_handle);
        conn.execute(
            "INSERT OR IGNORE INTO person_phones
             (id, person_id, phone, normalized_phone, is_primary, source_id)
             VALUES (?1,?2,?3,?4,?5,?6)",
            params![
                new_id(),
                person_id,
                phone,
                normalized_phone.as_deref().unwrap_or(phone.as_str()),
                is_primary,
                source_id,
            ],
        )?;
        if let Some(normalized) = normalized_phone.as_deref() {
            if !phone_owned_by_other(conn, person_id, normalized)? {
                relink_participants_for_handle(
                    conn,
                    normalized,
                    person_id,
                    None,
                    false,
                    Some(phone.as_str()),
                    None,
                )?;
            }
        }
    }
    Ok(())
}
