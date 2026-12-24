//! Shared SQL fragments, scoring curves, text/snippet helpers, tag query
//! parsing, and record-ref utilities used across read commands (`search`,
//! `show`, `retrieve`, `get-records`) and MCP tools.

use rusqlite::{params, types::Value as SqlValue, Connection, OptionalExtension};
use unicode_normalization::UnicodeNormalization;

use super::super::record_ref::record_table;
use super::super::{escape_like_chars, julian_day_sql, to_like_pattern_lower};
use crate::error::CliError;
use crate::text::truncate_to_char_boundary;

pub(crate) const RECENCY_HALF_LIFE_DAYS: f64 = 90.0;
pub(crate) const NAME_HIT_SCORE: f64 = 0.6;
pub(crate) const ENTITY_EXACT_NAME_SCORE: f64 = 0.96;
pub(crate) const ENTITY_PREFIX_NAME_SCORE: f64 = 0.86;
pub(crate) const ENTITY_SUBSTRING_NAME_SCORE: f64 = 0.72;
pub(crate) const TAG_HIT_SCORE: f64 = 0.58;
pub(crate) const DEFAULT_RECORD_DETAIL_CHARS: usize = 4000;
pub(crate) const MAX_RECORD_DETAIL_CHARS: usize = 12000;

// The joins, visibility filter, and record date below are the Rust twin of core's
// `packages/core/src/retrieval/chunk-sources.ts`. Keep the two in sync.

pub(crate) const CHUNK_RECORD_JOINS: &str = "
  LEFT JOIN people p ON p.id = cc.record_id AND cc.record_type = 'person'
  LEFT JOIN organizations o ON o.id = cc.record_id AND cc.record_type = 'organization'
  LEFT JOIN organization_profiles op ON op.id = cc.record_id AND cc.record_type = 'organization_profile'
  LEFT JOIN organizations profile_organization ON profile_organization.id = op.organization_id
  LEFT JOIN projects pr ON pr.id = cc.record_id AND cc.record_type = 'project'
  LEFT JOIN tasks t ON t.id = cc.record_id AND cc.record_type = 'task'
  LEFT JOIN documents d ON d.id = cc.record_id AND cc.record_type = 'document'
  LEFT JOIN interactions i ON i.id = cc.record_id AND cc.record_type = 'interaction'
  LEFT JOIN interaction_transcripts tr ON tr.id = cc.record_id AND cc.record_type = 'interaction_transcript'
  LEFT JOIN interactions transcript_interaction ON transcript_interaction.id = tr.interaction_id
  LEFT JOIN ai_notes an ON an.id = cc.record_id AND cc.record_type = 'ai_note'
  LEFT JOIN people ai_note_person ON ai_note_person.id = an.subject_id AND an.subject_type = 'person'
  LEFT JOIN organizations ai_note_organization ON ai_note_organization.id = an.subject_id AND an.subject_type = 'organization'
  LEFT JOIN projects ai_note_project ON ai_note_project.id = an.subject_id AND an.subject_type = 'project'
  LEFT JOIN tasks ai_note_task ON ai_note_task.id = an.subject_id AND an.subject_type = 'task'
  LEFT JOIN documents ai_note_document ON ai_note_document.id = COALESCE(an.document_id, CASE WHEN an.subject_type = 'document' THEN an.subject_id END)
  LEFT JOIN interactions ai_note_interaction ON ai_note_interaction.id = COALESCE(an.interaction_id, CASE WHEN an.subject_type = 'interaction' THEN an.subject_id END)
  LEFT JOIN assets ai_note_asset ON ai_note_asset.id = an.subject_id AND an.subject_type = 'asset'
  LEFT JOIN extracted_facts ef ON ef.id = cc.record_id AND cc.record_type = 'extracted_fact'
  LEFT JOIN memories m ON m.id = cc.record_id AND cc.record_type = 'memory'
  LEFT JOIN assets a ON a.id = cc.record_id AND cc.record_type = 'asset'
