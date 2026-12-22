//! Detailed record lookup (`brain show` and MCP `brain_show`) plus ID-or-name
//! resolvers for people, organizations, and projects.

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use super::super::to_like_pattern_lower;
use super::query::like_prefix_lower;
use crate::commands::add::default_strength_for_kind;
use crate::error::CliError;
use crate::output::print_json;

/// Resolve a person by exact ID, then case-insensitive exact full_name /
/// preferred_name / email, then prefix/substring match (preferring active
/// records with most recent activity).
pub(crate) fn resolve_person_id_for_show(
    conn: &Connection,
    id_or_name: &str,
) -> Result<Option<String>, CliError> {
    let key = id_or_name.trim();
    if key.is_empty() {
        return Ok(None);
    }
    if key.eq_ignore_ascii_case("self") {
        return Ok(conn
            .query_row(
                "SELECT id FROM people WHERE is_self = 1 AND archived_at IS NULL LIMIT 1",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()?);
    }
    if let Some(id) = conn
        .query_row(
            "SELECT id FROM people WHERE id = ?1 LIMIT 1",
            params![key],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    {
        return Ok(Some(id));
    }
    let lower = key.to_lowercase();
    if let Some(id) = conn
        .query_row(
            "SELECT p.id
             FROM people p
             WHERE p.archived_at IS NULL
               AND (
                 lower(p.full_name) = ?1
                 OR lower(COALESCE(p.preferred_name, '')) = ?1
                 OR lower(COALESCE(p.primary_email, '')) = ?1
               )
             ORDER BY (lower(p.full_name) = ?1) DESC,
                      COALESCE(p.last_interaction_at, p.updated_at) DESC,
                      p.updated_at DESC,
                      p.id ASC
             LIMIT 1",
            params![&lower],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    {
        return Ok(Some(id));
    }
    if let Some(prefix) = like_prefix_lower(key) {
        if let Some(id) = conn
            .query_row(
                "SELECT p.id
                 FROM people p
                 WHERE p.archived_at IS NULL
                   AND (
                     lower(p.full_name) LIKE ?1 ESCAPE '\\'
                     OR lower(COALESCE(p.preferred_name, '')) LIKE ?1 ESCAPE '\\'
                   )
                 ORDER BY COALESCE(p.last_interaction_at, p.updated_at) DESC,
                          p.updated_at DESC,
                          p.id ASC
                 LIMIT 1",
                params![&prefix],
                |row| row.get::<_, String>(0),
            )
            .optional()?
        {
            return Ok(Some(id));
        }
    }
    if let Some(like) = to_like_pattern_lower(key) {
        if let Some(id) = conn
            .query_row(
                "SELECT p.id
                 FROM people p
                 WHERE p.archived_at IS NULL
                   AND (
                     lower(p.full_name) LIKE ?1 ESCAPE '\\'
                     OR lower(COALESCE(p.preferred_name, '')) LIKE ?1 ESCAPE '\\'
                   )
                 ORDER BY COALESCE(p.last_interaction_at, p.updated_at) DESC,
                          p.updated_at DESC,
                          p.id ASC
                 LIMIT 1",
                params![&like],
                |row| row.get::<_, String>(0),
            )
            .optional()?
        {
            return Ok(Some(id));
        }
    }
    Ok(None)
}

/// Resolve an organization by exact ID, then case-insensitive exact name/domain,
/// then prefix/substring match (preferring active records with most recent activity).
pub(crate) fn resolve_organization_id_for_show(
    conn: &Connection,
    id_or_name: &str,
) -> Result<Option<String>, CliError> {
    let key = id_or_name.trim();
    if key.is_empty() {
        return Ok(None);
    }
    if let Some(id) = conn
        .query_row(
            "SELECT id FROM organizations WHERE id = ?1 LIMIT 1",
            params![key],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    {
        return Ok(Some(id));
    }
    let lower = key.to_lowercase();
    if let Some(id) = conn
        .query_row(
            "SELECT id
             FROM organizations
             WHERE archived_at IS NULL
               AND (lower(name) = ?1 OR lower(COALESCE(domain, '')) = ?1)
             ORDER BY (lower(name) = ?1) DESC, updated_at DESC, id ASC
             LIMIT 1",
            params![&lower],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    {
        return Ok(Some(id));
    }
    if let Some(prefix) = like_prefix_lower(key) {
        if let Some(id) = conn
            .query_row(
                "SELECT id
                 FROM organizations
                 WHERE archived_at IS NULL AND lower(name) LIKE ?1 ESCAPE '\\'
                 ORDER BY updated_at DESC, id ASC
                 LIMIT 1",
                params![&prefix],
                |row| row.get::<_, String>(0),
            )
            .optional()?
        {
            return Ok(Some(id));
        }
    }
    if let Some(like) = to_like_pattern_lower(key) {
        if let Some(id) = conn
            .query_row(
                "SELECT id
                 FROM organizations
                 WHERE archived_at IS NULL AND lower(name) LIKE ?1 ESCAPE '\\'
                 ORDER BY updated_at DESC, id ASC
                 LIMIT 1",
                params![&like],
                |row| row.get::<_, String>(0),
            )
            .optional()?
        {
            return Ok(Some(id));
        }
    }
    Ok(None)
}

/// Resolve a project by exact ID, then case-insensitive exact name, then
/// prefix/substring match (preferring active non-archived projects with most recent activity).
pub(crate) fn resolve_project_id_for_show(
    conn: &Connection,
    id_or_name: &str,
) -> Result<Option<String>, CliError> {
    let key = id_or_name.trim();
    if key.is_empty() {
        return Ok(None);
    }
    if let Some(id) = conn
        .query_row(
            "SELECT id FROM projects WHERE id = ?1 LIMIT 1",
            params![key],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    {
        return Ok(Some(id));
    }
    let lower = key.to_lowercase();
    if let Some(id) = conn
        .query_row(
            "SELECT id
             FROM projects
             WHERE archived_at IS NULL AND lower(name) = ?1
             ORDER BY (status = 'active') DESC, updated_at DESC, id ASC
             LIMIT 1",
            params![&lower],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    {
        return Ok(Some(id));
    }
    if let Some(prefix) = like_prefix_lower(key) {
        if let Some(id) = conn
            .query_row(
                "SELECT id
                 FROM projects
                 WHERE archived_at IS NULL AND lower(name) LIKE ?1 ESCAPE '\\'
                 ORDER BY (status = 'active') DESC, updated_at DESC, id ASC
                 LIMIT 1",
                params![&prefix],
                |row| row.get::<_, String>(0),
            )
            .optional()?
        {
            return Ok(Some(id));
        }
    }
    if let Some(like) = to_like_pattern_lower(key) {
        if let Some(id) = conn
            .query_row(
                "SELECT id
                 FROM projects
                 WHERE archived_at IS NULL AND lower(name) LIKE ?1 ESCAPE '\\'
                 ORDER BY (status = 'active') DESC, updated_at DESC, id ASC
                 LIMIT 1",
                params![&like],
                |row| row.get::<_, String>(0),
            )
            .optional()?
        {
            return Ok(Some(id));
        }
    }
    Ok(None)
}

/// Load detailed fields for a single Local Brain record by kind and ID (or name
/// for `person`, `organization`, and `project`). Shared by `brain show` and
/// MCP `brain_show`.
pub fn show_value(conn: &Connection, kind: &str, id_or_name: &str) -> Result<Value, CliError> {
    let record = match kind {
        "person" => match resolve_person_id_for_show(conn, id_or_name)? {
            Some(resolved_id) => fetch_person(conn, &resolved_id)?,
            None => None,
        },
        "organization" => match resolve_organization_id_for_show(conn, id_or_name)? {
            Some(resolved_id) => fetch_organization(conn, &resolved_id)?,
            None => None,
        },
        "project" => match resolve_project_id_for_show(conn, id_or_name)? {
            Some(resolved_id) => fetch_project(conn, &resolved_id)?,
            None => None,
        },
        "task" => fetch_task(conn, id_or_name)?,
        "document" => fetch_document(conn, id_or_name)?,
        "interaction" => fetch_interaction(conn, id_or_name)?,
        "asset" => fetch_asset(conn, id_or_name)?,
        other => return Err(CliError::Runtime(format!("unknown record kind '{other}'"))),
    };

    record.ok_or_else(|| CliError::NotFound(format!("{kind} {id_or_name} not found")))
}

/// `brain show <kind> <id-or-name>` — a record's core fields plus its linked neighborhood.
pub fn show(conn: &Connection, kind: &str, id: &str) -> Result<(), CliError> {
    print_json(&show_value(conn, kind, id)?)
}

fn fetch_person(conn: &Connection, id: &str) -> Result<Option<Value>, CliError> {
    // Compute `lastInteractionAt` strictly from past/current interactions
    // (`<= now`) so future scheduled calendar events can never pollute a
    // person's last interaction timestamp. Fall back to cached columns only
    // when they are also `<= now`.
    let Some(mut person) = conn
        .query_row(
            "SELECT p.id,
                    p.full_name,
                    p.preferred_name,
                    p.headline,
                    p.primary_email,
                    p.primary_phone,
                    p.location,
                    p.summary,
                    p.notes,
                    rs.relationship_strength,
                    COALESCE(
                      (
                        SELECT i.occurred_at
                        FROM interactions i
                        JOIN interaction_participants ip ON ip.interaction_id = i.id
                        WHERE ip.person_id = p.id
                          AND i.archived_at IS NULL
                          AND i.occurred_at IS NOT NULL
                          AND julianday(i.occurred_at) <= julianday('now')
                        ORDER BY julianday(i.occurred_at) DESC
                        LIMIT 1
                      ),
                      CASE
                        WHEN p.last_interaction_at IS NOT NULL
                         AND julianday(p.last_interaction_at) <= julianday('now')
                        THEN p.last_interaction_at
                        ELSE NULL
                      END,
                      CASE
                        WHEN rs.last_interaction_at IS NOT NULL
                         AND julianday(rs.last_interaction_at) <= julianday('now')
                        THEN rs.last_interaction_at
                        ELSE NULL
                      END
                    ) AS last_interaction_at
             FROM people p
             LEFT JOIN relationship_strengths rs ON rs.person_id = p.id
             WHERE p.id = ?1 AND p.archived_at IS NULL",
            params![id],
            |row| {
                let full_name: String = row.get(1)?;
                let headline: Option<String> = row.get(3)?;
                Ok(json!({
                    "kind": "person",
                    "id": row.get::<_, String>(0)?,
                    "title": full_name,
                    "fullName": full_name,
                    "preferredName": row.get::<_, Option<String>>(2)?,
                    "subtitle": headline,
                    "headline": headline,
                    "primaryEmail": row.get::<_, Option<String>>(4)?,
                    "primaryPhone": row.get::<_, Option<String>>(5)?,
                    "location": row.get::<_, Option<String>>(6)?,
                    "summary": row.get::<_, Option<String>>(7)?,
                    "notes": row.get::<_, Option<String>>(8)?,
                    "relationshipStrength": row.get::<_, Option<i64>>(9)?,
                    "lastInteractionAt": row.get::<_, Option<String>>(10)?,
                }))
            },
        )
        .optional()?
    else {
        return Ok(None);
    };

    let relationships = fetch_person_relationships(conn, id)?;
    if let Some(obj) = person.as_object_mut() {
        obj.insert("relationships".to_string(), Value::Array(relationships));
    }
    Ok(Some(person))
}

fn fetch_person_relationships(conn: &Connection, person_id: &str) -> Result<Vec<Value>, CliError> {
    let mut stmt = conn.prepare(
        "SELECT pr.id,
                pr.from_person_id,
                pr.to_person_id,
                other.id,
                other.full_name,
                pr.kind,
                pr.direction,
                pr.strength,
                pr.confidence,
                pr.started_on,
                pr.ended_on,
                pr.notes,
                pr.evidence_ref_id,
                pr.source_id
         FROM person_relationships pr
         JOIN people other
           ON other.id = CASE
                           WHEN pr.from_person_id = ?1 THEN pr.to_person_id
                           ELSE pr.from_person_id
                         END
         WHERE (pr.from_person_id = ?1 OR pr.to_person_id = ?1)
           AND other.archived_at IS NULL",
    )?;
    let mut sortable: Vec<(bool, i64, String, String, Value)> = stmt
        .query_map(params![person_id], |row| {
            let id: String = row.get(0)?;
            let from_id: String = row.get(1)?;
            let other_id: String = row.get(3)?;
            let other_name: String = row.get(4)?;
            let kind: String = row.get(5)?;
            let direction: String = row.get(6)?;
            let strength: Option<i64> = row.get(7)?;
            let ended_on: Option<String> = row.get(10)?;
            let effective_strength = strength.unwrap_or_else(|| default_strength_for_kind(&kind));
            let role = if direction == "undirected" {
                "mutual"
            } else if from_id == person_id {
                "outgoing"
            } else {
                "incoming"
            };
            let is_ended = ended_on.is_some();
            let value = json!({
                "id": id,
                "otherPersonId": other_id,
                "otherPersonName": other_name,
                "kind": kind,
                "direction": direction,
                "role": role,
                "strength": strength,
                "effectiveStrength": effective_strength,
                "confidence": row.get::<_, Option<f64>>(8)?,
                "startedOn": row.get::<_, Option<String>>(9)?,
                "endedOn": ended_on,
                "notes": row.get::<_, Option<String>>(11)?,
                "evidenceRefId": row.get::<_, Option<String>>(12)?,
                "sourceId": row.get::<_, Option<String>>(13)?,
            });
            Ok((is_ended, effective_strength, other_name, id, value))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    sortable.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| a.2.cmp(&b.2))
            .then_with(|| a.3.cmp(&b.3))
    });
    Ok(sortable.into_iter().map(|(_, _, _, _, v)| v).collect())
}

fn fetch_organization(conn: &Connection, id: &str) -> Result<Option<Value>, CliError> {
    conn.query_row(
        "SELECT id, name, kind, domain, headline, website, industry, location, summary, notes
         FROM organizations
         WHERE id = ?1 AND archived_at IS NULL",
        params![id],
        |row| {
            let name: String = row.get(1)?;
            let org_kind: Option<String> = row.get(2)?;
            Ok(json!({
                "kind": "organization",
                "id": row.get::<_, String>(0)?,
                "title": name,
                "name": name,
                "subtitle": org_kind,
                "orgKind": org_kind,
                "domain": row.get::<_, Option<String>>(3)?,
                "headline": row.get::<_, Option<String>>(4)?,
                "website": row.get::<_, Option<String>>(5)?,
                "industry": row.get::<_, Option<String>>(6)?,
                "location": row.get::<_, Option<String>>(7)?,
                "summary": row.get::<_, Option<String>>(8)?,
                "notes": row.get::<_, Option<String>>(9)?,
            }))
        },
    )
    .optional()
    .map_err(CliError::from)
}

fn fetch_project(conn: &Connection, id: &str) -> Result<Option<Value>, CliError> {
    conn.query_row(
        "SELECT id, name, status, kind, summary, notes, started_on, target_date
         FROM projects
         WHERE id = ?1 AND archived_at IS NULL",
        params![id],
        |row| {
            let name: String = row.get(1)?;
            let status: String = row.get(2)?;
            Ok(json!({
                "kind": "project",
                "id": row.get::<_, String>(0)?,
                "title": name,
                "name": name,
                "subtitle": status,
                "status": status,
                "projectKind": row.get::<_, Option<String>>(3)?,
                "summary": row.get::<_, Option<String>>(4)?,
                "notes": row.get::<_, Option<String>>(5)?,
                "startedOn": row.get::<_, Option<String>>(6)?,
                "targetDate": row.get::<_, Option<String>>(7)?,
            }))
        },
    )
    .optional()
    .map_err(CliError::from)
}

fn fetch_task(conn: &Connection, id: &str) -> Result<Option<Value>, CliError> {
    conn.query_row(
        "SELECT t.id, t.title, t.description, t.status, t.priority, t.project_id,
                p.name, t.due_at, t.scheduled_for, t.completed_at, t.updated_at
         FROM tasks t
         LEFT JOIN projects p ON p.id = t.project_id
         WHERE t.id = ?1 AND t.archived_at IS NULL",
        params![id],
        |row| {
            let status: String = row.get(3)?;
            Ok(json!({
                "kind": "task",
                "id": row.get::<_, String>(0)?,
                "title": row.get::<_, String>(1)?,
                "subtitle": status,
                "description": row.get::<_, Option<String>>(2)?,
                "status": status,
                "priority": row.get::<_, Option<i64>>(4)?,
                "projectId": row.get::<_, Option<String>>(5)?,
                "projectName": row.get::<_, Option<String>>(6)?,
                "dueAt": row.get::<_, Option<String>>(7)?,
                "scheduledFor": row.get::<_, Option<String>>(8)?,
                "completedAt": row.get::<_, Option<String>>(9)?,
                "updatedAt": row.get::<_, String>(10)?,
            }))
        },
    )
    .optional()
    .map_err(CliError::from)
}

fn fetch_document(conn: &Connection, id: &str) -> Result<Option<Value>, CliError> {
    conn.query_row(
        "SELECT id, title, kind, original_path, original_url, occurred_at, authored_at,
                substr(body_text, 1, 8000), updated_at
         FROM documents
         WHERE id = ?1 AND archived_at IS NULL",
        params![id],
        |row| {
            let doc_kind: Option<String> = row.get(2)?;
            Ok(json!({
                "kind": "document",
                "id": row.get::<_, String>(0)?,
                "title": row.get::<_, Option<String>>(1)?,
                "subtitle": doc_kind,
                "documentKind": doc_kind,
                "originalPath": row.get::<_, Option<String>>(3)?,
                "originalUrl": row.get::<_, Option<String>>(4)?,
                "occurredAt": row.get::<_, Option<String>>(5)?,
                "authoredAt": row.get::<_, Option<String>>(6)?,
                "bodyText": row.get::<_, Option<String>>(7)?,
                "updatedAt": row.get::<_, String>(8)?,
            }))
        },
    )
    .optional()
    .map_err(CliError::from)
}

fn fetch_interaction(conn: &Connection, id: &str) -> Result<Option<Value>, CliError> {
    let base = conn
        .query_row(
            "SELECT id, kind, title, summary, occurred_at, ended_at, location,
                    original_url, substr(body_text, 1, 8000), updated_at
             FROM interactions
             WHERE id = ?1 AND archived_at IS NULL",
            params![id],
            |row| {
                let interaction_kind: String = row.get(1)?;
                Ok(json!({
                    "kind": "interaction",
                    "id": row.get::<_, String>(0)?,
                    "interactionKind": interaction_kind,
                    "title": row.get::<_, Option<String>>(2)?,
                    "subtitle": interaction_kind,
                    "summary": row.get::<_, Option<String>>(3)?,
                    "occurredAt": row.get::<_, Option<String>>(4)?,
                    "endedAt": row.get::<_, Option<String>>(5)?,
                    "location": row.get::<_, Option<String>>(6)?,
                    "originalUrl": row.get::<_, Option<String>>(7)?,
                    "bodyText": row.get::<_, Option<String>>(8)?,
                    "updatedAt": row.get::<_, String>(9)?,
                }))
            },
        )
        .optional()?;

    let Some(mut val) = base else {
        return Ok(None);
    };
    let mut stmt = conn.prepare(
        "SELECT ip.person_id,
                COALESCE(p.full_name, ip.display_name, ip.handle, 'Unknown'),
                ip.role, ip.handle
         FROM interaction_participants ip
         LEFT JOIN people p ON p.id = ip.person_id
         WHERE ip.interaction_id = ?1
         ORDER BY ip.created_at ASC",
    )?;
    let participants: Vec<Value> = stmt
        .query_map(params![id], |row| {
            Ok(json!({
                "personId": row.get::<_, Option<String>>(0)?,
                "name": row.get::<_, String>(1)?,
                "role": row.get::<_, Option<String>>(2)?,
                "handle": row.get::<_, Option<String>>(3)?,
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if let Some(obj) = val.as_object_mut() {
        obj.insert("participants".to_string(), Value::Array(participants));
    }
    Ok(Some(val))
}

fn fetch_asset(conn: &Connection, id: &str) -> Result<Option<Value>, CliError> {
    let Some(mut record) = conn
        .query_row(
            "SELECT a.id,
                    COALESCE(NULLIF(trim(a.original_filename), ''), a.storage_path) AS title,
                    a.kind AS subtitle,
                    a.kind,
                    a.mime_type,
                    a.byte_size,
                    a.storage_path,
                    a.content_hash,
                    a.original_filename,
                    a.original_path,
                    a.original_url,
                    at.text_source,
                    at.content_hash AS text_content_hash,
                    length(at.text) AS text_length,
                    at.updated_at AS text_updated_at,
                    a.created_at,
                    a.updated_at
             FROM assets a
             LEFT JOIN asset_texts at ON at.asset_id = a.id
             WHERE a.id = ?1 AND a.archived_at IS NULL",
            params![id],
            |row| {
                Ok(json!({
                    "id": row.get::<_, String>(0)?,
                    "title": row.get::<_, Option<String>>(1)?,
                    "subtitle": row.get::<_, Option<String>>(2)?,
                    "kind": row.get::<_, Option<String>>(3)?,
                    "mimeType": row.get::<_, Option<String>>(4)?,
                    "byteSize": row.get::<_, Option<i64>>(5)?,
                    "storagePath": row.get::<_, Option<String>>(6)?,
                    "contentHash": row.get::<_, Option<String>>(7)?,
                    "originalFilename": row.get::<_, Option<String>>(8)?,
                    "originalPath": row.get::<_, Option<String>>(9)?,
                    "originalUrl": row.get::<_, Option<String>>(10)?,
                    "textSource": row.get::<_, Option<String>>(11)?,
                    "textContentHash": row.get::<_, Option<String>>(12)?,
                    "textLength": row.get::<_, Option<i64>>(13)?,
                    "textUpdatedAt": row.get::<_, Option<String>>(14)?,
                    "createdAt": row.get::<_, Option<String>>(15)?,
                    "updatedAt": row.get::<_, Option<String>>(16)?,
                }))
            },
        )
        .optional()?
    else {
        return Ok(None);
    };

    let links = asset_links(conn, id)?;
    if let Some(obj) = record.as_object_mut() {
        obj.insert("linkedRecords".to_string(), Value::Array(links));
    }
    Ok(Some(record))
}

fn asset_links(conn: &Connection, asset_id: &str) -> Result<Vec<Value>, CliError> {
    let mut stmt = conn.prepare(
        "SELECT al.record_type,
                al.record_id,
                al.role,
                al.caption,
                COALESCE(p.full_name, o.name, pr.name, t.title, d.title, i.title) AS title
         FROM asset_links al
         LEFT JOIN people p
           ON al.record_type = 'person' AND p.id = al.record_id AND p.archived_at IS NULL
         LEFT JOIN organizations o
           ON al.record_type = 'organization' AND o.id = al.record_id AND o.archived_at IS NULL
         LEFT JOIN projects pr
           ON al.record_type = 'project' AND pr.id = al.record_id AND pr.archived_at IS NULL
         LEFT JOIN tasks t
           ON al.record_type = 'task' AND t.id = al.record_id AND t.archived_at IS NULL
         LEFT JOIN documents d
           ON al.record_type = 'document' AND d.id = al.record_id AND d.archived_at IS NULL
         LEFT JOIN interactions i
           ON al.record_type = 'interaction' AND i.id = al.record_id AND i.archived_at IS NULL
         WHERE al.asset_id = ?1
         ORDER BY al.created_at, al.id",
    )?;
    let rows = stmt.query_map(params![asset_id], |row| {
        Ok(json!({
            "kind": row.get::<_, String>(0)?,
            "id": row.get::<_, String>(1)?,
            "role": row.get::<_, Option<String>>(2)?,
            "caption": row.get::<_, Option<String>>(3)?,
            "title": row.get::<_, Option<String>>(4)?,
        }))
    })?;
    rows.collect::<Result<Vec<_>, _>>().map_err(CliError::from)
}

#[cfg(test)]
mod tests {
    use rusqlite::params;
    use serde_json::Value;

    use super::show_value;
    use crate::error::CliError;

    #[test]
    fn show_resolves_names_by_id_then_exact_then_prefix_then_substring() {
        let conn = brain_schema::open_in_memory().unwrap();
        conn.execute_batch(
            "INSERT INTO people (id, full_name, preferred_name, primary_email, is_self, updated_at) VALUES
               ('p-self', 'Alex', NULL, NULL, 1, '2026-01-01T00:00:00.000Z'),
               ('p-ann', 'Ann', NULL, 'ann@example.com', 0, '2026-01-01T00:00:00.000Z'),
               ('p-anna', 'Anna Lee', 'Banana', NULL, 0, '2026-01-02T00:00:00.000Z'),
               ('p-joanne', 'Joanne', NULL, NULL, 0, '2026-01-09T00:00:00.000Z'),
               ('p-pct', '50% Off_er', NULL, NULL, 0, '2026-01-01T00:00:00.000Z');
             INSERT INTO organizations (id, name, domain, updated_at) VALUES
               ('o-acme', 'Acme', 'acme.com', '2026-01-01T00:00:00.000Z'),
               ('o-labs', 'Acme Labs', NULL, '2026-01-05T00:00:00.000Z'),
               ('o-big', 'Big Acme', NULL, '2026-01-09T00:00:00.000Z');
             INSERT INTO projects (id, name, status, updated_at) VALUES
               ('j-new', 'Apollo Two', 'paused', '2026-01-09T00:00:00.000Z'),
               ('j-live', 'Apollo One', 'active', '2026-01-01T00:00:00.000Z');",
        )
        .unwrap();

        for (kind, key, expected) in [
            ("person", "SELF", "p-self"),
            ("person", "p-anna", "p-anna"),
            ("person", " ann ", "p-ann"),
            ("person", "ANN@example.com", "p-ann"),
            ("person", "ann", "p-ann"),
            ("person", "anna", "p-anna"),
            ("person", "ban", "p-anna"),
            ("person", "oann", "p-joanne"),
            ("person", "%", "p-pct"),
            ("person", "f_e", "p-pct"),
            ("organization", "acme.com", "o-acme"),
            ("organization", "acm", "o-labs"),
            ("organization", "ig ac", "o-big"),
            ("project", "apollo", "j-live"),
            ("project", "two", "j-new"),
        ] {
            let shown = show_value(&conn, kind, key).unwrap();
            assert_eq!(shown["id"], expected, "{kind} {key:?}");
        }
        for (kind, key) in [("person", " "), ("organization", "zz"), ("project", "acme")] {
            let err = show_value(&conn, kind, key).unwrap_err();
            assert!(
                matches!(err, CliError::NotFound(_)),
                "{kind} {key:?}: {err}"
            );
        }
    }

    #[test]
    fn show_person_excludes_future_calendar_events_from_last_interaction_at() {
        let conn = brain_schema::open_in_memory().unwrap();

        // Case 1: Person has both a past interaction and a future calendar event.
        // The `relationship_strengths` view sees the future calendar event in
        // `MAX(occurred_at)` and `people.last_interaction_at` is also polluted,
        // yet `show person` must return the latest past/current interaction.
        conn.execute(
            "INSERT INTO people (id, full_name, last_interaction_at)
             VALUES ('p-alice', 'Alice Wyatt', '2099-02-24T12:00:00-06:00')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO interactions (id, kind, title, occurred_at)
             VALUES ('i-past', 'email', 'Past sync', '2025-10-15T14:30:00Z'),
                    ('i-future', 'meeting', 'Calendar: Future event', '2099-02-24T12:00:00-06:00')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO interaction_participants (id, interaction_id, person_id, role)
             VALUES ('ip-1', 'i-past', 'p-alice', 'from'),
                    ('ip-2', 'i-future', 'p-alice', 'attendee')",
            [],
        )
        .unwrap();

        let alice = show_value(&conn, "person", "Alice Wyatt").unwrap();
        assert_eq!(alice["lastInteractionAt"], "2025-10-15T14:30:00Z");

        // Case 2: Person has ONLY a future calendar event and future cached timestamp -> null.
        conn.execute(
            "INSERT INTO people (id, full_name, last_interaction_at)
             VALUES ('p-future', 'Future Only', '2099-03-01T10:00:00Z')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO interactions (id, kind, title, occurred_at)
             VALUES ('i-only-future', 'meeting', 'Calendar: Next year', '2099-03-01T10:00:00Z')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO interaction_participants (id, interaction_id, person_id, role)
             VALUES ('ip-3', 'i-only-future', 'p-future', 'attendee')",
            [],
        )
        .unwrap();

        let future_only = show_value(&conn, "person", "p-future").unwrap();
        assert_eq!(future_only["lastInteractionAt"], Value::Null);

        // Case 3: Person has no interaction rows, but a valid past `people.last_interaction_at`.
        conn.execute(
            "INSERT INTO people (id, full_name, last_interaction_at)
             VALUES (?1, ?2, ?3)",
            params!["p-cached", "Cached Past", "2025-05-01T09:00:00Z"],
        )
        .unwrap();
        let cached = show_value(&conn, "person", "Cached Past").unwrap();
        assert_eq!(cached["lastInteractionAt"], "2025-05-01T09:00:00Z");
    }
}
