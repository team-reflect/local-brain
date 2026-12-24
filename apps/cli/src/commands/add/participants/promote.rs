//! Promote an unresolved participant handle into a durable person record
//! (`brain import participants promote`).

use rusqlite::{params, Connection};
use serde_json::json;

use super::relink::{recompute_relationship_intelligence, relink_participants_for_handle};
use crate::commands::add::affiliation::apply_affiliation;
use crate::commands::add::cleanup::contacts::email_owned_by_other;
use crate::commands::add::fill_blanks;
use crate::commands::add::text::{
    normalize_email, normalize_name, normalize_optional, normalize_title, valid_email,
};
use crate::error::CliError;
use crate::id::new_id;
use crate::output::print_json;

pub struct ParticipantPromoteArgs<'a> {
    pub handle: &'a str,
    pub full_name: &'a str,
    pub headline: Option<&'a str>,
    pub org: Option<&'a str>,
    pub org_domain: Option<&'a str>,
    pub title: Option<&'a str>,
    pub current: bool,
}

struct PromotedPerson {
    id: String,
    created: bool,
    email_attached: bool,
}

fn normalized_email_handle(raw: &str, flag: &str) -> Result<(String, String), CliError> {
    let display = normalize_optional(Some(raw))
        .ok_or_else(|| CliError::Runtime(format!("{flag} cannot be blank")))?;
    let normalized = normalize_email(Some(&display))
        .ok_or_else(|| CliError::Runtime(format!("{flag} must be an email address")))?;
    if !valid_email(&normalized) {
        return Err(CliError::Runtime(format!(
            "{flag} must be a valid email address"
        )));
    }
    Ok((display, normalized))
}

fn person_ids_by_email(conn: &Connection, normalized_email: &str) -> Result<Vec<String>, CliError> {
    let mut stmt = conn.prepare(
        "SELECT DISTINCT p.id
         FROM people p
         LEFT JOIN person_emails pe ON pe.person_id = p.id
         WHERE p.archived_at IS NULL
           AND (lower(p.primary_email) = ?1 OR pe.normalized_email = ?1)
         ORDER BY p.created_at ASC, p.id ASC",
    )?;
    let rows = stmt
        .query_map(params![normalized_email], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(CliError::from)?;
    Ok(rows)
}

fn find_name_match_without_email(
    conn: &Connection,
    full_name: &str,
) -> Result<Option<String>, CliError> {
    let normalized_name = normalize_name(full_name);
    if normalized_name.is_empty() {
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
                ) AS has_email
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
    let mut matches = Vec::new();
    for row in rows {
        let (id, candidate_name, primary_email, has_email) = row?;
        if normalize_name(&candidate_name) == normalized_name
            && normalize_email(primary_email.as_deref()).is_none()
            && has_email == 0
        {
            matches.push(id);
        }
    }
    match matches.len() {
        0 => Ok(None),
        1 => Ok(matches.pop()),
        _ => Err(CliError::Runtime(format!(
            "full name '{full_name}' matches multiple email-less people"
        ))),
    }
}

fn person_email_row_exists(
    conn: &Connection,
    person_id: &str,
    normalized_email: &str,
) -> Result<bool, CliError> {
    conn.query_row(
        "SELECT EXISTS(
           SELECT 1 FROM person_emails
           WHERE person_id = ?1 AND normalized_email = ?2
         )",
        params![person_id, normalized_email],
        |row| row.get(0),
    )
    .map_err(CliError::from)
}