";

/// Predicate for whether the polymorphic reference in `$type`/`$id` points at a
/// live record. Unknown subject namespaces (e.g. `daily_brief`) stay visible.
macro_rules! record_ref_visible_sql {
    ($type:literal, $id:literal) => {
        concat!(
            "((",
            $type,
            " = 'person' AND EXISTS (SELECT 1 FROM people r WHERE r.id = ",
            $id,
            " AND r.archived_at IS NULL))
    OR (",
            $type,
            " = 'organization' AND EXISTS (SELECT 1 FROM organizations r WHERE r.id = ",
            $id,
            " AND r.archived_at IS NULL))
    OR (",
            $type,
            " = 'organization_profile' AND EXISTS (
      SELECT 1 FROM organization_profiles op2
      JOIN organizations o2 ON o2.id = op2.organization_id
      WHERE op2.id = ",
            $id,
            " AND o2.archived_at IS NULL
    ))
    OR (",
            $type,
            " = 'project' AND EXISTS (SELECT 1 FROM projects r WHERE r.id = ",
            $id,
            " AND r.archived_at IS NULL))
    OR (",
            $type,
            " = 'task' AND EXISTS (SELECT 1 FROM tasks r WHERE r.id = ",
            $id,
            " AND r.archived_at IS NULL))
    OR (",
            $type,
            " = 'document' AND EXISTS (SELECT 1 FROM documents r WHERE r.id = ",
            $id,
            " AND r.archived_at IS NULL))
    OR (",
            $type,
            " = 'interaction' AND EXISTS (SELECT 1 FROM interactions r WHERE r.id = ",
            $id,
            " AND r.archived_at IS NULL))
    OR (",
            $type,
            " = 'interaction_transcript' AND EXISTS (
      SELECT 1 FROM interaction_transcripts tr2
      JOIN interactions i2 ON i2.id = tr2.interaction_id
      WHERE tr2.id = ",
            $id,
            " AND i2.archived_at IS NULL
    ))
    OR (",
            $type,
            " = 'asset' AND EXISTS (SELECT 1 FROM assets r WHERE r.id = ",
            $id,
            " AND r.archived_at IS NULL))
    OR (",
            $type,
            " = 'memory' AND EXISTS (SELECT 1 FROM memories r WHERE r.id = ",
            $id,
            " AND r.archived_at IS NULL))
    OR (",
            $type,
            " NOT IN (
      'person', 'organization', 'organization_profile', 'project', 'task',
      'document', 'interaction', 'interaction_transcript', 'asset', 'memory'
    )))"
        )
    };
}

/// Keep only chunks whose owning record exists and is not archived.
pub(crate) const CHUNK_VISIBILITY_FILTER: &str = concat!(
    "(
    (cc.record_type = 'person' AND p.id IS NOT NULL AND p.archived_at IS NULL)
    OR (cc.record_type = 'organization' AND o.id IS NOT NULL AND o.archived_at IS NULL)
    OR (cc.record_type = 'organization_profile' AND op.id IS NOT NULL
        AND profile_organization.id IS NOT NULL AND profile_organization.archived_at IS NULL)
    OR (cc.record_type = 'project' AND pr.id IS NOT NULL AND pr.archived_at IS NULL)
    OR (cc.record_type = 'task' AND t.id IS NOT NULL AND t.archived_at IS NULL)
    OR (cc.record_type = 'document' AND d.id IS NOT NULL AND d.archived_at IS NULL)
    OR (cc.record_type = 'interaction' AND i.id IS NOT NULL AND i.archived_at IS NULL)
    OR (cc.record_type = 'interaction_transcript' AND tr.id IS NOT NULL
        AND transcript_interaction.id IS NOT NULL AND transcript_interaction.archived_at IS NULL)
    OR (cc.record_type = 'ai_note' AND an.id IS NOT NULL AND (
        (an.interaction_id IS NOT NULL
          AND ai_note_interaction.id IS NOT NULL AND ai_note_interaction.archived_at IS NULL)
        OR (an.document_id IS NOT NULL
          AND ai_note_document.id IS NOT NULL AND ai_note_document.archived_at IS NULL)
        OR (an.subject_type = 'person'
          AND ai_note_person.id IS NOT NULL AND ai_note_person.archived_at IS NULL)
        OR (an.subject_type = 'organization'
          AND ai_note_organization.id IS NOT NULL AND ai_note_organization.archived_at IS NULL)
        OR (an.subject_type = 'project'
          AND ai_note_project.id IS NOT NULL AND ai_note_project.archived_at IS NULL)
        OR (an.subject_type = 'task'
          AND ai_note_task.id IS NOT NULL AND ai_note_task.archived_at IS NULL)
        OR (an.subject_type = 'document'
          AND ai_note_document.id IS NOT NULL AND ai_note_document.archived_at IS NULL)
        OR (an.subject_type = 'interaction'
          AND ai_note_interaction.id IS NOT NULL AND ai_note_interaction.archived_at IS NULL)
        OR (an.subject_type = 'asset'
          AND ai_note_asset.id IS NOT NULL AND ai_note_asset.archived_at IS NULL)
        OR (an.subject_type NOT IN ('person', 'organization', 'project', 'task', 'document', 'interaction', 'asset'))
      ))
    OR (cc.record_type = 'extracted_fact' AND ef.id IS NOT NULL AND ef.archived_at IS NULL
        AND ",
    record_ref_visible_sql!("ef.subject_type", "ef.subject_id"),
    "
        AND (
          ef.source_record_type IS NULL
          OR ef.source_record_id IS NULL
          OR ",
    record_ref_visible_sql!("ef.source_record_type", "ef.source_record_id"),
    "
        ))
    OR (cc.record_type = 'memory' AND m.id IS NOT NULL AND m.archived_at IS NULL)
    OR (cc.record_type = 'asset' AND a.id IS NOT NULL AND a.archived_at IS NULL)
)"
);

pub(crate) const CHUNK_RECORD_TITLE: &str = "COALESCE(
    p.full_name,
    o.name,
    op.one_line_description,
    pr.name,
    t.title,
    d.title,
    i.title,
    transcript_interaction.title,
    an.title,
    ef.key,
    m.claim,
    a.original_filename,
    a.storage_path
)";

pub(crate) const CHUNK_RECORD_DATE: &str = "COALESCE(
    i.occurred_at,
    transcript_interaction.occurred_at,
    tr.transcribed_at,
    d.occurred_at,
    d.authored_at,
    t.due_at,
    t.scheduled_for,
    pr.completed_on,
    pr.target_date,
    op.researched_at,
    an.generated_at,
    ef.observed_at,
    m.valid_from,
    p.last_interaction_at,
    d.updated_at,
    i.updated_at,
    tr.updated_at,
    transcript_interaction.updated_at,
    p.updated_at,
    o.updated_at,
    op.updated_at,
    pr.updated_at,
    t.updated_at,
    an.updated_at,
    ef.updated_at,
    m.updated_at,
    a.updated_at
)";

