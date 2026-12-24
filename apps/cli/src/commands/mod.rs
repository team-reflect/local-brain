//! `brain` command implementations. Each function takes the opened
//! `rusqlite::Connection` and the global `--json` flag and writes data to
//! stdout / diagnostics to stderr. Shared helpers (link parsing, text sourcing,
//! timestamps) live here.

pub mod add;
pub mod contract;
pub mod embed;
pub mod graph;
pub mod maintenance;
pub mod mcp;
pub mod read;
pub(crate) mod record_ref;
pub mod report;
pub mod source;
pub mod status;

use std::io::Read;
use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension};

use crate::error::CliError;

/// The visible record kinds a link can point at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkKind {
    Person,
    Organization,
    Project,
    Task,
    Document,
    Interaction,
}

impl LinkKind {
    /// The canonical `record_type` string stored in join/provenance tables
    /// (`memory_links`, `asset_links`, …). The single source of truth so every
    /// writer labels a link the same way.
    pub fn as_str(self) -> &'static str {
        match self {
            LinkKind::Person => "person",
            LinkKind::Organization => "organization",
            LinkKind::Project => "project",
            LinkKind::Task => "task",
            LinkKind::Document => "document",
            LinkKind::Interaction => "interaction",
        }
    }

    /// Parse the canonical `record_type` string back into a `LinkKind` (the
    /// inverse of [`as_str`](Self::as_str)). Accepts only the canonical labels
    /// stored in join/provenance tables — not the CLI input aliases (`org`,
    /// `doc`) which [`parse_link`] handles.
    pub fn from_record_type(value: &str) -> Option<Self> {
        match value {
            "person" => Some(LinkKind::Person),
            "organization" => Some(LinkKind::Organization),
            "project" => Some(LinkKind::Project),
            "task" => Some(LinkKind::Task),
            "document" => Some(LinkKind::Document),
            "interaction" => Some(LinkKind::Interaction),
            _ => None,
        }
    }
}

/// A parsed `--link kind:id` reference.
#[derive(Debug, Clone)]
pub struct LinkRef {
    pub kind: LinkKind,
    pub id: String,
}

/// How an evidence pointer locates a chunk: by explicit index (`#0`) or by a quote
/// substring (`~"..."`) resolved against the record's chunk text at write time.
#[derive(Debug, Clone)]
pub enum EvidenceLocator {
    Chunk(i64),
    Quote(String),
}

/// A parsed evidence pointer, e.g. `interaction:01ABC#0` or
/// `interaction_transcript:01ABC~quote`.
#[derive(Debug, Clone)]
pub struct EvidenceRef {
    pub record_type: String,
    pub id: String,
    pub locator: EvidenceLocator,
}

/// Parse `person:01ABC` / `organization:…` / `project:…` / `task:…`.
pub fn parse_link(raw: &str) -> Result<LinkRef, CliError> {
    let (kind, id) = raw
        .split_once(':')
        .ok_or_else(|| CliError::Runtime(format!("invalid --link '{raw}' (expected kind:id)")))?;
    let canonical = record_ref::normalize_record_kind(kind);
    let kind = LinkKind::from_record_type(canonical)
        .ok_or_else(|| CliError::Runtime(format!("unknown link kind '{kind}'")))?;
    if id.is_empty() {
        return Err(CliError::Runtime(format!(
            "invalid --link '{raw}' (empty id)"
        )));
    }
    Ok(LinkRef {
        kind,
        id: id.to_string(),
    })
}

pub fn parse_links(raw: &[String]) -> Result<Vec<LinkRef>, CliError> {
    raw.iter().map(|r| parse_link(r)).collect()
}

