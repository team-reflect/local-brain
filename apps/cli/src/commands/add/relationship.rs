//! `brain add relationship` and MCP `brain_add_relationship`: upsert an explicit
//! durable person-to-person relationship in `person_relationships`.

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::{json, Value};

use super::identity::source_id;
use super::text::normalize_optional;
use crate::commands::record_ref::parse_record_ref;
use crate::commands::{parse_evidence_ref, to_like_pattern_lower, EvidenceLocator};
use crate::error::CliError;
use crate::id::new_id;
use crate::output::print_json;

/// Canonical directed relationship kinds whose default direction is `directed`.
pub(crate) const DIRECTED_RELATIONSHIP_KINDS: &[&str] = &[
    "introduced_by",
    "reports_to",
    "mentor",
    "advisor",
    "investor",
];

/// Normalize a relationship kind to lowercase `snake_case`. Rejects blank input.
pub(crate) fn normalize_relationship_kind(raw: &str) -> Result<String, CliError> {
    let mut out = String::new();
    let mut prev_underscore = true;
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_underscore = false;
        } else if !prev_underscore {
            out.push('_');
            prev_underscore = true;
        }
    }
    let normalized = out.trim_matches('_').to_string();
    if normalized.is_empty() {
        return Err(CliError::Runtime(
            "relationship --kind cannot be blank".into(),
        ));
    }
    Ok(normalized)
}

/// Default direction for a normalized relationship kind.
pub(crate) fn default_direction_for_kind(kind: &str) -> &'static str {
    if DIRECTED_RELATIONSHIP_KINDS.contains(&kind) {
        "directed"
    } else {
        "undirected"
    }
}

/// Default 1..=5 closeness strength for a normalized relationship kind.
/// Kept in lockstep with `relationship_strengths` in `0008_person_relationships.sql`
/// and TypeScript `defaultStrengthForKind`.
pub(crate) fn default_strength_for_kind(kind: &str) -> i64 {
    match kind {
        "spouse" | "partner" | "family" | "close_friend" => 5,
        "cofounder" | "friend" => 4,
        "knows" => 2,
        _ => 3,
    }
}

/// Validate an ISO calendar date (`YYYY-MM-DD`) including leap-year bounds.
fn validate_iso_date(raw: &str, flag: &str) -> Result<String, CliError> {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    let valid_shape = bytes.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes[0..4].iter().all(u8::is_ascii_digit)
        && bytes[5..7].iter().all(u8::is_ascii_digit)
        && bytes[8..10].iter().all(u8::is_ascii_digit);
    if !valid_shape {
        return Err(CliError::Runtime(format!(
            "{flag} must be a valid YYYY-MM-DD date (got '{trimmed}')"
        )));
    }
    let year: u32 = trimmed[0..4].parse().unwrap_or(0);
    let month: u32 = trimmed[5..7].parse().unwrap_or(0);
    let day: u32 = trimmed[8..10].parse().unwrap_or(0);
    let leap = (year.is_multiple_of(4) && !year.is_multiple_of(100)) || year.is_multiple_of(400);
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if leap {
                29
            } else {
                28
            }
        }
        _ => 0,
    };
    if day < 1 || day > max_day {
        return Err(CliError::Runtime(format!(
            "{flag} must be a valid calendar date in YYYY-MM-DD format (got '{trimmed}')"
        )));
    }
    Ok(trimmed.to_string())
}

/// Delete a relationship-owned `evidence_refs` row when no `person_relationships`
/// row references it anymore.
pub(crate) fn cleanup_orphan_relationship_evidence(
    conn: &Connection,
    evidence_ref_id: &str,
) -> Result<(), CliError> {
    conn.execute(
        "DELETE FROM evidence_refs
         WHERE id = ?1
           AND note LIKE 'relationship:%'
           AND NOT EXISTS (
             SELECT 1 FROM person_relationships WHERE evidence_ref_id = ?1
           )",
        params![evidence_ref_id],
    )?;
    Ok(())
}

fn normalize_direction(raw: Option<&str>, kind: &str) -> Result<&'static str, CliError> {
    match normalize_optional(raw) {
        None => Ok(default_direction_for_kind(kind)),
        Some(value) => match value.to_lowercase().as_str() {
            "undirected" => Ok("undirected"),
            "directed" => Ok("directed"),
            other => Err(CliError::Runtime(format!(
                "invalid --direction '{other}' (expected 'undirected' or 'directed')"
            ))),
        },
    }
}