/// [`CHUNK_RECORD_DATE`] as a Julian day, for filtering and sorting.
pub(crate) fn chunk_record_day_sql() -> String {
    julian_day_sql(CHUNK_RECORD_DATE)
}

/// bm25 (more-negative is better) -> bounded `[0, 1]` lexical score (mirrors core).
pub(crate) fn lexical_score(bm25: f64) -> f64 {
    let magnitude = (-bm25).max(0.0);
    magnitude / (magnitude + 4.0)
}

/// Exponential recency decay with a 90-day half-life (mirrors core).
pub(crate) fn recency_score(age_days: Option<f64>) -> f64 {
    match age_days {
        Some(age) if age.is_finite() => 0.5_f64.powf(age.max(0.0) / RECENCY_HALF_LIFE_DAYS),
        _ => 0.25,
    }
}

/// Blend a lexical score (70%) with recency (30%), mirroring `@local-brain/core`.
pub(crate) fn combined_search_score(lexical: f64, age_days: Option<f64>) -> f64 {
    lexical * 0.7 + recency_score(age_days) * 0.3
}

/// Score an entity name match (`people`, `organizations`, `projects`) so exact
/// case-insensitive matches outrank incidental mentions in daily notes.
pub(crate) fn entity_name_match_score(
    query: &str,
    name: &str,
    preferred_name: Option<&str>,
) -> f64 {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return NAME_HIT_SCORE;
    }
    let mut best = NAME_HIT_SCORE;
    for candidate in std::iter::once(name).chain(preferred_name) {
        let c = candidate.trim().to_lowercase();
        if c.is_empty() {
            continue;
        }
        if c == q {
            best = best.max(ENTITY_EXACT_NAME_SCORE);
        } else if c.starts_with(&q) {
            best = best.max(ENTITY_PREFIX_NAME_SCORE);
        } else if c.contains(&q) {
            best = best.max(ENTITY_SUBSTRING_NAME_SCORE);
        }
    }
    best
}

