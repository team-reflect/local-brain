//! Resolves an intro target reference to one active person or organization,
//! rejecting ambiguous names instead of guessing.

use rusqlite::{params, Connection};

use crate::commands::add::resolve_active_person_id;
use crate::commands::read::query::{find_id, name_like_patterns};
use crate::error::CliError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum TargetKind {
    Person,
    Organization,
}

impl TargetKind {
    /// The kind as it appears in JSON, record refs, and messages.
    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Person => "person",
            Self::Organization => "organization",
        }
    }

    /// How to name a record of this kind without ambiguity.
    fn hint(self) -> &'static str {
        match self {
            Self::Person => "person:<id> or email",
            Self::Organization => "organization:<id> or domain",
        }
    }

    fn parse_flag(raw: Option<&str>) -> Result<Option<Self>, CliError> {
        match raw.map(str::trim).filter(|s| !s.is_empty()) {
            Some("person") => Ok(Some(Self::Person)),
            Some("organization") | Some("org") => Ok(Some(Self::Organization)),
            Some(other) => Err(CliError::Runtime(format!(
                "invalid --kind '{other}' (expected 'person' or 'organization')"
            ))),
            None => Ok(None),
        }
    }
}

pub(super) struct IntroTarget {
    pub(super) kind: TargetKind,
    pub(super) id: String,
    pub(super) name: String,
}