/// Parse an evidence pointer. Two locator forms are accepted after the source
/// chunk owner: `#<chunk_index>` for an exact chunk, or `~<quote>` to resolve the
/// chunk that contains the quote substring at write time. The `~` form is tried
/// first because a quote may itself contain a `#`.
pub fn parse_evidence_ref(raw: &str) -> Result<EvidenceRef, CliError> {
    if let Some((record, quote)) = raw.split_once('~') {
        let (record_type, id) = parse_evidence_record(record, raw)?;
        let quote = quote.trim().trim_matches('"').trim();
        if quote.is_empty() {
            return Err(CliError::Runtime(format!(
                "invalid --evidence '{raw}' (quote after '~' is empty)"
            )));
        }
        return Ok(EvidenceRef {
            record_type,
            id,
            locator: EvidenceLocator::Quote(quote.to_string()),
        });
    }
    let (record, chunk) = raw.split_once('#').ok_or_else(|| {
        CliError::Runtime(format!(
            "invalid --evidence '{raw}' (expected record_type:id#chunk or record_type:id~quote)"
        ))
    })?;
    let (record_type, id) = parse_evidence_record(record, raw)?;
    let chunk_index = chunk.parse::<i64>().map_err(|_| {
        CliError::Runtime(format!(
            "invalid --evidence '{raw}' (chunk index must be an integer)"
        ))
    })?;
    if chunk_index < 0 {
        return Err(CliError::Runtime(format!(
            "invalid --evidence '{raw}' (chunk index must be non-negative)"
        )));
    }
    Ok(EvidenceRef {
        record_type,
        id,
        locator: EvidenceLocator::Chunk(chunk_index),
    })
}

fn parse_evidence_record(record: &str, raw: &str) -> Result<(String, String), CliError> {
    let (kind, id) = record.split_once(':').ok_or_else(|| {
        CliError::Runtime(format!(
            "invalid --evidence '{raw}' (expected record_type:id)"
        ))
    })?;
    let kind = kind.trim();
    let id = id.trim();
    let record_type = record_ref::normalize_record_kind(kind);
    if record_ref::record_table(record_type).is_none() {
        return Err(CliError::Runtime(format!(
            "invalid --evidence '{raw}' (unknown evidence record type '{kind}')"
        )));
    }
    if id.is_empty() {
        return Err(CliError::Runtime(format!(
            "invalid --evidence '{raw}' (empty id)"
        )));
    }
    Ok((record_type.to_string(), id.to_string()))
}

pub fn parse_evidence_refs(raw: &[String]) -> Result<Vec<EvidenceRef>, CliError> {
    raw.iter().map(|r| parse_evidence_ref(r)).collect()
}

/// Resolve the body text for an `add` command from `--text` or `--text-file`
/// (a path, or `-` for stdin). Exactly one must be provided.
pub fn resolve_text(text: Option<&str>, text_file: Option<&Path>) -> Result<String, CliError> {
    match (text, text_file) {
        (Some(t), None) => Ok(t.to_string()),
        (None, Some(path)) => {
            if path.as_os_str() == "-" {
                let mut buf = String::new();
                std::io::stdin()
                    .read_to_string(&mut buf)
                    .map_err(|e| CliError::Runtime(format!("could not read stdin: {e}")))?;
                Ok(buf)
            } else {
                std::fs::read_to_string(path).map_err(|e| {
                    CliError::Runtime(format!("could not read {}: {e}", path.display()))
                })
            }
        }
        (Some(_), Some(_)) => Err(CliError::Runtime(
            "provide only one of --text / --text-file".into(),
        )),
        (None, None) => Err(CliError::Runtime("provide --text or --text-file".into())),
    }
}

/// Resolve optional text/payload from an inline flag or file flag (`-` for stdin).
/// At most one source may be provided.
pub fn resolve_optional_payload(
    inline: Option<&str>,
    file: Option<&Path>,
    inline_flag: &str,
    file_flag: &str,
) -> Result<Option<String>, CliError> {
    match (inline, file) {
        (Some(value), None) => Ok(Some(value.to_string())),
        (None, Some(path)) => resolve_text(None, Some(path)).map(Some),
        (Some(_), Some(_)) => Err(CliError::Runtime(format!(
            "provide only one of {inline_flag} / {file_flag}"
        ))),
        (None, None) => Ok(None),
    }
}