fn is_full_token_prefix(candidate: &str, query: &str) -> bool {
    candidate
        .strip_prefix(query)
        .and_then(|rest| rest.chars().next())
        .is_some_and(|ch| !ch.is_alphanumeric())
}

/// Score an entity (`people`, `organizations`, `projects`) search hit combining
/// name match quality and recency, with score floors for exact case-insensitive
/// matches (`0.96`) and full-token prefix matches (`0.86`) so stale
/// `last_interaction_at` cannot bury an exact entity lookup.
pub(crate) fn entity_search_score(
    query: &str,
    name: &str,
    preferred_name: Option<&str>,
    age_days: Option<f64>,
) -> f64 {
    let q = query.trim().to_lowercase();
    let base = entity_name_match_score(query, name, preferred_name);
    let combined = combined_search_score(base, age_days);
    if q.is_empty() {
        return combined;
    }
    let mut floor = 0.0_f64;
    for candidate in std::iter::once(name).chain(preferred_name) {
        let c = candidate.trim().to_lowercase();
        if c.is_empty() {
            continue;
        }
        if c == q {
            floor = floor.max(ENTITY_EXACT_NAME_SCORE);
        } else if is_full_token_prefix(&c, &q) {
            floor = floor.max(ENTITY_PREFIX_NAME_SCORE);
        }
    }
    if floor > 0.0 {
        floor.max(combined_search_score(floor, age_days))
    } else {
        combined
    }
}

/// Escape a raw query as a lowercase prefix `LIKE` pattern (`foo%`).
pub(crate) fn like_prefix_lower(raw: &str) -> Option<String> {
    let needle = raw.trim().to_lowercase();
    if needle.is_empty() {
        return None;
    }
    Some(format!("{}%", escape_like_chars(&needle)))
}

/// `n` comma-separated positional placeholders for an `IN (…)` list.
pub(crate) fn placeholders(n: usize) -> String {
    vec!["?"; n].join(", ")
}

/// Lowercase `LIKE` patterns for a fuzzy name lookup, in the order to try them:
/// prefix (`foo%`), then substring (`%foo%`). Empty for blank input.
pub(crate) fn name_like_patterns(raw: &str) -> impl Iterator<Item = String> {
    [like_prefix_lower(raw), to_like_pattern_lower(raw)]
        .into_iter()
        .flatten()
}

/// Run `sql` with `key` bound to `?1` and return the first row's id, if any.
pub(crate) fn find_id(conn: &Connection, sql: &str, key: &str) -> Result<Option<String>, CliError> {
    Ok(conn
        .query_row(sql, params![key], |row| row.get::<_, String>(0))
        .optional()?)
}

/// Return a compact preview bounded to `max` Unicode scalar values.
pub(crate) fn preview_of(text: &str, max: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max {
        trimmed.to_string()
    } else {
        format!("{}...", truncate_to_char_boundary(trimmed, max).trim_end())
    }
}

