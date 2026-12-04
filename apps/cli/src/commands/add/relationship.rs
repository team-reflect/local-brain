//! `brain add relationship` and MCP `brain_add_relationship`: upsert an explicit
//! durable person-to-person relationship in `person_relationships`.

use rusqlite::{params, Connection, OptionalExtension};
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

    let evidence_id = new_id();
    let note = format!("relationship:{kind}:{to_person_id}");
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
    let started_on = normalize_optional(args.started_on);
    let ended_on = normalize_optional(args.ended_on);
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
        if direction == "undirected" && resolved_from > resolved_to {
            (resolved_to.clone(), resolved_from.clone())
        } else {
            (resolved_from.clone(), resolved_to.clone())
        };

    let resolved_source_id = source_id(&tx, args.source_slug)?;
    let evidence_ref_id =
        resolve_evidence_ref_id(&tx, args.evidence, &from_person_id, &to_person_id, &kind)?;

    let existing: Option<(String, String, String, String)> = tx
        .query_row(
            "SELECT id, from_person_id, to_person_id, direction
             FROM person_relationships
             WHERE from_person_id = ?1 AND to_person_id = ?2 AND kind = ?3
             LIMIT 1",
            params![&from_person_id, &to_person_id, &kind],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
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
                "SELECT id, from_person_id, to_person_id, direction
                 FROM person_relationships
                 WHERE from_person_id = ?1
                   AND to_person_id = ?2
                   AND kind = ?3
                   AND direction = 'undirected'
                 LIMIT 1",
                params![&to_person_id, &from_person_id, &kind],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()?,
        None if !explicit_direction => {
            let (canon_from, canon_to) = if resolved_from <= resolved_to {
                (&resolved_from, &resolved_to)
            } else {
                (&resolved_to, &resolved_from)
            };
            tx.query_row(
                "SELECT id, from_person_id, to_person_id, direction
                 FROM person_relationships
                 WHERE kind = ?3
                   AND direction = 'undirected'
                   AND (
                     (from_person_id = ?1 AND to_person_id = ?2)
                     OR (from_person_id = ?2 AND to_person_id = ?1)
                   )
                 LIMIT 1",
                params![canon_from, canon_to, &kind],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()?
        }
        None => None,
    };

    let (id, created) = match existing {
        Some((id, existing_from, existing_to, existing_direction)) => {
            let effective_direction = if explicit_direction {
                direction
            } else {
                existing_direction.as_str()
            };
            if effective_direction == "undirected" {
                if resolved_from <= resolved_to {
                    from_person_id = resolved_from;
                    to_person_id = resolved_to;
                } else {
                    from_person_id = resolved_to;
                    to_person_id = resolved_from;
                }
            } else if !explicit_direction {
                from_person_id = existing_from;
                to_person_id = existing_to;
            }
            tx.execute(
                "UPDATE person_relationships
                 SET from_person_id = ?2,
                     to_person_id = ?3,
                     direction = ?4,
                     strength = COALESCE(?5, strength),
                     confidence = COALESCE(?6, confidence),
                     started_on = COALESCE(?7, started_on),
                     ended_on = COALESCE(?8, ended_on),
                     notes = COALESCE(?9, notes),
                     evidence_ref_id = COALESCE(?10, evidence_ref_id),
                     source_id = COALESCE(?11, source_id),
                     updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                 WHERE id = ?1",
                params![
                    &id,
                    &from_person_id,
                    &to_person_id,
                    effective_direction,
                    args.strength,
                    args.confidence,
                    started_on.as_deref(),
                    ended_on.as_deref(),
                    notes.as_deref(),
                    evidence_ref_id.as_deref(),
                    resolved_source_id.as_deref(),
                ],
            )?;
            (id, false)
        }
        None => {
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
            (id, true)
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
                "updated": !created,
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
    }
}