/// Run an `(id, name)` query with `key` bound to `?1` and return its only match.
/// Several matches are an error listing the first six; none is `None`.
fn find_unique(
    conn: &Connection,
    sql: &str,
    key: &str,
    kind: TargetKind,
    raw: &str,
) -> Result<Option<String>, CliError> {
    let mut stmt = conn.prepare(sql)?;
    let mut matches: Vec<(String, String)> = stmt
        .query_map(params![key], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    if matches.len() <= 1 {
        return Ok(matches.pop().map(|(id, _)| id));
    }
    let label = kind.label();
    let summary = matches
        .iter()
        .take(6)
        .map(|(id, name)| format!("{name} ({label}:{id})"))
        .collect::<Vec<_>>()
        .join(", ");
    let suffix = if matches.len() > 6 {
        format!(", and {} more", matches.len() - 6)
    } else {
        String::new()
    };
    Err(CliError::Runtime(format!(
        "ambiguous {label} reference '{raw}' matched multiple records: {summary}{suffix}; specify by {}",
        kind.hint()
    )))
}

/// Find an organization by `organization:<id>` / `org:<id>` or exact ID, then by
/// unique exact name or domain, name prefix, or name substring.
fn find_organization(conn: &Connection, raw: &str) -> Result<Option<String>, CliError> {
    let explicit_id = raw
        .strip_prefix("organization:")
        .or_else(|| raw.strip_prefix("org:"))
        .map(str::trim);
    let key = explicit_id.unwrap_or(raw);
    if key.is_empty() {
        return Err(CliError::Runtime(format!(
            "invalid organization reference '{raw}' (empty id)"
        )));
    }
    let by_id = find_id(
        conn,
        "SELECT id FROM organizations WHERE id = ?1 AND archived_at IS NULL LIMIT 1",
        key,
    )?;
    if by_id.is_some() || explicit_id.is_some() {
        return Ok(by_id);
    }

    let exact = find_unique(
        conn,
        "SELECT id, name
         FROM organizations
         WHERE archived_at IS NULL
           AND (lower(name) = ?1 OR lower(COALESCE(domain, '')) = ?1)
         ORDER BY name ASC, id ASC",
        &key.to_lowercase(),
        TargetKind::Organization,
        raw,
    )?;
    if exact.is_some() {
        return Ok(exact);
    }
    for pattern in name_like_patterns(key) {
        let found = find_unique(
            conn,
            "SELECT id, name
             FROM organizations
             WHERE archived_at IS NULL AND lower(name) LIKE ?1 ESCAPE '\\'
             ORDER BY name ASC, id ASC",
            &pattern,
            TargetKind::Organization,
            raw,
        )?;
        if found.is_some() {
            return Ok(found);
        }
    }
    Ok(None)
}

fn require_organization(conn: &Connection, raw: &str) -> Result<String, CliError> {
    find_organization(conn, raw)?
        .ok_or_else(|| CliError::NotFound(format!("organization '{raw}' not found")))
}

/// Find a person by exact ID, or a unique non-self person by exact name or email.
fn find_person_exact(conn: &Connection, raw: &str) -> Result<Option<String>, CliError> {
    let by_id = find_id(
        conn,
        "SELECT id FROM people WHERE id = ?1 AND archived_at IS NULL LIMIT 1",
        raw,
    )?;
    if by_id.is_some() {
        return Ok(by_id);
    }
    find_unique(
        conn,
        "SELECT p.id, p.full_name
         FROM people p
         WHERE p.archived_at IS NULL
           AND p.is_self = 0
           AND (
             lower(p.full_name) = ?1
             OR lower(COALESCE(p.preferred_name, '')) = ?1
             OR lower(COALESCE(p.primary_email, '')) = ?1
             OR EXISTS (
               SELECT 1 FROM person_emails pe
               WHERE pe.person_id = p.id AND pe.normalized_email = ?1
             )
           )
         ORDER BY p.full_name ASC, p.id ASC",
        &raw.to_lowercase(),
        TargetKind::Person,
        raw,
    )
}

/// Find a unique non-self person by name prefix, then substring.
fn find_person_fuzzy(conn: &Connection, raw: &str) -> Result<Option<String>, CliError> {
    for pattern in name_like_patterns(raw) {
        let found = find_unique(
            conn,
            "SELECT id, full_name
             FROM people
             WHERE archived_at IS NULL
               AND is_self = 0
               AND (
                 lower(full_name) LIKE ?1 ESCAPE '\\'
                 OR lower(COALESCE(preferred_name, '')) LIKE ?1 ESCAPE '\\'
               )
             ORDER BY full_name ASC, id ASC",
            &pattern,
            TargetKind::Person,
            raw,
        )?;
        if found.is_some() {
            return Ok(found);
        }
    }
    Ok(None)
}

/// Resolve `raw_target`, honoring an explicit `--kind` or a typed prefix. With
/// neither, an exact person wins over an organization, which wins over a fuzzy
/// person match.
pub(super) fn resolve_target(
    conn: &Connection,
    raw_target: &str,
    explicit_kind: Option<&str>,
) -> Result<IntroTarget, CliError> {
    let target = raw_target.trim();
    if target.is_empty() {
        return Err(CliError::Runtime("target cannot be blank".into()));
    }
    let explicit_kind = TargetKind::parse_flag(explicit_kind)?;
    if target.eq_ignore_ascii_case("self") && explicit_kind != Some(TargetKind::Organization) {
        return Err(target_is_self());
    }

    let requested_kind = explicit_kind.or_else(|| {
        if target.starts_with("person:") {
            Some(TargetKind::Person)
        } else if target.starts_with("organization:") || target.starts_with("org:") {
            Some(TargetKind::Organization)
        } else {
            None
        }
    });
    let (kind, id) = match requested_kind {
        Some(TargetKind::Person) => (TargetKind::Person, resolve_active_person_id(conn, target)?),
        Some(TargetKind::Organization) => (
            TargetKind::Organization,
            require_organization(conn, target)?,
        ),
        None => infer_target(conn, target)?,
    };

    let name_sql = match kind {
        TargetKind::Person => "SELECT full_name FROM people WHERE id = ?1",
        TargetKind::Organization => "SELECT name FROM organizations WHERE id = ?1",
    };
    let name = conn.query_row(name_sql, params![&id], |row| row.get(0))?;
    Ok(IntroTarget { kind, id, name })
}

fn infer_target(conn: &Connection, target: &str) -> Result<(TargetKind, String), CliError> {
    if let Some(id) = find_person_exact(conn, target)? {
        return Ok((TargetKind::Person, id));
    }
    if let Some(id) = find_organization(conn, target)? {
        return Ok((TargetKind::Organization, id));
    }
    if let Some(id) = find_person_fuzzy(conn, target)? {
        return Ok((TargetKind::Person, id));
    }
    let lower = target.to_lowercase();
    let matched_self: bool = conn.query_row(
        "SELECT EXISTS(
           SELECT 1 FROM people p
           WHERE p.archived_at IS NULL
             AND p.is_self = 1
             AND (
               lower(p.full_name) = ?1
               OR lower(COALESCE(p.preferred_name, '')) = ?1
               OR lower(COALESCE(p.primary_email, '')) = ?1
             )
         )",
        params![&lower],
        |row| row.get(0),
    )?;
    if matched_self {
        return Err(target_is_self());
    }
    Err(CliError::NotFound(format!(
        "could not find a person or organization matching '{target}'"
    )))
}

fn target_is_self() -> CliError {
    CliError::Runtime(
        "cannot find intro paths to self; specify another person or organization".into(),
    )
}