fn attach_email_if_safe(
    conn: &Connection,
    person_id: &str,
    email: &str,
    normalized_email: &str,
) -> Result<bool, CliError> {
    if email_owned_by_other(conn, person_id, normalized_email)? {
        return Err(CliError::Runtime(format!(
            "email {normalized_email} is already owned by another active person"
        )));
    }
    let existed = person_email_row_exists(conn, person_id, normalized_email)?;
    if !existed {
        let primary_email: Option<String> = conn.query_row(
            "SELECT primary_email FROM people WHERE id = ?1",
            params![person_id],
            |row| row.get(0),
        )?;
        let has_primary_row: bool = conn.query_row(
            "SELECT EXISTS(
               SELECT 1 FROM person_emails
               WHERE person_id = ?1 AND is_primary = 1
             )",
            params![person_id],
            |row| row.get(0),
        )?;
        let primary_matches =
            normalize_email(primary_email.as_deref()).as_deref() == Some(normalized_email);
        let is_primary =
            i64::from(!has_primary_row && (primary_email.is_none() || primary_matches));
        conn.execute(
            "INSERT INTO person_emails
               (id, person_id, email, normalized_email, is_primary)
             VALUES (?1,?2,?3,?4,?5)",
            params![new_id(), person_id, email, normalized_email, is_primary],
        )?;
    }
    conn.execute(
        "UPDATE people
         SET primary_email = CASE
               WHEN primary_email IS NULL OR trim(primary_email) = '' THEN ?2
               ELSE primary_email END,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?1",
        params![person_id, email],
    )?;
    Ok(!existed)
}

fn ensure_promoted_person(
    conn: &Connection,
    email: &str,
    normalized_email: &str,
    full_name: &str,
    headline: Option<&str>,
) -> Result<PromotedPerson, CliError> {
    let owners = person_ids_by_email(conn, normalized_email)?;
    let (id, created) = match owners.len() {
        0 => match find_name_match_without_email(conn, full_name)? {
            Some(id) => (id, false),
            None => {
                let id = new_id();
                conn.execute(
                    "INSERT INTO people (id, full_name, primary_email, headline)
                     VALUES (?1,?2,?3,?4)",
                    params![id, full_name, email, normalize_optional(headline)],
                )?;
                (id, true)
            }
        },
        1 => (owners[0].clone(), false),
        _ => {
            return Err(CliError::Runtime(format!(
                "email {normalized_email} is owned by multiple active people"
            )));
        }
    };
    fill_blanks(
        conn,
        "people",
        &id,
        &[("headline", normalize_optional(headline))],
    )?;
    let email_attached = attach_email_if_safe(conn, &id, email, normalized_email)?;
    Ok(PromotedPerson {
        id,
        created,
        email_attached,
    })
}

pub fn promote_participant(
    conn: &mut Connection,
    json_output: bool,
    args: ParticipantPromoteArgs,
) -> Result<(), CliError> {
    let (display_email, normalized_email) = normalized_email_handle(args.handle, "--handle")?;
    let full_name = normalize_title(Some(args.full_name))
        .ok_or_else(|| CliError::Runtime("--full-name cannot be blank".into()))?;
    let tx = conn.transaction()?;
    let person = ensure_promoted_person(
        &tx,
        &display_email,
        &normalized_email,
        &full_name,
        args.headline,
    )?;
    apply_affiliation(
        &tx,
        &person.id,
        args.org,
        args.org_domain,
        args.title,
        None,
        args.current,
    )?;
    let relink = relink_participants_for_handle(
        &tx,
        &normalized_email,
        &person.id,
        None,
        false,
        Some(&display_email),
        Some(&full_name),
    )?;
    let last_interaction_at = recompute_relationship_intelligence(&tx, &person.id)?;
    tx.commit()?;

    if json_output {
        print_json(&json!({
            "kind": "participant_promotion",
            "personId": person.id,
            "createdPerson": person.created,
            "emailAttached": person.email_attached,
            "participantsRelinked": relink.updated_rows,
            "participantsMerged": relink.merged_rows,
            "lastInteractionAt": last_interaction_at,
        }))
    } else {
        println!(
            "participant {} -> person {} ({} relinked, {} merged)",
            normalized_email, person.id, relink.updated_rows, relink.merged_rows
        );
        Ok(())
    }
}
