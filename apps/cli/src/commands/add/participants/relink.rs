//! Relink interaction participant rows by handle and recompute relationship
//! recency (`brain repair participants relink`).

use std::collections::BTreeMap;

use rusqlite::{params, Connection};
use serde_json::json;

use crate::commands::add::text::{
    normalize_email, normalize_optional, normalize_phone, valid_email,
};
use crate::commands::compute_last_interaction_at;
use crate::commands::record_ref::require_record;
use crate::error::CliError;
use crate::output::print_json;

pub struct ParticipantRelinkArgs<'a> {
    pub handle: &'a str,
    pub person_id: &'a str,
    pub from_person_id: Option<&'a str>,
    pub force: bool,
}

#[derive(Default)]
pub(crate) struct RelinkResult {
    pub updated_rows: usize,
    pub merged_rows: usize,
}

/// The digits of a phone handle, which may carry a scheme ("tel:+1555…") or an
/// extension ("555 0100 ext. 12"). Any other handle with letters is a username:
/// reducing "alice1" to "1" would merge unrelated people.
fn phone_handle(raw: &str) -> Option<String> {
    let lower = raw.trim().to_lowercase();
    let number = ["tel:", "sms:", "whatsapp:"]
        .iter()
        .find_map(|scheme| lower.strip_prefix(scheme))
        .unwrap_or(&lower);
    if number.contains('@') {
        return None;
    }
    if let Some(letters_at) = number.find(char::is_alphabetic) {
        let (phone, suffix) = number.split_at(letters_at);
        let extension = ["extension", "ext", "x"]
            .iter()
            .find_map(|label| suffix.strip_prefix(label))?;
        let has_phone = phone.chars().filter(char::is_ascii_digit).count() >= 5;
        if !has_phone || extension.chars().any(char::is_alphabetic) {
            return None;
        }
    }
    normalize_phone(Some(number))
}

/// The lookup form of a raw participant handle: digits for a phone, otherwise the
/// trimmed, lowercased email or username.
pub(crate) fn normalize_participant_handle(raw: &str) -> String {
    phone_handle(raw).unwrap_or_else(|| raw.trim().to_lowercase())
}

fn is_opaque_messaging_handle(normalized: &str) -> bool {
    if normalized.chars().any(char::is_whitespace) {
        return false;
    }
    let Some((local, domain)) = normalized.split_once('@') else {
        return false;
    };
    !local.trim().is_empty() && matches!(domain, "lid" | "s.whatsapp.net" | "g.us" | "broadcast")
}

pub(super) fn normalized_repair_handle(
    raw: &str,
    flag: &str,
) -> Result<(String, String), CliError> {
    let display = normalize_optional(Some(raw))
        .ok_or_else(|| CliError::Runtime(format!("{flag} cannot be blank")))?;
    if display.contains('@') {
        let normalized = normalize_email(Some(&display))
            .ok_or_else(|| CliError::Runtime(format!("{flag} must be an email or phone")))?;
        if is_opaque_messaging_handle(&normalized) || valid_email(&normalized) {
            return Ok((display, normalized));
        }
        return Err(CliError::Runtime(format!(
            "{flag} must be a valid email address or messaging handle"
        )));
    }
    let normalized = normalize_participant_handle(&display);
    if normalized.chars().any(char::is_whitespace) {
        return Err(CliError::Runtime(format!(
            "{flag} must be an email, phone, or username"
        )));
    }
    Ok((display, normalized))
}

/// Recompute `people.last_interaction_at` from non-archived past interactions
/// (`julianday <= julianday('now')`), never allowing future calendar events to
/// pollute recency.
pub(crate) fn recompute_relationship_intelligence(
    conn: &Connection,
    person_id: &str,
) -> Result<Option<String>, CliError> {
    let last_interaction_at = compute_last_interaction_at(conn, person_id)?;
    conn.execute(
        "UPDATE people
         SET last_interaction_at = ?2,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?1
           AND is_self = 0
           AND archived_at IS NULL
           AND last_interaction_at IS NOT ?2",
        params![person_id, last_interaction_at.as_deref()],
    )?;
    Ok(last_interaction_at)
}