/// Resolve optional body text for commands that can be represented by typed
/// fields alone. At most one source may be provided.
pub fn resolve_optional_text(
    text: Option<&str>,
    text_file: Option<&Path>,
) -> Result<Option<String>, CliError> {
    resolve_optional_payload(text, text_file, "--text", "--text-file")
}

/// Whether `value` has the `YYYY-MM-DD` shape; the digits are not checked.
pub(crate) fn is_date_only(value: &str) -> bool {
    value.len() == 10
        && value.as_bytes().get(4) == Some(&b'-')
        && value.as_bytes().get(7) == Some(&b'-')
}

/// Expand a `YYYY-MM-DD` date upper bound to an inclusive end-of-day UTC
/// timestamp (`YYYY-MM-DDT23:59:59.999Z`); pass full timestamps through.
pub(crate) fn inclusive_upper_bound(value: &str) -> String {
    if is_date_only(value) {
        format!("{value}T23:59:59.999Z")
    } else {
        value.to_string()
    }
}

/// Parse a date (`YYYY-MM-DD`, UTC midnight) or ISO-8601 timestamp argument into
/// the app's UTC timestamp format. Rejects anything else: SQLite alone would
/// read `now`, bare times, and plain numbers as dates and roll `02-31` over.
pub(crate) fn utc_timestamp_arg(
    conn: &Connection,
    name: &str,
    raw: &str,
) -> Result<String, CliError> {
    let mut value = raw.trim().to_string();
    // SQLite needs the colon in `+09:00`; ISO-8601 allows `+0900`.
    let bytes = value.as_bytes();
    if bytes.len() > 15
        && matches!(bytes[bytes.len() - 5], b'+' | b'-')
        && bytes[bytes.len() - 4..].iter().all(u8::is_ascii_digit)
    {
        value.insert(value.len() - 2, ':');
    }
    conn.query_row(
        "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', ?1)
         WHERE date(substr(?1, 1, 10)) = substr(?1, 1, 10)",
        params![value],
        |row| row.get::<_, Option<String>>(0),
    )
    .optional()?
    .flatten()
    .ok_or_else(|| {
        CliError::Runtime(format!(
            "invalid '{name}' value '{}' (expected YYYY-MM-DD or an ISO-8601 timestamp)",
            raw.trim()
        ))
    })
}

/// SQL for the Julian day of a stored date expression, so values with different
/// UTC offsets compare chronologically. Dates are stored as given, so one that
/// SQLite cannot parse in full falls back to its day rather than to NULL. A bare
/// year needs its own case: SQLite reads "2026" as a day number, not a year.
pub(crate) fn julian_day_sql(expr: &str) -> String {
    format!(
        "CASE length({expr})
           WHEN 4 THEN julianday({expr} || '-01-01')
           ELSE COALESCE(julianday({expr}), julianday(substr({expr} || '-01', 1, 10)))
         END"
    )
}

/// Compute a person's most recent non-archived past interaction timestamp
/// (`julianday <= julianday('now')`), using Julian-day ordering so mixed
/// timezone offsets sort chronologically and future calendar events never
/// pollute `people.last_interaction_at`.
pub(crate) fn compute_last_interaction_at(
    conn: &Connection,
    person_id: &str,
) -> Result<Option<String>, CliError> {
    let day = julian_day_sql("COALESCE(i.occurred_at, i.created_at)");
    conn.query_row(
        &format!(
            "SELECT COALESCE(i.occurred_at, i.created_at)
         FROM interaction_participants ip
         JOIN interactions i ON i.id = ip.interaction_id
         WHERE ip.person_id = ?1
           AND i.archived_at IS NULL
           AND {day} <= julianday('now')
         ORDER BY {day} DESC, i.id DESC
         LIMIT 1"
        ),
        params![person_id],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .map_err(CliError::from)
}

/// SQL list of the task statuses that count as active work, for `status IN`.
pub(crate) const ACTIVE_TASK_STATUSES_SQL: &str = "('open', 'in_progress', 'waiting', 'blocked')";

/// Canonical key for an undirected pair of record ids: the smaller id first.
pub(crate) fn ordered_pair(a: &str, b: &str) -> (String, String) {
    if a < b {
        (a.to_string(), b.to_string())
    } else {
        (b.to_string(), a.to_string())
    }
}

/// Current timestamp as the app's ISO-8601 millisecond format, from SQLite so it
/// matches column defaults exactly.
pub fn now_iso(conn: &Connection) -> Result<String, CliError> {
    Ok(
        conn.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |row| {
            row.get(0)
        })?,
    )
}