/// Lowercase and strip diacritics the way the FTS index (`porter unicode61`) does,
/// so text FTS matched can be found again in Rust.
pub(crate) fn fold_for_match(text: &str) -> String {
    if text.is_ascii() {
        return text.to_ascii_lowercase();
    }
    text.to_lowercase()
        .nfd()
        .filter(|ch| !('\u{300}'..='\u{36f}').contains(ch))
        .nfc()
        .collect()
}

/// Drop a common English inflection. Much weaker than FTS's Porter stemmer, so a
/// miss does not mean FTS did not match.
fn light_stem(word: &str) -> &str {
    ["ing", "ed", "es", "s", "e"]
        .iter()
        .find_map(|suffix| word.strip_suffix(suffix).filter(|stem| stem.len() >= 4))
        .unwrap_or(word)
}

/// Whether a text token satisfies a query term. Both must be [`fold_for_match`]ed.
pub(crate) fn token_matches_term(token: &str, term: &str) -> bool {
    if token.is_empty() || term.is_empty() {
        return false;
    }
    token == term
        || (term.chars().count() >= 3 && token.starts_with(term))
        || light_stem(token) == light_stem(term)
}

/// Build a compact snippet from chunk text with `[matched]` highlights centered
/// around the earliest occurrence of the highest-priority term in `terms`.
/// Computing snippets in Rust on only the final top-N rows avoids invoking
/// SQLite FTS5 `snippet()` across every pre-LIMIT match row.
pub(crate) fn highlight_snippet(text: &str, terms: &[String], max_chars: usize) -> String {
    let compact: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if compact.is_empty() {
        return String::new();
    }
    if terms.is_empty() {
        return preview_of(&compact, max_chars);
    }

    let mut tokens: Vec<(usize, usize, String)> = Vec::new();
    let mut start: Option<usize> = None;
    for (idx, ch) in compact.char_indices() {
        if ch.is_alphanumeric() {
            if start.is_none() {
                start = Some(idx);
            }
        } else if let Some(s) = start.take() {
            tokens.push((s, idx, fold_for_match(&compact[s..idx])));
        }
    }
    if let Some(s) = start {
        tokens.push((s, compact.len(), fold_for_match(&compact[s..])));
    }

    let terms: Vec<String> = terms.iter().map(|term| fold_for_match(term)).collect();

    let anchor_byte = terms.iter().find_map(|term| {
        tokens
            .iter()
            .find(|(_, _, tok)| token_matches_term(tok, term))
            .map(|(s, _, _)| *s)
    });

    let char_indices: Vec<usize> = compact.char_indices().map(|(i, _)| i).collect();
    let total_chars = char_indices.len();

    let (win_start_char, win_end_char) = if total_chars <= max_chars {
        (0, total_chars)
    } else if let Some(anchor_b) = anchor_byte {
        let anchor_char = char_indices.binary_search(&anchor_b).unwrap_or(0);
        let lead = (max_chars / 3).min(60);
        let mut s_char = anchor_char.saturating_sub(lead);
        let mut e_char = (s_char + max_chars).min(total_chars);
        if e_char == total_chars {
            s_char = total_chars.saturating_sub(max_chars);
        }
        if s_char > 0 {
            let s_byte = char_indices[s_char];
            if let Some(space_rel) = compact[s_byte..].find(' ') {
                let next_byte = s_byte + space_rel + 1;
                if let Ok(next_char) = char_indices.binary_search(&next_byte) {
                    if next_char < anchor_char {
                        s_char = next_char;
                        e_char = (s_char + max_chars).min(total_chars);
                    }
                }
            }
        }
        (s_char, e_char)
    } else {
        (0, max_chars.min(total_chars))
    };

    let win_start_byte = char_indices[win_start_char];
    let win_end_byte = if win_end_char >= total_chars {
        compact.len()
    } else {
        char_indices[win_end_char]
    };

    let mut out = String::with_capacity(max_chars + 32);
    if win_start_char > 0 {
        out.push('…');
    }

    let mut cursor = win_start_byte;
    for (ts, te, tok) in &tokens {
        if *te <= win_start_byte || *ts >= win_end_byte {
            continue;
        }
        let clipped_start = (*ts).max(win_start_byte);
        let clipped_end = (*te).min(win_end_byte);
        if terms.iter().any(|term| token_matches_term(tok, term)) {
            if clipped_start > cursor {
                out.push_str(&compact[cursor..clipped_start]);
            }
            out.push('[');
            out.push_str(&compact[clipped_start..clipped_end]);
            out.push(']');
            cursor = clipped_end;
        }
    }
    if cursor < win_end_byte {
        out.push_str(&compact[cursor..win_end_byte]);
    }
    if win_end_char < total_chars {
        out.push('…');
    }
    out
}