/// Resolve an active (non-archived) person by `"self"`, `person:<id>`, exact ID,
/// email (primary or `person_emails`), or name/prefix/substring.
pub(crate) fn resolve_active_person_id(conn: &Connection, raw: &str) -> Result<String, CliError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(CliError::Runtime("person reference cannot be blank".into()));
    }
    let explicit_prefix = trimmed.strip_prefix("person:").is_some();
    let key = trimmed
        .strip_prefix("person:")
        .map(str::trim)
        .unwrap_or(trimmed);
    if key.is_empty() {
        return Err(CliError::Runtime(format!(
            "invalid person reference '{raw}' (empty id)"
        )));
    }
    if !explicit_prefix && key.eq_ignore_ascii_case("self") {
        return conn
            .query_row(
                "SELECT id FROM people WHERE is_self = 1 AND archived_at IS NULL LIMIT 1",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .ok_or_else(|| {
                CliError::NotFound("self person not found (run `brain self set ...`)".into())
            });
    }
    if let Some(id) = conn
        .query_row(
            "SELECT id FROM people WHERE id = ?1 AND archived_at IS NULL LIMIT 1",
            params![key],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    {
        return Ok(id);
    }
    if explicit_prefix {
        return Err(CliError::NotFound(format!("person '{raw}' not found")));
    }
    let lower = key.to_lowercase();
    let mut exact_stmt = conn.prepare(
        "SELECT p.id, p.full_name
         FROM people p
         WHERE p.archived_at IS NULL
           AND (
             lower(p.full_name) = ?1
             OR lower(COALESCE(p.preferred_name, '')) = ?1
             OR lower(COALESCE(p.primary_email, '')) = ?1
             OR EXISTS (
               SELECT 1 FROM person_emails pe
               WHERE pe.person_id = p.id AND pe.normalized_email = ?1
             )
           )
         ORDER BY (lower(p.full_name) = ?1) DESC,
                  COALESCE(p.last_interaction_at, p.updated_at) DESC,
                  p.updated_at DESC,
                  p.id ASC
         LIMIT 5",
    )?;
    let exact_matches: Vec<(String, String)> = exact_stmt
        .query_map(params![&lower], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    if exact_matches.len() == 1 {
        return Ok(exact_matches[0].0.clone());
    }
    if exact_matches.len() > 1 {
        let choices = exact_matches
            .iter()
            .map(|(id, name)| format!("{name} ({id})"))
            .collect::<Vec<_>>()
            .join(", ");
        return Err(CliError::Runtime(format!(
            "ambiguous person reference '{raw}' matched multiple people: {choices}; specify by person:<id> or email"
        )));
    }
    // Check prefix and substring matches across active people, rejecting
    // ambiguity before falling back to single-row lookup.
    let prefix_pat = format!("{lower}%");
    let mut prefix_stmt = conn.prepare(
        "SELECT id, full_name
         FROM people
         WHERE archived_at IS NULL
           AND (lower(full_name) LIKE ?1 OR lower(COALESCE(preferred_name, '')) LIKE ?1)
         ORDER BY full_name ASC, id ASC
         LIMIT 5",
    )?;
    let prefix_matches: Vec<(String, String)> = prefix_stmt
        .query_map(params![&prefix_pat], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    if prefix_matches.len() == 1 {
        return Ok(prefix_matches[0].0.clone());
    }
    if prefix_matches.len() > 1 {
        let choices = prefix_matches
            .iter()
            .map(|(id, name)| format!("{name} ({id})"))
            .collect::<Vec<_>>()
            .join(", ");
        return Err(CliError::Runtime(format!(
            "ambiguous person reference '{raw}' matched multiple people: {choices}; specify by person:<id> or email"
        )));
    }
    let contains_pat = format!("%{lower}%");
    let mut contains_stmt = conn.prepare(
        "SELECT id, full_name
         FROM people
         WHERE archived_at IS NULL
           AND (lower(full_name) LIKE ?1 OR lower(COALESCE(preferred_name, '')) LIKE ?1)
         ORDER BY full_name ASC, id ASC
         LIMIT 5",
    )?;
    let contains_matches: Vec<(String, String)> = contains_stmt
        .query_map(params![&contains_pat], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    if contains_matches.len() == 1 {
        return Ok(contains_matches[0].0.clone());
    }
    if contains_matches.len() > 1 {
        let choices = contains_matches
            .iter()
            .map(|(id, name)| format!("{name} ({id})"))
            .collect::<Vec<_>>()
            .join(", ");
        return Err(CliError::Runtime(format!(
            "ambiguous person reference '{raw}' matched multiple people: {choices}; specify by person:<id> or email"
        )));
    }
    Err(CliError::NotFound(format!("person '{raw}' not found")))
}

fn resolve_evidence_ref_id(
    conn: &Connection,
    raw: Option<&str>,
    from_person_id: &str,
    to_person_id: &str,
    kind: &str,
) -> Result<Option<String>, CliError> {
    let Some(raw) = normalize_optional(raw) else {
        return Ok(None);
    };

    // Allow passing an existing `evidence_refs.id` directly.
    if let Some(existing_id) = conn
        .query_row(
            "SELECT id FROM evidence_refs WHERE id = ?1 LIMIT 1",
            params![&raw],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    {
        return Ok(Some(existing_id));
    }

    let chunk_id = if let Some(rest) = raw.strip_prefix("chunk:") {
        let cid = rest.trim();
        if cid.is_empty() {
            return Err(CliError::Runtime(format!(
                "invalid --evidence '{raw}' (empty chunk id)"
            )));
        }
        conn.query_row(
            "SELECT id FROM content_chunks WHERE id = ?1 LIMIT 1",
            params![cid],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .ok_or_else(|| CliError::NotFound(format!("chunk '{cid}' not found")))?
    } else if raw.contains('#') || raw.contains('~') {
        let parsed = parse_evidence_ref(&raw)?;
        match &parsed.locator {
            EvidenceLocator::Chunk(chunk_index) => conn
                .query_row(
                    "SELECT id FROM content_chunks
                     WHERE record_type = ?1 AND record_id = ?2 AND chunk_index = ?3
                     LIMIT 1",
                    params![parsed.record_type, parsed.id, chunk_index],
                    |row| row.get::<_, String>(0),
                )
                .optional()?
                .ok_or_else(|| {
                    CliError::Runtime(format!(
                        "could not find evidence chunk {}:{}#{chunk_index}",
                        parsed.record_type, parsed.id
                    ))
                })?,
            EvidenceLocator::Quote(quote) => {
                let chunk = match to_like_pattern_lower(quote) {
                    Some(pattern) => conn
                        .query_row(
                            "SELECT id FROM content_chunks
                             WHERE record_type = ?1 AND record_id = ?2
                               AND lower(text) LIKE ?3 ESCAPE '\\'
                             ORDER BY chunk_index ASC
                             LIMIT 1",
                            params![parsed.record_type, parsed.id, pattern],
                            |row| row.get::<_, String>(0),
                        )
                        .optional()?,
                    None => None,
                };
                chunk.ok_or_else(|| {
                    CliError::Runtime(format!(
                        "could not find a {}:{} chunk containing quote {quote:?}",
                        parsed.record_type, parsed.id
                    ))
                })?
            }
        }
    } else if raw.contains(':') {
        let (record_type, record_id) = parse_record_ref(&raw, "evidence")?;
        conn.query_row(
            "SELECT id FROM content_chunks
             WHERE record_type = ?1 AND record_id = ?2
             ORDER BY chunk_index ASC
             LIMIT 1",
            params![&record_type, &record_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .ok_or_else(|| {
            CliError::Runtime(format!(
                "could not find a content chunk for evidence record {record_type}:{record_id}"
            ))
        })?
    } else {
        return Err(CliError::Runtime(format!(
            "invalid --evidence '{raw}' (expected record_type:id, record_type:id#chunk, record_type:id~quote, or chunk:id)"
        )));
    };

    let note = format!("relationship:{kind}:{to_person_id}");
    if let Some(existing_id) = conn
        .query_row(
            "SELECT id FROM evidence_refs
             WHERE subject_type = 'person'
               AND subject_id = ?1
               AND chunk_id = ?2
               AND note = ?3
             LIMIT 1",
            params![from_person_id, &chunk_id, &note],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    {
        return Ok(Some(existing_id));
    }
    let evidence_id = new_id();
    conn.execute(
        "INSERT INTO evidence_refs (id, subject_type, subject_id, chunk_id, note)
         VALUES (?1, 'person', ?2, ?3, ?4)",
        params![&evidence_id, from_person_id, &chunk_id, &note],
    )?;
    Ok(Some(evidence_id))
}

pub struct AddRelationshipArgs<'a> {
    pub from: &'a str,
    pub to: &'a str,
    pub kind: &'a str,
    pub direction: Option<&'a str>,
    pub strength: Option<i64>,
    pub confidence: Option<f64>,
    pub started_on: Option<&'a str>,
    pub ended_on: Option<&'a str>,
    pub notes: Option<&'a str>,
    pub source_slug: Option<&'a str>,
    pub evidence: Option<&'a str>,
}

/// One stored `person_relationships` row.
pub(super) struct PersonRelationshipRow {
    pub(super) id: String,
    pub(super) from_person_id: String,
    pub(super) to_person_id: String,
    pub(super) kind: String,
    pub(super) direction: String,
    pub(super) strength: Option<i64>,
    pub(super) confidence: Option<f64>,
    pub(super) started_on: Option<String>,
    pub(super) ended_on: Option<String>,
    pub(super) notes: Option<String>,
    pub(super) evidence_ref_id: Option<String>,
    pub(super) source_id: Option<String>,
}

impl PersonRelationshipRow {
    /// The select list [`from_row`](Self::from_row) expects.
    pub(super) const COLUMNS: &'static str =
        "id, from_person_id, to_person_id, kind, direction, strength, confidence,
         started_on, ended_on, notes, evidence_ref_id, source_id";

    pub(super) fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get(0)?,
            from_person_id: row.get(1)?,
            to_person_id: row.get(2)?,
            kind: row.get(3)?,
            direction: row.get(4)?,
            strength: row.get(5)?,
            confidence: row.get(6)?,
            started_on: row.get(7)?,
            ended_on: row.get(8)?,
            notes: row.get(9)?,
            evidence_ref_id: row.get(10)?,
            source_id: row.get(11)?,
        })
    }
}

/// The stored endpoint order: undirected pairs keep the smaller id first so each
/// pair has one canonical row; directed pairs keep their direction.
pub(super) fn canonical_endpoints(from: String, to: String, direction: &str) -> (String, String) {
    if direction == "undirected" && from > to {
        (to, from)
    } else {
        (from, to)
    }
}

/// Upsert an explicit person-to-person relationship and return the saved record
/// as camelCase JSON. Shared by `brain add relationship` and MCP
/// `brain_add_relationship`.
pub fn add_relationship_value(
    conn: &mut Connection,
    args: AddRelationshipArgs<'_>,
) -> Result<Value, CliError> {
    let kind = normalize_relationship_kind(args.kind)?;
    let direction = normalize_direction(args.direction, &kind)?;
    if let Some(strength) = args.strength {
        if !(1..=5).contains(&strength) {
            return Err(CliError::Runtime(format!(
                "--strength must be between 1 and 5 (got {strength})"
            )));
        }
    }
    if let Some(confidence) = args.confidence {
        if !confidence.is_finite() || !(0.0..=1.0).contains(&confidence) {
            return Err(CliError::Runtime(format!(
                "--confidence must be between 0.0 and 1.0 (got {confidence})"
            )));
        }
    }

    let explicit_direction = normalize_optional(args.direction).is_some();
    let started_on = match normalize_optional(args.started_on) {
        Some(raw) => Some(validate_iso_date(&raw, "--started-on")?),
        None => None,
    };
    let ended_on = match normalize_optional(args.ended_on) {
        Some(raw) => Some(validate_iso_date(&raw, "--ended-on")?),
        None => None,
    };
    if let (Some(s), Some(e)) = (started_on.as_deref(), ended_on.as_deref()) {
        if e < s {
            return Err(CliError::Runtime(format!(
                "--ended-on ({e}) cannot be earlier than --started-on ({s})"
            )));
        }
    }
    let notes = normalize_optional(args.notes);

    let tx = conn.transaction()?;
    let resolved_from = resolve_active_person_id(&tx, args.from)?;
    let resolved_to = resolve_active_person_id(&tx, args.to)?;
    if resolved_from == resolved_to {
        return Err(CliError::Runtime(
            "cannot create a relationship from a person to themselves".into(),
        ));
    }

    let (mut from_person_id, mut to_person_id) =
        canonical_endpoints(resolved_from.clone(), resolved_to.clone(), direction);

    let resolved_source_id = source_id(&tx, args.source_slug)?;

    let columns = PersonRelationshipRow::COLUMNS;
    let existing: Option<PersonRelationshipRow> = tx
        .query_row(
            &format!(
                "SELECT {columns} FROM person_relationships
                 WHERE from_person_id = ?1 AND to_person_id = ?2 AND kind = ?3
                 LIMIT 1"
            ),
            params![&from_person_id, &to_person_id, &kind],
            PersonRelationshipRow::from_row,
        )
        .optional()?;

    // For undirected relationships, also detect a legacy reverse-ordered
    // undirected row (never matching a stored directed row). When direction was
    // omitted, also detect a previously stored undirected row for a normally
    // directed kind so omitted direction preserves the override.
    let existing = match existing {
        Some(row) => Some(row),
        None if direction == "undirected" => tx
            .query_row(
                &format!(
                    "SELECT {columns} FROM person_relationships
                     WHERE from_person_id = ?1
                       AND to_person_id = ?2
                       AND kind = ?3
                       AND direction = 'undirected'
                     LIMIT 1"
                ),
                params![&to_person_id, &from_person_id, &kind],
                PersonRelationshipRow::from_row,
            )
            .optional()?,
        None if !explicit_direction => tx
            .query_row(
                &format!(
                    "SELECT {columns} FROM person_relationships
                     WHERE kind = ?3
                       AND direction = 'undirected'
                       AND (
                         (from_person_id = ?1 AND to_person_id = ?2)
                         OR (from_person_id = ?2 AND to_person_id = ?1)
                       )
                     LIMIT 1"
                ),
                params![&resolved_from, &resolved_to, &kind],
                PersonRelationshipRow::from_row,
            )
            .optional()?,
        None => None,
    };

    let (id, created, updated) = match existing {
        Some(prev) => {
            let effective_direction = if explicit_direction {
                direction
            } else {
                prev.direction.as_str()
            };
            if effective_direction == "undirected" {
                (from_person_id, to_person_id) =
                    canonical_endpoints(resolved_from, resolved_to, effective_direction);
            } else if !explicit_direction {
                from_person_id = prev.from_person_id.clone();
                to_person_id = prev.to_person_id.clone();
            }
            let evidence_ref_id =
                resolve_evidence_ref_id(&tx, args.evidence, &from_person_id, &to_person_id, &kind)?;
            let next_strength = args.strength.or(prev.strength);
            let next_confidence = args.confidence.or(prev.confidence);
            let next_started_on = started_on.as_deref().or(prev.started_on.as_deref());
            let next_ended_on = ended_on.as_deref().or(prev.ended_on.as_deref());
            if let (Some(s), Some(e)) = (next_started_on, next_ended_on) {
                if e < s {
                    return Err(CliError::Runtime(format!(
                        "--ended-on ({e}) cannot be earlier than --started-on ({s})"
                    )));
                }
            }
            let next_notes = notes.as_deref().or(prev.notes.as_deref());
            let next_evidence_ref_id = evidence_ref_id
                .as_deref()
                .or(prev.evidence_ref_id.as_deref());
            let next_source_id = resolved_source_id.as_deref().or(prev.source_id.as_deref());

            let unchanged = from_person_id == prev.from_person_id
                && to_person_id == prev.to_person_id
                && effective_direction == prev.direction
                && next_strength == prev.strength
                && next_confidence == prev.confidence
                && next_started_on == prev.started_on.as_deref()
                && next_ended_on == prev.ended_on.as_deref()
                && next_notes == prev.notes.as_deref()
                && next_evidence_ref_id == prev.evidence_ref_id.as_deref()
                && next_source_id == prev.source_id.as_deref();

            if unchanged {
                (prev.id, false, false)
            } else {
                tx.execute(
                    "UPDATE person_relationships
                     SET from_person_id = ?2,
                         to_person_id = ?3,
                         direction = ?4,
                         strength = ?5,
                         confidence = ?6,
                         started_on = ?7,
                         ended_on = ?8,
                         notes = ?9,
                         evidence_ref_id = ?10,
                         source_id = ?11,
                         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                     WHERE id = ?1",
                    params![
                        &prev.id,
                        &from_person_id,
                        &to_person_id,
                        effective_direction,
                        next_strength,
                        next_confidence,
                        next_started_on,
                        next_ended_on,
                        next_notes,
                        next_evidence_ref_id,
                        next_source_id,
                    ],
                )?;
                if let (Some(old_ev), Some(new_ev)) =
                    (prev.evidence_ref_id.as_deref(), next_evidence_ref_id)
                {
                    if old_ev != new_ev {
                        cleanup_orphan_relationship_evidence(&tx, old_ev)?;
                    }
                }
                (prev.id, false, true)
            }
        }
        None => {
            let evidence_ref_id =
                resolve_evidence_ref_id(&tx, args.evidence, &from_person_id, &to_person_id, &kind)?;
            let id = new_id();
            tx.execute(
                "INSERT INTO person_relationships
                   (id, from_person_id, to_person_id, kind, direction, strength,
                    confidence, started_on, ended_on, notes, evidence_ref_id, source_id)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                params![
                    &id,
                    &from_person_id,
                    &to_person_id,
                    &kind,
                    direction,
                    args.strength,
                    args.confidence,
                    started_on.as_deref(),
                    ended_on.as_deref(),
                    notes.as_deref(),
                    evidence_ref_id.as_deref(),
                    resolved_source_id.as_deref(),
                ],
            )?;
            (id, true, false)
        }
    };

    let saved: Value = tx.query_row(
        "SELECT pr.id,
                pr.from_person_id,
                pf.full_name,
                pr.to_person_id,
                pt.full_name,
                pr.kind,
                pr.direction,
                pr.strength,
                pr.confidence,
                pr.started_on,
                pr.ended_on,
                pr.notes,
                pr.evidence_ref_id,
                pr.source_id,
                pr.created_at,
                pr.updated_at
         FROM person_relationships pr
         JOIN people pf ON pf.id = pr.from_person_id
         JOIN people pt ON pt.id = pr.to_person_id
         WHERE pr.id = ?1",
        params![&id],
        |row| {
            let saved_kind: String = row.get(5)?;
            let explicit_strength: Option<i64> = row.get(7)?;
            let effective_strength =
                explicit_strength.unwrap_or_else(|| default_strength_for_kind(&saved_kind));
            Ok(json!({
                "kind": "relationship",
                "id": row.get::<_, String>(0)?,
                "created": created,
                "updated": updated,
                "fromPersonId": row.get::<_, String>(1)?,
                "fromPersonName": row.get::<_, String>(2)?,
                "toPersonId": row.get::<_, String>(3)?,
                "toPersonName": row.get::<_, String>(4)?,
                "relationshipKind": saved_kind,
                "direction": row.get::<_, String>(6)?,
                "strength": explicit_strength,
                "effectiveStrength": effective_strength,
                "confidence": row.get::<_, Option<f64>>(8)?,
                "startedOn": row.get::<_, Option<String>>(9)?,
                "endedOn": row.get::<_, Option<String>>(10)?,
                "notes": row.get::<_, Option<String>>(11)?,
                "evidenceRefId": row.get::<_, Option<String>>(12)?,
                "sourceId": row.get::<_, Option<String>>(13)?,
                "createdAt": row.get::<_, String>(14)?,
                "updatedAt": row.get::<_, String>(15)?,
            }))
        },
    )?;

    tx.commit()?;
    Ok(saved)
}

pub fn add_relationship(
    conn: &mut Connection,
    json_output: bool,
    args: AddRelationshipArgs<'_>,
) -> Result<(), CliError> {
    let saved = add_relationship_value(conn, args)?;
    if json_output {
        print_json(&saved)
    } else {
        let action = if saved["created"].as_bool().unwrap_or(false) {
            "added"
        } else {
            "updated"
        };
        let arrow = if saved["direction"] == "directed" {
            "->"
        } else {
            "<->"
        };
        println!(
            "{action} relationship {} ({} {arrow} {}: {}, strength {}/5)",
            saved["id"].as_str().unwrap_or(""),
            saved["fromPersonName"].as_str().unwrap_or(""),
            saved["toPersonName"].as_str().unwrap_or(""),
            saved["relationshipKind"].as_str().unwrap_or(""),
            saved["effectiveStrength"].as_i64().unwrap_or(3),
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seed_people(conn: &Connection) -> (String, String, String) {
        conn.execute(
            "INSERT INTO people (id, full_name, is_self, primary_email)
             VALUES ('p-00-self', 'Alex Self', 1, 'alex@example.com'),
                    ('p-01-alice', 'Alice Chen', 0, 'alice@example.com'),
                    ('p-02-bob', 'Bob Rivera', 0, 'bob@example.com')",
            [],
        )
        .unwrap();
        (
            "p-00-self".to_string(),
            "p-01-alice".to_string(),
            "p-02-bob".to_string(),
        )
    }

    #[test]
    fn canonicalizes_undirected_pairs_and_upserts_idempotently() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        let (_, alice, bob) = seed_people(&conn);

        // Pass Bob -> Alice (reverse ID order) for undirected kind.
        let first = add_relationship_value(
            &mut conn,
            AddRelationshipArgs {
                from: "Bob Rivera",
                to: "alice@example.com",
                kind: "Close Friend",
                direction: None,
                strength: None,
                confidence: Some(0.9),
                started_on: Some("2020-01-01"),
                ended_on: None,
                notes: Some("College roommates"),
                source_slug: None,
                evidence: None,
            },
        )
        .unwrap();
        assert_eq!(first["created"], true);
        assert_eq!(first["fromPersonId"], alice);
        assert_eq!(first["toPersonId"], bob);
        assert_eq!(first["relationshipKind"], "close_friend");
        assert_eq!(first["direction"], "undirected");
        assert_eq!(first["effectiveStrength"], 5);

        // Upsert in forward order updates the same row instead of duplicating.
        let second = add_relationship_value(
            &mut conn,
            AddRelationshipArgs {
                from: &alice,
                to: &bob,
                kind: "close-friend",
                direction: None,
                strength: Some(4),
                confidence: None,
                started_on: None,
                ended_on: None,
                notes: None,
                source_slug: None,
                evidence: None,
            },
        )
        .unwrap();
        assert_eq!(second["created"], false);
        assert_eq!(second["updated"], true);
        assert_eq!(second["id"], first["id"]);
        assert_eq!(second["strength"], 4);
        assert_eq!(second["effectiveStrength"], 4);
        assert_eq!(second["notes"], "College roommates");
    }

    #[test]
    fn preserves_direction_for_directed_kinds_and_supports_self_and_evidence() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        let (self_id, alice, bob) = seed_people(&conn);

        conn.execute(
            "INSERT INTO interactions (id, kind, title) VALUES ('int-1', 'email', 'Intro email')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text)
             VALUES ('chk-1', 'interaction', 'int-1', 0, 'Bob introduced Alice to Alex.')",
            [],
        )
        .unwrap();

        // Directed kind `introduced_by` keeps (bob -> alice) even though bob > alice.
        let directed = add_relationship_value(
            &mut conn,
            AddRelationshipArgs {
                from: &bob,
                to: &alice,
                kind: "introduced_by",
                direction: None,
                strength: None,
                confidence: None,
                started_on: None,
                ended_on: None,
                notes: None,
                source_slug: None,
                evidence: Some("interaction:int-1~\"introduced Alice\""),
            },
        )
        .unwrap();
        assert_eq!(directed["direction"], "directed");
        assert_eq!(directed["fromPersonId"], bob);
        assert_eq!(directed["toPersonId"], alice);
        assert!(directed["evidenceRefId"].as_str().is_some());

        // `self` resolves to the active self person and boosts `relationship_strengths`.
        let self_rel = add_relationship_value(
            &mut conn,
            AddRelationshipArgs {
                from: "self",
                to: "Alice Chen",
                kind: "close_friend",
                direction: None,
                strength: None,
                confidence: None,
                started_on: None,
                ended_on: None,
                notes: None,
                source_slug: None,
                evidence: Some("chunk:chk-1"),
            },
        )
        .unwrap();
        assert_eq!(self_rel["fromPersonId"], self_id);
        assert_eq!(self_rel["toPersonId"], alice);
        let rs: Option<i64> = conn
            .query_row(
                "SELECT relationship_strength FROM relationship_strengths WHERE person_id = ?1",
                params![&alice],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(rs, Some(5));
    }

    #[test]
    fn rejects_self_loop_and_invalid_bounds() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        let (_, alice, bob) = seed_people(&conn);

        assert!(add_relationship_value(
            &mut conn,
            AddRelationshipArgs {
                from: &alice,
                to: "Alice Chen",
                kind: "friend",
                direction: None,
                strength: None,
                confidence: None,
                started_on: None,
                ended_on: None,
                notes: None,
                source_slug: None,
                evidence: None,
            },
        )
        .is_err());

        assert!(add_relationship_value(
            &mut conn,
            AddRelationshipArgs {
                from: &alice,
                to: &bob,
                kind: "friend",
                direction: None,
                strength: Some(6),
                confidence: None,
                started_on: None,
                ended_on: None,
                notes: None,
                source_slug: None,
                evidence: None,
            },
        )
        .is_err());

        assert!(add_relationship_value(
            &mut conn,
            AddRelationshipArgs {
                from: &alice,
                to: &bob,
                kind: "friend",
                direction: None,
                strength: None,
                confidence: Some(1.5),
                started_on: None,
                ended_on: None,
                notes: None,
                source_slug: None,
                evidence: None,
            },
        )
        .is_err());

        // Rejects invalid dates and ended_on < started_on.
        assert!(add_relationship_value(
            &mut conn,
            AddRelationshipArgs {
                from: &alice,
                to: &bob,
                kind: "friend",
                direction: None,
                strength: None,
                confidence: None,
                started_on: Some("not-a-date"),
                ended_on: None,
                notes: None,
                source_slug: None,
                evidence: None,
            },
        )
        .is_err());
        assert!(add_relationship_value(
            &mut conn,
            AddRelationshipArgs {
                from: &alice,
                to: &bob,
                kind: "friend",
                direction: None,
                strength: None,
                confidence: None,
                started_on: Some("2026-02-30"),
                ended_on: None,
                notes: None,
                source_slug: None,
                evidence: None,
            },
        )
        .is_err());
        assert!(add_relationship_value(
            &mut conn,
            AddRelationshipArgs {
                from: &alice,
                to: &bob,
                kind: "friend",
                direction: None,
                strength: None,
                confidence: None,
                started_on: Some("2026-10-01"),
                ended_on: Some("2025-01-01"),
                notes: None,
                source_slug: None,
                evidence: None,
            },
        )
        .is_err());
    }

    #[test]
    fn idempotent_reruns_dedupe_evidence_and_unlink_disambiguates_and_cleans_orphans() {
        use super::super::cleanup::{unlink_records, UnlinkArgs};

        let mut conn = brain_schema::open_in_memory().unwrap();
        let (_, alice, bob) = seed_people(&conn);
        conn.execute(
            "INSERT INTO interactions (id, kind, title, occurred_at) VALUES ('int-1', 'email', 'Intro', '2026-06-10T10:00:00Z')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text)
             VALUES ('chk-1', 'interaction', 'int-1', 0, 'Alice and Bob are close friends'),
                    ('chk-2', 'interaction', 'int-1', 1, 'Alice and Bob also worked together')",
            [],
        )
        .unwrap();

        let first = add_relationship_value(
            &mut conn,
            AddRelationshipArgs {
                from: &alice,
                to: &bob,
                kind: "friend",
                direction: None,
                strength: Some(4),
                confidence: None,
                started_on: Some("2024-01-01"),
                ended_on: None,
                notes: Some("Met at conference"),
                source_slug: None,
                evidence: Some("chunk:chk-1"),
            },
        )
        .unwrap();
        assert_eq!(first["created"], true);
        assert_eq!(first["updated"], false);

        // Identical rerun must be a no-op (`updated: false`) and not duplicate evidence_refs.
        let rerun = add_relationship_value(
            &mut conn,
            AddRelationshipArgs {
                from: &alice,
                to: &bob,
                kind: "friend",
                direction: None,
                strength: Some(4),
                confidence: None,
                started_on: Some("2024-01-01"),
                ended_on: None,
                notes: Some("Met at conference"),
                source_slug: None,
                evidence: Some("chunk:chk-1"),
            },
        )
        .unwrap();
        assert_eq!(rerun["created"], false);
        assert_eq!(rerun["updated"], false);
        assert_eq!(rerun["evidenceRefId"], first["evidenceRefId"]);
        let ev_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM evidence_refs", [], |row| row.get(0))
            .unwrap();
        assert_eq!(ev_count, 1);

        // Replacing evidence removes the orphaned prior relationship evidence_refs row.
        let replaced = add_relationship_value(
            &mut conn,
            AddRelationshipArgs {
                from: &alice,
                to: &bob,
                kind: "friend",
                direction: None,
                strength: None,
                confidence: None,
                started_on: None,
                ended_on: None,
                notes: None,
                source_slug: None,
                evidence: Some("chunk:chk-2"),
            },
        )
        .unwrap();
        assert_eq!(replaced["updated"], true);
        assert_ne!(replaced["evidenceRefId"], first["evidenceRefId"]);
        let ev_count_after_replace: i64 = conn
            .query_row("SELECT COUNT(*) FROM evidence_refs", [], |row| row.get(0))
            .unwrap();
        assert_eq!(ev_count_after_replace, 1);

        // Add a second relationship kind between the same pair.
        let second = add_relationship_value(
            &mut conn,
            AddRelationshipArgs {
                from: &alice,
                to: &bob,
                kind: "colleague",
                direction: None,
                strength: Some(3),
                confidence: None,
                started_on: None,
                ended_on: None,
                notes: None,
                source_slug: None,
                evidence: Some("chunk:chk-1"),
            },
        )
        .unwrap();
        assert_eq!(second["created"], true);

        // Ambiguous unlink without --kind or --relationship-id must fail cleanly with flag hint.
        let left_ref = format!("person:{alice}");
        let right_ref = format!("person:{bob}");
        let err = unlink_records(
            &mut conn,
            true,
            UnlinkArgs {
                left: &left_ref,
                right: &right_ref,
                reason: "ambiguous test",
                kind: None,
                relationship_id: None,
            },
        )
        .unwrap_err();
        assert!(err.to_string().contains("--kind"));

        // Unlinking with --kind removes only `colleague` and cleans up its evidence_refs row.
        unlink_records(
            &mut conn,
            true,
            UnlinkArgs {
                left: &left_ref,
                right: &right_ref,
                reason: "remove colleague",
                kind: Some("colleague"),
                relationship_id: None,
            },
        )
        .unwrap();
        let remaining_rels: i64 = conn
            .query_row("SELECT COUNT(*) FROM person_relationships", [], |row| {
                row.get(0)
            })
            .unwrap();
        let remaining_evs: i64 = conn
            .query_row("SELECT COUNT(*) FROM evidence_refs", [], |row| row.get(0))
            .unwrap();
        assert_eq!(remaining_rels, 1);
        assert_eq!(remaining_evs, 1);
    }

    fn relate<'a>(
        from: &'a str,
        to: &'a str,
        kind: &'a str,
        direction: Option<&'a str>,
        strength: Option<i64>,
    ) -> AddRelationshipArgs<'a> {
        AddRelationshipArgs {
            from,
            to,
            kind,
            direction,
            strength,
            confidence: None,
            started_on: None,
            ended_on: None,
            notes: None,
            source_slug: None,
            evidence: None,
        }
    }

    #[test]
    fn omitted_direction_reuses_an_undirected_override_but_explicit_does_not() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        let (_, alice, bob) = seed_people(&conn);
        let stored = add_relationship_value(
            &mut conn,
            relate(&bob, &alice, "mentor", Some("undirected"), None),
        )
        .unwrap();
        assert_eq!(stored["fromPersonId"], alice);

        let again =
            add_relationship_value(&mut conn, relate(&bob, &alice, "mentor", None, Some(4)))
                .unwrap();
        assert_eq!(again["id"], stored["id"]);
        assert_eq!(again["updated"], true);
        assert_eq!(again["direction"], "undirected");
        assert_eq!(again["fromPersonId"], alice);
        assert_eq!(again["toPersonId"], bob);

        let directed = add_relationship_value(
            &mut conn,
            relate(&bob, &alice, "mentor", Some("directed"), None),
        )
        .unwrap();
        assert_eq!(directed["created"], true);
        assert_eq!(directed["fromPersonId"], bob);
    }

    #[test]
    fn upsert_canonicalizes_a_legacy_reverse_ordered_undirected_row() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        let (_, alice, bob) = seed_people(&conn);
        conn.execute(
            "INSERT INTO person_relationships (id, from_person_id, to_person_id, kind, direction)
             VALUES ('legacy', ?1, ?2, 'friend', 'undirected')",
            params![&bob, &alice],
        )
        .unwrap();
        let updated =
            add_relationship_value(&mut conn, relate(&alice, &bob, "friend", None, None)).unwrap();
        assert_eq!(updated["id"], "legacy");
        assert_eq!(updated["created"], false);
        assert_eq!(updated["updated"], true);
        assert_eq!(updated["fromPersonId"], alice);
        assert_eq!(updated["toPersonId"], bob);
    }

    /// `%` and `_` in a name act as LIKE wildcards here, unlike in `brain show`.
    #[test]
    fn person_references_fall_back_to_prefix_then_substring_and_reject_ambiguity() {
        let conn = brain_schema::open_in_memory().unwrap();
        let (self_id, alice, bob) = seed_people(&conn);
        let resolve = |raw: &str| resolve_active_person_id(&conn, raw);

        assert_eq!(resolve(" SELF ").unwrap(), self_id);
        assert_eq!(resolve("person:p-02-bob").unwrap(), bob);
        assert_eq!(resolve("ali").unwrap(), alice, "prefix");
        assert_eq!(resolve("chen").unwrap(), alice, "substring");
        assert_eq!(resolve("b_b").unwrap(), bob, "underscore wildcard");
        assert_eq!(
            resolve("al").unwrap_err().to_string(),
            "ambiguous person reference 'al' matched multiple people: \
             Alex Self (p-00-self), Alice Chen (p-01-alice); specify by person:<id> or email"
        );
        assert_eq!(
            resolve("e").unwrap_err().to_string(),
            "ambiguous person reference 'e' matched multiple people: \
             Alex Self (p-00-self), Alice Chen (p-01-alice), Bob Rivera (p-02-bob); \
             specify by person:<id> or email"
        );
        assert!(matches!(resolve("nobody"), Err(CliError::NotFound(_))));
        assert!(matches!(resolve("person:self"), Err(CliError::NotFound(_))));

        conn.execute("UPDATE people SET is_self = 0", []).unwrap();
        let missing_self = resolve("self").unwrap_err();
        assert!(matches!(missing_self, CliError::NotFound(_)));
        assert_eq!(
            missing_self.to_string(),
            "self person not found (run `brain self set ...`)"
        );
    }

    #[test]
    fn unresolvable_evidence_names_the_missing_chunk() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        let (_, alice, bob) = seed_people(&conn);
        for (evidence, message) in [
            (
                "interaction:i#3",
                "could not find evidence chunk interaction:i#3",
            ),
            (
                "interaction:i~hello",
                "could not find a interaction:i chunk containing quote \"hello\"",
            ),
        ] {
            let err = add_relationship_value(
                &mut conn,
                AddRelationshipArgs {
                    evidence: Some(evidence),
                    ..relate(&alice, &bob, "friend", None, None)
                },
            )
            .unwrap_err();
            assert_eq!(err.to_string(), message);
        }
    }
}