/// Today's local date (`YYYY-MM-DD`) from SQLite, for task bucketing and daily
/// briefs. Local, like core's `localDateString`, so the CLI and app agree on
/// which day it is.
pub fn today(conn: &Connection) -> Result<String, CliError> {
    Ok(conn.query_row("SELECT date('now', 'localtime')", [], |row| row.get(0))?)
}

/// Build a safe FTS5 `MATCH` expression from arbitrary text — the Rust twin of
/// `toMatchQuery` in core. Tokenizes to alphanumerics (so no FTS operator can
/// survive), prefix-matches the last token, and joins with AND (precision) or
/// OR (recall, for question-style retrieval). Returns `None` when there are no
/// searchable tokens.
pub fn to_match_query(raw: &str, or: bool) -> Option<String> {
    let lower = raw.to_lowercase();
    let tokens: Vec<String> = lower
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .map(|t| t.to_string())
        .collect();
    if tokens.is_empty() {
        return None;
    }
    let last = tokens.len() - 1;
    let terms: Vec<String> = tokens
        .iter()
        .enumerate()
        .map(|(i, t)| {
            if i == last {
                format!("{t}*")
            } else {
                t.clone()
            }
        })
        .collect();
    Some(terms.join(if or { " OR " } else { " " }))
}

/// Escape LIKE wildcards (`\`, `%`, `_`) so `needle` matches literally when
/// paired with `ESCAPE '\'`.
pub(crate) fn escape_like_chars(needle: &str) -> String {
    let mut out = String::with_capacity(needle.len());
    for ch in needle.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// Wrap `needle` in a `%…%` `LIKE` pattern, escaping the LIKE wildcards (`\`,
/// `%`, `_`) so they match literally (paired with an `ESCAPE '\'` clause) instead
/// of acting as wildcards. The shared core of the public pattern builders.
fn like_escaped(needle: &str) -> String {
    format!("%{}%", escape_like_chars(needle))
}

/// Build a lowercase `%term%` `LIKE` pattern from arbitrary text, for matching
/// against `lower(column)`: the Rust twin of core's `toLikePattern`. Escapes the
/// LIKE wildcards so a wildcard-only query never degrades into a `%%` that matches
/// every record. Returns `None` for blank input.
pub fn to_like_pattern_lower(raw: &str) -> Option<String> {
    let needle = raw.trim();
    if needle.is_empty() {
        return None;
    }
    Some(like_escaped(&needle.to_lowercase()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn julian_day_reads_partial_dates_as_dates() {
        let conn = Connection::open_in_memory().unwrap();
        let day = |value: &str| -> Option<f64> {
            conn.query_row(
                &format!("SELECT {}", julian_day_sql("?1")),
                params![value],
                |row| row.get(0),
            )
            .unwrap()
        };
        assert_eq!(day("2026"), day("2026-01-01"));
        assert_eq!(day("2026-05"), day("2026-05-01"));
        assert_eq!(
            day("2026-05-01T00:00:00-08:00"),
            day("2026-05-01T08:00:00Z")
        );
        assert_eq!(day("someday"), None);
    }
}