pub(crate) fn is_retrievable_record_type(record_type: &str) -> bool {
    record_table(record_type).is_some()
}

pub(crate) fn record_ref(record_type: &str, record_id: &str) -> String {
    format!("{record_type}:{record_id}")
}

pub(crate) struct ParsedSearchQuery {
    pub(crate) text: String,
    pub(crate) tag_filters: Vec<String>,
}

// `brain search` is the Rust twin of core's `globalSearch`
// (packages/core/src/retrieval). The tag grammar (`parse_search_query`), tag
// SQL (`tag_filter_sql`/`tag_hits`), and merge (`dedupe_and_rank_hits`)
// mirror the sibling modules there — keep the two in sync.
pub(crate) fn parse_search_query(query: &str) -> ParsedSearchQuery {
    let mut text = Vec::new();
    let mut tag_filters = Vec::new();
    for token in query.split_whitespace() {
        if let Some(tag) = parse_tag_filter(token) {
            if !tag_filters.contains(&tag) {
                tag_filters.push(tag);
            }
        } else {
            text.push(token);
        }
    }
    ParsedSearchQuery {
        text: text.join(" "),
        tag_filters,
    }
}

fn parse_tag_filter(token: &str) -> Option<String> {
    let raw = token.strip_prefix('#')?;
    let mut chars = raw.chars();
    let first = chars.next()?;
    if !first.is_alphanumeric() {
        return None;
    }
    if chars.all(|ch| ch.is_alphanumeric() || matches!(ch, '-' | '_' | '/')) {
        Some(raw.to_lowercase())
    } else {
        None
    }
}

#[derive(Default)]
pub(crate) struct SqlFragment {
    pub(crate) sql: String,
    pub(crate) params: Vec<SqlValue>,
}

pub(crate) fn tag_filter_sql(
    record_type: &str,
    record_id_expr: &str,
    tag_filters: &[String],
) -> SqlFragment {
    tag_filter_sql_inner("?", Some(record_type), record_id_expr, tag_filters)
}

pub(crate) fn tag_filter_sql_for_expr(
    record_type_expr: &str,
    record_id_expr: &str,
    tag_filters: &[String],
) -> SqlFragment {
    tag_filter_sql_inner(record_type_expr, None, record_id_expr, tag_filters)
}

fn tag_filter_sql_inner(
    record_type_expr: &str,
    record_type_param: Option<&str>,
    record_id_expr: &str,
    tag_filters: &[String],
) -> SqlFragment {
    if tag_filters.is_empty() {
        return SqlFragment::default();
    }
    let mut fragment = SqlFragment::default();
    for tag in tag_filters {
        fragment.sql.push_str(&format!(
            " AND EXISTS (
                    SELECT 1
                    FROM taggings filter_taggings
                    JOIN tags filter_tags ON filter_tags.id = filter_taggings.tag_id
                    WHERE filter_taggings.record_type = {record_type_expr}
                      AND filter_taggings.record_id = {record_id_expr}
                      AND (
                        lower(COALESCE(filter_tags.slug, filter_tags.name)) = ?
                        OR lower(filter_tags.name) = ?
                      )
                 )"
        ));
        if let Some(record_type) = record_type_param {
            fragment
                .params
                .push(SqlValue::from(record_type.to_string()));
        }
        fragment.params.push(SqlValue::from(tag.clone()));
        fragment.params.push(SqlValue::from(tag.clone()));
    }
    fragment
}

