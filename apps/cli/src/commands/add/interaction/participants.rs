//! Raw and self participant parsing, auto-resolution (email and phone handles),
//! and idempotent insertion for `brain add interaction`.

use rusqlite::{params, Connection, OptionalExtension};

use crate::commands::add::participants::normalize_participant_handle;
use crate::commands::add::person::{
    find_person_by_normalized_email, find_person_by_normalized_phone, find_self_person_id,
};
use crate::commands::add::text::normalize_optional;
use crate::error::CliError;
use crate::id::new_id;

#[derive(Debug)]
pub(super) struct RawParticipant {
    pub(super) role: String,
    pub(super) handle: Option<String>,
    pub(super) normalized_handle: Option<String>,
    pub(super) display_name: Option<String>,
}

pub(super) fn parse_raw_participant(raw: &str) -> Result<Option<RawParticipant>, CliError> {
    let Some(value) = normalize_optional(Some(raw)) else {
        return Ok(None);
    };
    let (role, payload) = value
        .split_once(':')
        .map(|(role, payload)| (role.trim(), payload.trim()))
        .unwrap_or(("participant", value.as_str()));
    let role = normalize_optional(Some(role)).unwrap_or_else(|| "participant".to_string());
    let payload = normalize_optional(Some(payload)).ok_or_else(|| {
        CliError::Runtime(format!("--participant '{raw}' is missing a name or handle"))
    })?;

    let (display_name, handle) =
        if let (Some(start), Some(end)) = (payload.rfind('<'), payload.rfind('>')) {
            if start < end {
                (
                    normalize_optional(Some(&payload[..start])),
                    normalize_optional(Some(&payload[start + 1..end])),
                )
            } else {
                (Some(payload.clone()), None)
            }
        } else if payload.contains('@') {
            (None, normalize_optional(Some(&payload)))
        } else {
            (Some(payload.clone()), None)
        };

    let normalized_handle = handle.as_deref().map(normalize_participant_handle);
    if display_name.is_none() && normalized_handle.is_none() {
        return Err(CliError::Runtime(format!(
            "--participant '{raw}' is missing a name or handle"
        )));
    }
    Ok(Some(RawParticipant {
        role,
        handle,
        normalized_handle,
        display_name,
    }))
}

pub(super) fn insert_raw_participants(
    conn: &Connection,
    interaction_id: &str,
    source_id: Option<&str>,
    participants: &[&str],
) -> Result<usize, CliError> {
    let mut inserted = 0;
    for raw in participants {
        let Some(participant) = parse_raw_participant(raw)? else {
            continue;
        };
        let person_id = match participant.normalized_handle.as_deref() {
            Some(handle) if handle.contains('@') => find_person_by_normalized_email(conn, handle)?,
            Some(handle) if !handle.is_empty() && handle.chars().all(|c| c.is_ascii_digit()) => {
                find_person_by_normalized_phone(conn, handle)?
            }
            _ => None,
        };
        inserted += insert_participant(
            conn,
            interaction_id,
            source_id,
            &participant,
            person_id.as_deref(),
        )?;
    }
    Ok(inserted)
}

pub(super) fn insert_self_participants(
    conn: &Connection,
    interaction_id: &str,
    source_id: Option<&str>,
    participants: &[&str],
) -> Result<usize, CliError> {
    if participants.is_empty() {
        return Ok(0);
    }
    let self_id = find_self_person_id(conn)?.ok_or_else(|| {
        CliError::Runtime("--self-participant requires an active self person".into())
    })?;
    let mut inserted = 0;
    for raw in participants {
        let Some(participant) = parse_raw_participant(raw)? else {
            continue;
        };
        inserted += insert_participant(
            conn,
            interaction_id,
            source_id,
            &participant,
            Some(&self_id),
        )?;
    }
    Ok(inserted)
}

struct MergedHandleRow {
    /// Whether the person's row may take the incoming handle.
    handle_is_free: bool,
    display_name: Option<String>,
}

