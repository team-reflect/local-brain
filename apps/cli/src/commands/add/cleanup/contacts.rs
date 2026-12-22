use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Map, Value};

use super::super::text::{
    normalize_email, normalize_optional, normalize_phone, normalize_title, valid_email,
};
use super::{
    insert_cleanup_provenance, refresh_person_chunks, PersonContactArgs, PersonEmailMoveArgs,
    PersonPhoneMoveArgs, PersonRenameArgs,
};
use crate::commands::record_ref::require_record;
use crate::error::CliError;
use crate::id::new_id;
use crate::output::print_json;

/// SQL that normalizes the denormalized `people.primary_phone` column (which has
/// no stored normalized form) for cross-person ownership comparisons. Backed by the
/// `normalize_phone` SQL function registered in `db::open`, so it matches the Rust
/// [`normalize_phone`] — and therefore the handle table's `normalized_phone` —
/// exactly, with no formatting drift.
const PHONE_PRIMARY_NORMALIZED_SQL: &str = "normalize_phone(p.primary_phone)";

/// One person contact channel (email or phone). A single descriptor parameterizes
/// the otherwise identical add / remove / primary-normalization machinery so the
/// two channels can't drift apart.
struct ContactKind {
    /// `kind` value in JSON output, e.g. `"person_email"`.
    json_kind: &'static str,
    /// Human noun used in messages and as the JSON value key, e.g. `"email"`.
    noun: &'static str,
    /// Handle table, e.g. `"person_emails"`.
    table: &'static str,
    /// Display-value column on `table`, e.g. `"email"`.
    value_col: &'static str,
    /// Normalized-key column on `table`, e.g. `"normalized_email"`.
    normalized_col: &'static str,
    /// Denormalized primary column on `people`, e.g. `"primary_email"`.
    primary_col: &'static str,
    /// Normalizer mirroring how the column is stored.
    normalize: fn(Option<&str>) -> Option<String>,
    /// SQL expression (over `people` alias `p`) that normalizes `primary_col` for
    /// cross-person ownership comparisons.
    primary_normalized_sql: &'static str,
    /// Error when the input is blank.
    blank_error: &'static str,
    /// Error when the input normalizes to nothing, e.g. `"--phone must contain digits"`.
    normalize_error: &'static str,
    /// Optional extra structural check on the normalized value (email shape).
    validate: Option<fn(&str) -> bool>,
    /// Error when `validate` fails.
    validate_error: &'static str,
}

const EMAIL: ContactKind = ContactKind {
    json_kind: "person_email",
    noun: "email",
    table: "person_emails",
    value_col: "email",
    normalized_col: "normalized_email",
    primary_col: "primary_email",
    normalize: normalize_email,
    primary_normalized_sql: "lower(p.primary_email)",
    blank_error: "--email cannot be blank",
    normalize_error: "--email cannot be blank",
    validate: Some(valid_email),
    validate_error: "--email must be a valid email address",
};

const PHONE: ContactKind = ContactKind {
    json_kind: "person_phone",
    noun: "phone",
    table: "person_phones",
    value_col: "phone",
    normalized_col: "normalized_phone",
    primary_col: "primary_phone",
    normalize: normalize_phone,
    primary_normalized_sql: PHONE_PRIMARY_NORMALIZED_SQL,
    blank_error: "--phone cannot be blank",
    normalize_error: "--phone must contain digits",
    validate: None,
    validate_error: "",
};

fn primary_column(
    conn: &Connection,
    person_id: &str,
    kind: &ContactKind,
) -> Result<Option<String>, CliError> {
    Ok(conn.query_row(
        &format!("SELECT {} FROM people WHERE id = ?1", kind.primary_col),
        params![person_id],
        |row| row.get(0),
    )?)
}

/// Give the denormalized `people.<primary_col>` value a handle row when it has
/// none. The app stores ordinary people's email/phone in that column only, so the
/// handle table alone is not the full set of what a person owns.
fn materialize_primary_handle(
    conn: &Connection,
    person_id: &str,
    kind: &ContactKind,
) -> Result<(), CliError> {
    let Some(value) = normalize_optional(primary_column(conn, person_id, kind)?.as_deref()) else {
        return Ok(());
    };
    let Some(normalized) = (kind.normalize)(Some(&value)) else {
        return Ok(());
    };
    conn.execute(
        &format!(
            "INSERT INTO {table} (id, person_id, {value_col}, {normalized_col}, is_primary)
             VALUES (?1,?2,?3,?4,0)
             ON CONFLICT (person_id, {normalized_col}) DO NOTHING",
            table = kind.table,
            value_col = kind.value_col,
            normalized_col = kind.normalized_col,
        ),
        params![new_id(), person_id, value, normalized],
    )?;
    Ok(())
}