fn has_plain_tag_match(conn: &Connection, tag_like: &str) -> Result<bool, CliError> {
    let hit: Option<i64> = conn
        .query_row(
            "SELECT 1
             FROM tags
             WHERE lower(name) LIKE ?1 ESCAPE '\\'
                OR lower(COALESCE(slug, '')) LIKE ?1 ESCAPE '\\'
             LIMIT 1",
            params![tag_like],
            |row| row.get(0),
        )
        .optional()?;
    Ok(hit.is_some())
}

pub(crate) fn should_search_tag_hits(
    conn: &Connection,
    text: &str,
    tag_like: Option<&str>,
    tag_filters: &[String],
) -> Result<bool, CliError> {
    if text.trim().is_empty() && !tag_filters.is_empty() {
        return Ok(true);
    }
    match tag_like {
        Some(tag_like) => has_plain_tag_match(conn, tag_like),
        None => Ok(false),
    }
}

#[cfg(test)]
mod tests {
    use super::{combined_search_score, entity_search_score, parse_search_query};

    #[test]
    fn parses_search_query_like_core() {
        let parsed = parse_search_query("   ");
        assert_eq!(parsed.text, "");
        assert!(parsed.tag_filters.is_empty());

        let parsed = parse_search_query("budget revised plan");
        assert_eq!(parsed.text, "budget revised plan");
        assert!(parsed.tag_filters.is_empty());

        let parsed = parse_search_query("#Travel #project-alpha");
        assert_eq!(parsed.text, "");
        assert_eq!(
            parsed.tag_filters,
            vec!["travel".to_string(), "project-alpha".to_string()]
        );

        let parsed = parse_search_query("#travel #travel receipts");
        assert_eq!(parsed.text, "receipts");
        assert_eq!(parsed.tag_filters, vec!["travel".to_string()]);

        let parsed = parse_search_query("# travel ##work #! #- #_ #/");
        assert_eq!(parsed.text, "# travel ##work #! #- #_ #/");
        assert!(parsed.tag_filters.is_empty());

        let parsed = parse_search_query("Project Alpha");
        assert_eq!(parsed.text, "Project Alpha");
        assert!(parsed.tag_filters.is_empty());
    }

    #[test]
    fn search_score_blends_recency_like_core() {
        let fresh = combined_search_score(0.6, Some(0.0));
        let recent = combined_search_score(0.6, Some(30.0));
        let undated = combined_search_score(0.6, None);

        assert!(fresh > recent);
        assert!(recent > undated);
    }

    #[test]
    fn exact_and_full_token_prefix_entity_search_scores_enforce_floors() {
        // Stale 500-day-old exact entity match must still stay >= 0.96.
        let stale_exact = entity_search_score("Vince Garcia", "Vince Garcia", None, Some(500.0));
        assert!(
            stale_exact >= 0.96,
            "exact entity floor must be >= 0.96, got {stale_exact}"
        );
        // Fresh exact match slightly exceeds stale exact match so recency still tie-breaks.
        let fresh_exact = entity_search_score("Vince Garcia", "Vince Garcia", None, Some(0.0));
        assert!(fresh_exact > stale_exact);

        // Full-token prefix match ("Vince" -> "Vince Garcia") enforces 0.86 floor even when stale.
        let stale_prefix = entity_search_score("Vince", "Vince Garcia", None, Some(500.0));
        assert!(
            stale_prefix >= 0.86,
            "full-token prefix floor must be >= 0.86, got {stale_prefix}"
        );
    }
}