/// One (handle, role) pair is unique per interaction. When the person already has
/// a row without a handle and an unresolved row holds the incoming one, both
/// describe the same attendee: fold the unresolved row away so the person's row
/// can take the handle. A row linked to somebody else keeps it.
fn merge_unresolved_handle_row(
    conn: &Connection,
    interaction_id: &str,
    participant: &RawParticipant,
    person_id: &str,
) -> Result<MergedHandleRow, CliError> {
    let row = conn
        .query_row(
            "SELECT other.id, other.person_id IS NOT NULL, other.display_name
             FROM interaction_participants own
             JOIN interaction_participants other
               ON other.interaction_id = own.interaction_id
              AND other.id <> own.id
              AND other.normalized_handle = ?3
              AND COALESCE(other.role, '') = CASE
                    WHEN trim(COALESCE(own.role, '')) = '' THEN ?4 ELSE own.role END
             WHERE own.interaction_id = ?1
               AND own.person_id = ?2
               AND trim(COALESCE(own.normalized_handle, '')) = ''",
            params![
                interaction_id,
                person_id,
                participant.normalized_handle,
                participant.role
            ],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, bool>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .optional()?;
    let Some((id, linked_elsewhere, display_name)) = row else {
        return Ok(MergedHandleRow {
            handle_is_free: true,
            display_name: None,
        });
    };
    if linked_elsewhere {
        return Ok(MergedHandleRow {
            handle_is_free: false,
            display_name: None,
        });
    }
    conn.execute(
        "DELETE FROM interaction_participants WHERE id = ?1",
        params![id],
    )?;
    Ok(MergedHandleRow {
        handle_is_free: true,
        display_name,
    })
}

fn insert_participant(
    conn: &Connection,
    interaction_id: &str,
    source_id: Option<&str>,
    participant: &RawParticipant,
    person_id: Option<&str>,
) -> Result<usize, CliError> {
    if participant.normalized_handle.is_none()
        && participant.display_name.is_none()
        && person_id.is_none()
    {
        return Ok(0);
    }

    if let Some(handle) = participant.normalized_handle.as_deref() {
        // Rows written before usernames kept their letters hold only the digits
        // ("alice1" as "1"). Restore the key so this re-import finds its own row.
        conn.execute(
            "UPDATE OR IGNORE interaction_participants
             SET normalized_handle = ?2
             WHERE interaction_id = ?1
               AND normalized_handle <> ?2
               AND lower(trim(handle)) = ?2",
            params![interaction_id, handle],
        )?;
    }

    if let Some(person_id) = person_id {
        let merged = merge_unresolved_handle_row(conn, interaction_id, participant, person_id)?;
        let changed = conn.execute(
            "UPDATE interaction_participants
             SET role = CASE
                   WHEN (role IS NULL OR trim(role) = '') AND ?3 IS NOT NULL
                   THEN ?3 ELSE role END,
                 handle = CASE
                   WHEN (handle IS NULL OR trim(handle) = '') AND ?4 IS NOT NULL
                   THEN ?4 ELSE handle END,
                 normalized_handle = CASE
                   WHEN (normalized_handle IS NULL OR trim(normalized_handle) = '') AND ?5 IS NOT NULL
                   THEN ?5 ELSE normalized_handle END,
                 display_name = CASE
                   WHEN (display_name IS NULL OR trim(display_name) = '') AND ?6 IS NOT NULL
                   THEN ?6 ELSE display_name END,
                 source_id = CASE
                   WHEN source_id IS NULL AND ?7 IS NOT NULL THEN ?7 ELSE source_id END
             WHERE interaction_id = ?1
               AND person_id = ?2",
            params![
                interaction_id,
                person_id,
                participant.role,
                participant.handle.as_ref().filter(|_| merged.handle_is_free),
                participant
                    .normalized_handle
                    .as_ref()
                    .filter(|_| merged.handle_is_free),
                participant.display_name.as_ref().or(merged.display_name.as_ref()),
                source_id,
            ],
        )?;
        if changed > 0 {
            return Ok(0);
        }
    }

    if let Some(handle) = participant.normalized_handle.as_deref() {
        let changed = conn.execute(
            "UPDATE interaction_participants
             SET person_id = CASE
                   WHEN person_id IS NULL AND ?4 IS NOT NULL THEN ?4 ELSE person_id END,
                 handle = CASE
                   WHEN (handle IS NULL OR trim(handle) = '') AND ?5 IS NOT NULL
                   THEN ?5 ELSE handle END,
                 display_name = CASE
                   WHEN (display_name IS NULL OR trim(display_name) = '') AND ?6 IS NOT NULL
                   THEN ?6 ELSE display_name END,
                 source_id = CASE
                   WHEN source_id IS NULL AND ?7 IS NOT NULL THEN ?7 ELSE source_id END
             WHERE interaction_id = ?1
               AND normalized_handle = ?2
               AND COALESCE(role, '') = ?3
               AND (?4 IS NULL OR person_id IS NULL OR person_id = ?4)",
            params![
                interaction_id,
                handle,
                participant.role,
                person_id,
                participant.handle,
                participant.display_name,
                source_id,
            ],
        )?;
        if changed > 0 {
            return Ok(0);
        }
    } else if participant.display_name.is_some() {
        let already_present = conn
            .query_row(
                "SELECT 1 FROM interaction_participants
                 WHERE interaction_id = ?1
                   AND normalized_handle IS NULL
                   AND display_name = ?2
                   AND COALESCE(role, '') = ?3
                 LIMIT 1",
                params![interaction_id, participant.display_name, participant.role],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        if already_present {
            return Ok(0);
        }
    }

    let changed = conn.execute(
        "INSERT OR IGNORE INTO interaction_participants
         (id, interaction_id, person_id, role, handle, normalized_handle, display_name, source_id)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
        params![
            new_id(),
            interaction_id,
            person_id,
            participant.role,
            participant.handle,
            participant.normalized_handle,
            participant.display_name,
            source_id,
        ],
    )?;
    Ok(changed)
}