/// Ensure both primary columns of a person are represented in the handle tables.
pub(super) fn materialize_primary_handles(
    conn: &Connection,
    person_id: &str,
) -> Result<(), CliError> {
    materialize_primary_handle(conn, person_id, &EMAIL)?;
    materialize_primary_handle(conn, person_id, &PHONE)
}

/// Blank `people.<primary_col>` when it holds `normalized`, so a handle being
/// removed is not brought back from the column. Returns whether it did.
fn clear_primary_column(
    conn: &Connection,
    person_id: &str,
    normalized: &str,
    kind: &ContactKind,
) -> Result<bool, CliError> {
    let primary = primary_column(conn, person_id, kind)?;
    if (kind.normalize)(primary.as_deref()).as_deref() != Some(normalized) {
        return Ok(false);
    }
    conn.execute(
        &format!(
            "UPDATE people SET {} = NULL WHERE id = ?1",
            kind.primary_col
        ),
        params![person_id],
    )?;
    Ok(true)
}

/// Pick exactly one handle row to be `is_primary` for the person and sync the
/// denormalized `people.<primary_col>` to its value. The existing primary value
/// wins (gaining a handle row if it had none), else the oldest/primary-flagged
/// row; the column is cleared when the person has no handles left. A primary that
/// cannot be normalized (a phone note without digits) has no handle-table form,
/// so it is left alone rather than overwritten.
fn normalize_primary_handle(
    conn: &Connection,
    person_id: &str,
    kind: &ContactKind,
) -> Result<(), CliError> {
    materialize_primary_handle(conn, person_id, kind)?;
    let primary = normalize_optional(primary_column(conn, person_id, kind)?.as_deref());
    let normalized_primary = (kind.normalize)(primary.as_deref());
    if primary.is_some() && normalized_primary.is_none() {
        return Ok(());
    }
    let preferred_id: Option<String> = match normalized_primary.as_deref() {
        Some(primary) => conn
            .query_row(
                &format!(
                    "SELECT id FROM {table}
                     WHERE person_id = ?1 AND {normalized_col} = ?2
                     ORDER BY is_primary DESC, created_at ASC, id ASC
                     LIMIT 1",
                    table = kind.table,
                    normalized_col = kind.normalized_col,
                ),
                params![person_id, primary],
                |row| row.get(0),
            )
            .optional()?,
        None => None,
    };
    let chosen = match preferred_id {
        Some(id) => Some(id),
        None => conn
            .query_row(
                &format!(
                    "SELECT id FROM {table}
                     WHERE person_id = ?1
                     ORDER BY is_primary DESC, created_at ASC, id ASC
                     LIMIT 1",
                    table = kind.table,
                ),
                params![person_id],
                |row| row.get(0),
            )
            .optional()?,
    };
    if let Some(chosen) = chosen {
        conn.execute(
            &format!(
                "UPDATE {table}
                 SET is_primary = CASE WHEN id = ?2 THEN 1 ELSE 0 END,
                     updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                 WHERE person_id = ?1",
                table = kind.table,
            ),
            params![person_id, chosen],
        )?;
        let value: String = conn.query_row(
            &format!(
                "SELECT {} FROM {} WHERE id = ?1",
                kind.value_col, kind.table
            ),
            params![chosen],
            |row| row.get(0),
        )?;
        conn.execute(
            &format!(
                "UPDATE people
                 SET {primary_col} = ?2,
                     updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                 WHERE id = ?1",
                primary_col = kind.primary_col,
            ),
            params![person_id, value],
        )?;
    } else {
        conn.execute(
            &format!(
                "UPDATE people
                 SET {primary_col} = NULL,
                     updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                 WHERE id = ?1",
                primary_col = kind.primary_col,
            ),
            params![person_id],
        )?;
    }
    Ok(())
}

