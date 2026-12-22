//! `brain self set` / `brain self show` — manage the single `is_self = 1`
//! person row and its known email/phone handles.

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::json;

use super::handles::{
    insert_person_handles, normalize_email_handles, normalize_values, primary_email_for,
};
use crate::commands::add::refresh_person_chunks;
use crate::commands::add::text::normalize_optional;
use crate::error::CliError;
use crate::id::new_id;
use crate::output::print_json;

/// Fields for `brain self set`. All optional: `set` creates the single `is_self`
/// person when none exists (then `full_name` is required) and otherwise updates
/// only the fields provided. Registering emails/phones here lets import-time
/// participant resolution auto-link the user without `--self-participant`.
pub struct SetSelfArgs<'a> {
    pub full_name: Option<&'a str>,
    pub preferred_name: Option<&'a str>,
    pub emails: Vec<&'a str>,
    pub phones: Vec<&'a str>,
    pub headline: Option<&'a str>,
    pub location: Option<&'a str>,
}

/// The active self person's id, if one is set.
pub(crate) fn find_self_person_id(conn: &Connection) -> Result<Option<String>, CliError> {
    Ok(conn
        .query_row(
            "SELECT id FROM people WHERE is_self = 1 AND archived_at IS NULL LIMIT 1",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()?)
}

/// The active self person's id, erroring when none is set.
pub(crate) fn require_self_person_id(conn: &Connection) -> Result<String, CliError> {
    find_self_person_id(conn)?.ok_or_else(|| {
        CliError::NotFound("self person not found (run `brain self set ...`)".into())
    })
}

/// Create or update the single self person and its known handles, in one
/// transaction. Provided fields overwrite (this is explicit self-management, not
/// blank-only enrichment); unprovided fields are left untouched.
pub fn set_self(conn: &mut Connection, json: bool, args: SetSelfArgs) -> Result<(), CliError> {
    let emails = normalize_email_handles(args.emails.iter().copied());
    let phones = normalize_values(args.phones.iter().copied(), normalize_optional);
    let primary_phone = phones.first().cloned();

    let tx = conn.transaction()?;
    let existing = find_self_person_id(&tx)?;
    let created = existing.is_none();
    let id = match existing {
        Some(id) => {
            let primary_email = primary_email_for(&tx, &id, &emails)?;
            tx.execute(
                "UPDATE people
                 SET full_name      = COALESCE(?2, full_name),
                     preferred_name = COALESCE(?3, preferred_name),
                     primary_email  = COALESCE(?4, primary_email),
                     primary_phone  = COALESCE(?5, primary_phone),
                     headline       = COALESCE(?6, headline),
                     location       = COALESCE(?7, location),
                     is_self        = 1,
                     updated_at     = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                 WHERE id = ?1",
                params![
                    id,
                    normalize_optional(args.full_name),
                    normalize_optional(args.preferred_name),
                    primary_email,
                    primary_phone,
                    normalize_optional(args.headline),
                    normalize_optional(args.location),
                ],
            )?;
            id
        }
        None => {
            let full_name = args
                .full_name
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .ok_or_else(|| {
                    CliError::Runtime("--full-name is required to create the self person".into())
                })?;
            let id = new_id();
            let primary_email = primary_email_for(&tx, &id, &emails)?;
            tx.execute(
                "INSERT INTO people
                   (id, full_name, preferred_name, primary_email, primary_phone,
                    headline, location, is_self)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,1)",
                params![
                    id,
                    full_name,
                    normalize_optional(args.preferred_name),
                    primary_email,
                    primary_phone,
                    normalize_optional(args.headline),
                    normalize_optional(args.location),
                ],
            )?;
            id
        }
    };
    insert_person_handles(&tx, &id, &emails, &phones, None)?;
    refresh_person_chunks(&tx, &id)?;
    tx.commit()?;
    report_self(conn, json, &id, created)
}

/// Print the self person (or `null`) and its registered handles.
pub fn show_self(conn: &Connection, json: bool) -> Result<(), CliError> {
    match find_self_person_id(conn)? {
        Some(id) => report_self(conn, json, &id, false),
        None => {
            if json {
                print_json(&json!({ "self": serde_json::Value::Null }))
            } else {
                println!("no self person set (run `brain self set --full-name …`)");
                Ok(())
            }
        }
    }
}

fn report_self(conn: &Connection, json: bool, id: &str, created: bool) -> Result<(), CliError> {
    let (full_name, primary_email): (String, Option<String>) = conn.query_row(
        "SELECT full_name, primary_email FROM people WHERE id = ?1",
        params![id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let mut stmt = conn.prepare(
        "SELECT email FROM person_emails WHERE person_id = ?1 ORDER BY is_primary DESC, email",
    )?;
    let emails: Vec<String> = stmt
        .query_map(params![id], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<_>>()?;
    let mut stmt = conn.prepare(
        "SELECT phone FROM person_phones WHERE person_id = ?1 ORDER BY is_primary DESC, phone",
    )?;
    let phones: Vec<String> = stmt
        .query_map(params![id], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<_>>()?;
    if json {
        print_json(&json!({
            "kind": "person",
            "id": id,
            "isSelf": true,
            "created": created,
            "fullName": full_name,
            "primaryEmail": primary_email,
            "emails": emails,
            "phones": phones,
        }))
    } else {
        println!("self person {id} ({full_name})");
        if !emails.is_empty() {
            println!("  emails: {}", emails.join(", "));
        }
        Ok(())
    }
}