pub(crate) fn relink_participants_for_handle(
    conn: &Connection,
    normalized_handle: &str,
    person_id: &str,
    from_person_id: Option<&str>,
    force: bool,
    display_handle: Option<&str>,
    display_name: Option<&str>,
) -> Result<RelinkResult, CliError> {
    let is_phone_handle = phone_handle(normalized_handle).as_deref() == Some(normalized_handle);
    let is_username = !is_phone_handle && !normalized_handle.contains('@');
    let rows = {
        let mut stmt = conn.prepare(
            "SELECT id, interaction_id, person_id, normalized_handle, handle
             FROM interaction_participants
             WHERE normalized_handle IS NOT NULL
               AND (
                 normalized_handle = ?1
                 OR (?4 = 1 AND lower(trim(handle)) = ?1)
                 OR ?3 = 1
               )
               AND (
                 person_id IS NULL
                 OR (?2 IS NOT NULL AND person_id = ?2)
               )
             ORDER BY interaction_id, created_at, id",
        )?;
        let rows = stmt.query_map(
            params![
                normalized_handle,
                from_person_id,
                i64::from(is_phone_handle),
                i64::from(is_username)
            ],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                ))
            },
        )?;
        let mut matched = Vec::new();
        for row in rows {
            let (id, interaction_id, row_person_id, row_handle, raw_handle) = row?;
            // The raw handle finds usernames stored before they kept their
            // letters and case.
            let exact_match = row_handle.as_deref() == Some(normalized_handle)
                || (is_username
                    && raw_handle.is_some_and(|raw| {
                        normalize_participant_handle(&raw) == normalized_handle
                    }));
            let legacy_phone_match = is_phone_handle
                && !row_handle
                    .as_deref()
                    .is_some_and(|handle| handle.contains('@'))
                && row_handle.as_deref().and_then(phone_handle).as_deref()
                    == Some(normalized_handle);
            if exact_match || legacy_phone_match {
                matched.push((id, interaction_id, row_person_id));
            }
        }
        Ok::<_, rusqlite::Error>(matched)
    }?;

    let mut by_interaction: BTreeMap<String, Vec<(String, Option<String>)>> = BTreeMap::new();
    for (id, interaction_id, row_person_id) in rows {
        by_interaction
            .entry(interaction_id)
            .or_default()
            .push((id, row_person_id));
    }

    let mut updated_rows = 0;
    let mut merged_rows = 0;
    for (interaction_id, ids) in by_interaction {
        let already_linked: bool = conn.query_row(
            "SELECT EXISTS(
               SELECT 1 FROM interaction_participants
               WHERE interaction_id = ?1 AND person_id = ?2
             )",
            params![interaction_id, person_id],
            |row| row.get(0),
        )?;
        if already_linked {
            let has_linked_source = ids.iter().any(|(_, row_person_id)| {
                from_person_id.is_some() && row_person_id.as_deref() == from_person_id
            });
            if has_linked_source && !force {
                return Err(CliError::Runtime(
                    "--force required to merge participant rows when the target is already linked"
                        .into(),
                ));
            }
            for (id, _) in ids {
                merged_rows += conn.execute(
                    "DELETE FROM interaction_participants WHERE id = ?1",
                    params![id],
                )?;
            }
            continue;
        }

        let mut ids = ids.into_iter();
        let keep = ids
            .next()
            .expect("participant grouping only contains non-empty id lists");
        // Delete first: a sibling may already hold the canonical handle, which is
        // unique per interaction and role.
        for (id, _) in ids {
            merged_rows += conn.execute(
                "DELETE FROM interaction_participants WHERE id = ?1",
                params![id],
            )?;
        }
        updated_rows += conn.execute(
            "UPDATE interaction_participants
             SET person_id = ?2,
                 handle = CASE
                   WHEN (handle IS NULL OR trim(handle) = '') AND ?3 IS NOT NULL
                   THEN ?3 ELSE handle END,
                 display_name = CASE
                   WHEN (display_name IS NULL OR trim(display_name) = '') AND ?4 IS NOT NULL
                   THEN ?4 ELSE display_name END,
                 normalized_handle = ?5
             WHERE id = ?1",
            params![
                keep.0,
                person_id,
                display_handle,
                display_name,
                normalized_handle
            ],
        )?;
    }
    recompute_relationship_intelligence(conn, person_id)?;
    if let Some(from_person_id) = from_person_id {
        if from_person_id != person_id {
            recompute_relationship_intelligence(conn, from_person_id)?;
        }
    }
    Ok(RelinkResult {
        updated_rows,
        merged_rows,
    })
}

pub fn repair_participants_relink(
    conn: &mut Connection,
    json_output: bool,
    args: ParticipantRelinkArgs,
) -> Result<(), CliError> {
    let (display_handle, normalized_handle) = normalized_repair_handle(args.handle, "--handle")?;
    let tx = conn.transaction()?;
    require_record(&tx, "person", args.person_id)?;
    if args.from_person_id == Some(args.person_id) {
        return Err(CliError::Runtime(
            "--from-person must differ from --person".into(),
        ));
    }
    if args.force && args.from_person_id.is_none() {
        return Err(CliError::Runtime(
            "--force requires --from-person to avoid moving unrelated participants".into(),
        ));
    }
    if let Some(from_person_id) = args.from_person_id {
        require_record(&tx, "person", from_person_id)?;
    }
    let relink = relink_participants_for_handle(
        &tx,
        &normalized_handle,
        args.person_id,
        args.from_person_id,
        args.force,
        Some(&display_handle),
        None,
    )?;
    tx.commit()?;
    if json_output {
        print_json(&json!({
            "kind": "participant_relink",
            "handle": normalized_handle,
            "personId": args.person_id,
            "fromPersonId": args.from_person_id,
            "force": args.force,
            "participantsRelinked": relink.updated_rows,
            "participantsMerged": relink.merged_rows,
        }))
    } else {
        println!(
            "participant {} -> person {} ({} relinked, {} merged)",
            normalized_handle, args.person_id, relink.updated_rows, relink.merged_rows
        );
        Ok(())
    }
}