pub(super) fn normalize_primary_email(conn: &Connection, person_id: &str) -> Result<(), CliError> {
    normalize_primary_handle(conn, person_id, &EMAIL)
}

pub(super) fn normalize_primary_phone(conn: &Connection, person_id: &str) -> Result<(), CliError> {
    normalize_primary_handle(conn, person_id, &PHONE)
}

pub fn rename_person(
    conn: &mut Connection,
    json_output: bool,
    args: PersonRenameArgs,
) -> Result<(), CliError> {
    require_record(conn, "person", args.person_id)?;
    let full_name = normalize_title(Some(args.full_name))
        .ok_or_else(|| CliError::Runtime("--full-name cannot be blank".into()))?;
    let tx = conn.transaction()?;
    tx.execute(
        "UPDATE people
         SET full_name = ?2,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?1",
        params![args.person_id, full_name],
    )?;
    let count = refresh_person_chunks(&tx, args.person_id)?;
    insert_cleanup_provenance(&tx, "person", args.person_id, "renamed", None)?;
    tx.commit()?;
    if json_output {
        print_json(&json!({
            "kind": "person",
            "id": args.person_id,
            "fullName": full_name,
            "chunkCount": count,
        }))
    } else {
        println!("person {}", args.person_id);
        Ok(())
    }
}

/// Whether any *other* active person already owns `normalized` on this channel,
/// checked against both the handle table and the denormalized primary column.
fn handle_owned_by_other(
    conn: &Connection,
    person_id: &str,
    normalized: &str,
    kind: &ContactKind,
) -> Result<bool, CliError> {
    if kind.table == PHONE.table {
        return phone_owned_by_other(conn, person_id, normalized);
    }
    Ok(conn.query_row(
        &format!(
            "SELECT EXISTS(
               SELECT 1
               FROM people p
               LEFT JOIN {table} h ON h.person_id = p.id
               WHERE p.archived_at IS NULL
                 AND p.id <> ?1
                 AND (h.{normalized_col} = ?2 OR {primary_expr} = ?2)
             )",
            table = kind.table,
            normalized_col = kind.normalized_col,
            primary_expr = kind.primary_normalized_sql,
        ),
        params![person_id, normalized],
        |row| row.get(0),
    )?)
}

/// The first *active* person other than `exclude_a` / `exclude_b` that owns
/// `normalized` on this channel (via a handle row or the denormalized primary
/// column), if any. Person merge uses this to avoid handing a contact to a second
/// active owner.
pub(super) fn active_contact_owner_excluding(
    conn: &Connection,
    is_email: bool,
    normalized: &str,
    exclude_a: &str,
    exclude_b: &str,
) -> Result<Option<String>, CliError> {
    let kind = if is_email { &EMAIL } else { &PHONE };
    Ok(conn
        .query_row(
            &format!(
                "SELECT p.id
                 FROM people p
                 LEFT JOIN {table} h ON h.person_id = p.id
                 WHERE p.archived_at IS NULL
                   AND p.id <> ?1
                   AND p.id <> ?2
                   AND (h.{normalized_col} = ?3 OR {primary_expr} = ?3)
                 LIMIT 1",
                table = kind.table,
                normalized_col = kind.normalized_col,
                primary_expr = kind.primary_normalized_sql,
            ),
            params![exclude_a, exclude_b, normalized],
            |row| row.get(0),
        )
        .optional()?)
}

/// Whether any *other* active person already owns `normalized_email` (via a
/// `person_emails` row or `people.primary_email`).
pub(crate) fn email_owned_by_other(
    conn: &Connection,
    person_id: &str,
    normalized_email: &str,
) -> Result<bool, CliError> {
    handle_owned_by_other(conn, person_id, normalized_email, &EMAIL)
}

/// Whether any *other* active person already owns `normalized_phone` (via a
/// `person_phones` row or `people.primary_phone`). Avoids relying on the custom
/// `normalize_phone` SQLite UDF so it works on raw `brain_schema` connections.
pub(crate) fn phone_owned_by_other(
    conn: &Connection,
    person_id: &str,
    normalized_phone: &str,
) -> Result<bool, CliError> {
    let owned_in_table: bool = conn.query_row(
        "SELECT EXISTS(
           SELECT 1
           FROM person_phones h
           JOIN people p ON p.id = h.person_id
           WHERE p.archived_at IS NULL
             AND p.id <> ?1
             AND h.normalized_phone = ?2
         )",
        params![person_id, normalized_phone],
        |row| row.get(0),
    )?;
    if owned_in_table {
        return Ok(true);
    }
    let mut stmt = conn.prepare(
        "SELECT primary_phone
         FROM people
         WHERE archived_at IS NULL
           AND id <> ?1
           AND primary_phone IS NOT NULL
           AND trim(primary_phone) <> ''",
    )?;
    let mut rows = stmt.query(params![person_id])?;
    while let Some(row) = rows.next()? {
        let primary: Option<String> = row.get(0)?;
        if normalize_phone(primary.as_deref()).as_deref() == Some(normalized_phone) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn active_handle_owners(
    conn: &Connection,
    normalized: &str,
    kind: &ContactKind,
) -> Result<Vec<String>, CliError> {
    let mut stmt = conn.prepare(&format!(
        "SELECT DISTINCT p.id
         FROM people p
         LEFT JOIN {table} h ON h.person_id = p.id
         WHERE p.archived_at IS NULL
           AND (h.{normalized_col} = ?1 OR {primary_expr} = ?1)
         ORDER BY p.id",
        table = kind.table,
        normalized_col = kind.normalized_col,
        primary_expr = kind.primary_normalized_sql,
    ))?;
    let rows = stmt.query_map(params![normalized], |row| row.get::<_, String>(0))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// Add a contact handle to a person (idempotent on the normalized value), then
/// re-pick the primary. Refuses values already owned by another active person.
fn person_handle_add(
    conn: &mut Connection,
    json_output: bool,
    args: PersonContactArgs,
    kind: &ContactKind,
) -> Result<(), CliError> {
    require_record(conn, "person", args.person_id)?;
    let display = normalize_optional(Some(args.value))
        .ok_or_else(|| CliError::Runtime(kind.blank_error.into()))?;
    let normalized = (kind.normalize)(Some(&display))
        .ok_or_else(|| CliError::Runtime(kind.normalize_error.into()))?;
    if let Some(validate) = kind.validate {
        if !validate(&normalized) {
            return Err(CliError::Runtime(kind.validate_error.into()));
        }
    }
    let tx = conn.transaction()?;
    if handle_owned_by_other(&tx, args.person_id, &normalized, kind)? {
        return Err(CliError::Runtime(format!(
            "{} {normalized} is already owned by another active person",
            kind.noun
        )));
    }
    let existed: bool = tx.query_row(
        &format!(
            "SELECT EXISTS(SELECT 1 FROM {table} WHERE person_id = ?1 AND {normalized_col} = ?2)",
            table = kind.table,
            normalized_col = kind.normalized_col,
        ),
        params![args.person_id, normalized],
        |row| row.get(0),
    )?;
    if !existed {
        tx.execute(
            &format!(
                "INSERT INTO {table} (id, person_id, {value_col}, {normalized_col}, is_primary)
                 VALUES (?1,?2,?3,?4,0)",
                table = kind.table,
                value_col = kind.value_col,
                normalized_col = kind.normalized_col,
            ),
            params![new_id(), args.person_id, display, normalized],
        )?;
    }
    normalize_primary_handle(&tx, args.person_id, kind)?;
    let relink = super::super::participants::relink_participants_for_handle(
        &tx,
        &normalized,
        args.person_id,
        None,
        false,
        Some(&display),
        None,
    )?;
    tx.commit()?;
    if json_output {
        let mut obj = match handle_json(
            kind,
            args.person_id,
            &normalized,
            "created",
            json!(!existed),
        ) {
            Value::Object(map) => map,
            _ => Map::new(),
        };
        obj.insert("participantsRelinked".into(), json!(relink.updated_rows));
        obj.insert("participantsMerged".into(), json!(relink.merged_rows));
        print_json(&Value::Object(obj))
    } else {
        println!("{} {normalized}", kind.noun);
        Ok(())
    }
}

/// Remove a contact handle from a person, clear the primary column if it pointed
/// at the removed value, then re-pick the primary.
fn person_handle_remove(
    conn: &mut Connection,
    json_output: bool,
    args: PersonContactArgs,
    kind: &ContactKind,
) -> Result<(), CliError> {
    require_record(conn, "person", args.person_id)?;
    let normalized = (kind.normalize)(Some(args.value))
        .ok_or_else(|| CliError::Runtime(kind.normalize_error.into()))?;
    let tx = conn.transaction()?;
    let changed = tx.execute(
        &format!(
            "DELETE FROM {table} WHERE person_id = ?1 AND {normalized_col} = ?2",
            table = kind.table,
            normalized_col = kind.normalized_col,
        ),
        params![args.person_id, normalized],
    )?;
    let cleared = clear_primary_column(&tx, args.person_id, &normalized, kind)?;
    let changed = changed.max(usize::from(cleared));
    normalize_primary_handle(&tx, args.person_id, kind)?;
    tx.commit()?;
    if json_output {
        print_json(&handle_json(
            kind,
            args.person_id,
            &normalized,
            "removed",
            json!(changed),
        ))
    } else {
        println!("removed {} {normalized}", kind.noun);
        Ok(())
    }
}

/// Build the `{kind, personId, <noun>, <status_key>}` JSON payload shared by the
/// add/remove handlers (the value key is the channel noun, e.g. `"email"`).
fn handle_json(
    kind: &ContactKind,
    person_id: &str,
    normalized: &str,
    status_key: &str,
    status_value: Value,
) -> Value {
    let mut obj = Map::new();
    obj.insert("kind".into(), json!(kind.json_kind));
    obj.insert("personId".into(), json!(person_id));
    obj.insert(kind.noun.into(), json!(normalized));
    obj.insert(status_key.into(), status_value);
    Value::Object(obj)
}

/// Add an email handle to a person.
pub fn person_email_add(
    conn: &mut Connection,
    json_output: bool,
    args: PersonContactArgs,
) -> Result<(), CliError> {
    person_handle_add(conn, json_output, args, &EMAIL)
}

/// Remove an email handle from a person.
pub fn person_email_remove(
    conn: &mut Connection,
    json_output: bool,
    args: PersonContactArgs,
) -> Result<(), CliError> {
    person_handle_remove(conn, json_output, args, &EMAIL)
}

/// Add a phone handle to a person.
pub fn person_phone_add(
    conn: &mut Connection,
    json_output: bool,
    args: PersonContactArgs,
) -> Result<(), CliError> {
    person_handle_add(conn, json_output, args, &PHONE)
}

/// Remove a phone handle from a person.
pub fn person_phone_remove(
    conn: &mut Connection,
    json_output: bool,
    args: PersonContactArgs,
) -> Result<(), CliError> {
    person_handle_remove(conn, json_output, args, &PHONE)
}

struct HandleMoveRequest<'a> {
    raw_value: &'a str,
    from_person_id: &'a str,
    to_person_id: &'a str,
    relink_participants: bool,
    json_kind: &'static str,
    rows_moved_key: &'static str,
    attached_key: &'static str,
}

fn repair_person_handle_move(
    conn: &mut Connection,
    json_output: bool,
    req: HandleMoveRequest<'_>,
    kind: &ContactKind,
) -> Result<(), CliError> {
    let display = normalize_optional(Some(req.raw_value))
        .ok_or_else(|| CliError::Runtime(kind.blank_error.into()))?;
    let normalized = (kind.normalize)(Some(&display))
        .ok_or_else(|| CliError::Runtime(kind.normalize_error.into()))?;
    if let Some(validate) = kind.validate {
        if !validate(&normalized) {
            return Err(CliError::Runtime(kind.validate_error.into()));
        }
    }

    let tx = conn.transaction()?;
    require_record(&tx, "person", req.from_person_id)?;
    require_record(&tx, "person", req.to_person_id)?;
    if req.from_person_id == req.to_person_id {
        return Err(CliError::Runtime(
            "--from and --to must be different people".into(),
        ));
    }

    let owners = active_handle_owners(&tx, &normalized, kind)?;
    let outside_owners: Vec<String> = owners
        .iter()
        .filter(|owner| owner.as_str() != req.from_person_id && owner.as_str() != req.to_person_id)
        .cloned()
        .collect();
    if !outside_owners.is_empty() {
        return Err(CliError::Runtime(format!(
            "{} {normalized} is also owned by active person(s): {}",
            kind.noun,
            outside_owners.join(", ")
        )));
    }
    if !owners.iter().any(|owner| owner == req.from_person_id) {
        return Err(CliError::Runtime(format!(
            "person {} does not own {} {normalized}",
            req.from_person_id, kind.noun
        )));
    }

    let stored_value: String = tx
        .query_row(
            &format!(
                "SELECT {value_col} FROM {table}
                 WHERE person_id = ?1 AND {normalized_col} = ?2
                 ORDER BY is_primary DESC, created_at ASC, id ASC
                 LIMIT 1",
                value_col = kind.value_col,
                table = kind.table,
                normalized_col = kind.normalized_col,
            ),
            params![req.from_person_id, normalized],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or_else(|| display.clone());
    let deleted_rows = tx.execute(
        &format!(
            "DELETE FROM {table} WHERE person_id = ?1 AND {normalized_col} = ?2",
            table = kind.table,
            normalized_col = kind.normalized_col,
        ),
        params![req.from_person_id, normalized],
    )?;
    clear_primary_column(&tx, req.from_person_id, &normalized, kind)?;
    normalize_primary_handle(&tx, req.from_person_id, kind)?;

    let existed_on_target: bool = tx.query_row(
        &format!(
            "SELECT EXISTS(
               SELECT 1 FROM {table}
               WHERE person_id = ?1 AND {normalized_col} = ?2
             )",
            table = kind.table,
            normalized_col = kind.normalized_col,
        ),
        params![req.to_person_id, normalized],
        |row| row.get(0),
    )?;
    if !existed_on_target {
        tx.execute(
            &format!(
                "INSERT INTO {table} (id, person_id, {value_col}, {normalized_col}, is_primary)
                 VALUES (?1,?2,?3,?4,0)",
                table = kind.table,
                value_col = kind.value_col,
                normalized_col = kind.normalized_col,
            ),
            params![new_id(), req.to_person_id, stored_value, normalized],
        )?;
    }
    normalize_primary_handle(&tx, req.to_person_id, kind)?;

    let relink = if req.relink_participants {
        super::super::participants::relink_participants_for_handle(
            &tx,
            &normalized,
            req.to_person_id,
            Some(req.from_person_id),
            false,
            Some(&stored_value),
            None,
        )?
    } else {
        super::super::participants::RelinkResult::default()
    };
    tx.commit()?;

    if json_output {
        let mut obj = Map::new();
        obj.insert("kind".into(), json!(req.json_kind));
        obj.insert(kind.noun.into(), json!(normalized));
        obj.insert("fromPersonId".into(), json!(req.from_person_id));
        obj.insert("toPersonId".into(), json!(req.to_person_id));
        obj.insert(req.rows_moved_key.into(), json!(deleted_rows));
        obj.insert(req.attached_key.into(), json!(!existed_on_target));
        obj.insert("participantsRelinked".into(), json!(relink.updated_rows));
        obj.insert("participantsMerged".into(), json!(relink.merged_rows));
        print_json(&Value::Object(obj))
    } else {
        println!(
            "{} {} moved {} -> {} ({} participant rows relinked)",
            kind.noun, normalized, req.from_person_id, req.to_person_id, relink.updated_rows
        );
        Ok(())
    }
}

pub fn repair_person_email_move(
    conn: &mut Connection,
    json_output: bool,
    args: PersonEmailMoveArgs,
) -> Result<(), CliError> {
    repair_person_handle_move(
        conn,
        json_output,
        HandleMoveRequest {
            raw_value: args.email,
            from_person_id: args.from_person_id,
            to_person_id: args.to_person_id,
            relink_participants: args.relink_participants,
            json_kind: "person_email_move",
            rows_moved_key: "emailRowsMoved",
            attached_key: "emailAttached",
        },
        &EMAIL,
    )
}

pub fn repair_person_phone_move(
    conn: &mut Connection,
    json_output: bool,
    args: PersonPhoneMoveArgs,
) -> Result<(), CliError> {
    repair_person_handle_move(
        conn,
        json_output,
        HandleMoveRequest {
            raw_value: args.phone,
            from_person_id: args.from_person_id,
            to_person_id: args.to_person_id,
            relink_participants: args.relink_participants,
            json_kind: "person_phone_move",
            rows_moved_key: "phoneRowsMoved",
            attached_key: "phoneAttached",
        },
        &PHONE,
    )
}
