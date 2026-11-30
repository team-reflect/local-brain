//! Read commands: `brain search` and `brain show`. Retrieval reuses
//! the same FTS5 contract as the app (the SQL is the shared layer), reimplemented
//! here in Rust so the CLI runs standalone.

use std::collections::{HashMap, HashSet};

use brain_embed::{
    has_embeddings, vector_json, LocalEmbedder, TextEmbedder, MAX_COSINE_DISTANCE, MODEL_ID, RRF_K,
};
use rusqlite::{params, params_from_iter, types::Value as SqlValue, Connection, OptionalExtension};
use serde_json::{json, Value};
use unicode_normalization::UnicodeNormalization;

use super::{to_like_pattern, to_like_pattern_lower, to_match_query};
use crate::error::CliError;
use crate::output::{diag, print_json};

/// bm25 (more-negative is better) -> bounded [0,1] lexical score (mirrors core).
fn lexical_score(bm25: f64) -> f64 {
    let magnitude = (-bm25).max(0.0);
    magnitude / (magnitude + 4.0)
}

const RECENCY_HALF_LIFE_DAYS: f64 = 90.0;
const NAME_HIT_SCORE: f64 = 0.6;
const ENTITY_EXACT_NAME_SCORE: f64 = 0.96;
const ENTITY_PREFIX_NAME_SCORE: f64 = 0.86;
const ENTITY_SUBSTRING_NAME_SCORE: f64 = 0.72;
const TAG_HIT_SCORE: f64 = 0.58;
const DEFAULT_RECORD_DETAIL_CHARS: usize = 4000;
const MAX_RECORD_DETAIL_CHARS: usize = 12000;
const HYBRID_CANDIDATE_MULTIPLIER: usize = 4;
const MIN_VEC0_K: usize = 24;
const MAX_VEC0_K: usize = 4096;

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

fn like_prefix_lower(raw: &str) -> Option<String> {
    let needle = raw.trim().to_lowercase();
    if needle.is_empty() {
        return None;
    }
    let mut pattern = String::with_capacity(needle.len() + 1);
    for ch in needle.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            pattern.push('\\');
        }
        pattern.push(ch);
    }
    pattern.push('%');
    Some(pattern)
}
fn recency_score(age_days: Option<f64>) -> f64 {
    match age_days {
        Some(age) if age.is_finite() => 0.5_f64.powf(age.max(0.0) / RECENCY_HALF_LIFE_DAYS),
        _ => 0.25,
    }
}

fn combined_search_score(lexical: f64, age_days: Option<f64>) -> f64 {
    lexical * 0.7 + recency_score(age_days) * 0.3
}

fn preview_of(text: &str, max: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max {
        trimmed.to_string()
    } else {
        format!("{}...", truncate_to_boundary(trimmed, max).trim_end())
    }
}

fn truncate_to_boundary(value: &str, max: usize) -> &str {
    value
        .char_indices()
        .nth(max)
        .map_or(value, |(index, _)| &value[..index])
}

fn is_retrievable_record_type(record_type: &str) -> bool {
    super::record_ref::record_table(record_type).is_some()
}

fn record_ref(record_type: &str, record_id: &str) -> String {
    format!("{record_type}:{record_id}")
}

struct ParsedSearchQuery {
    text: String,
    tag_filters: Vec<String>,
}

// `brain search` is the Rust twin of core's `globalSearch`
// (packages/core/src/retrieval). The tag grammar (`parse_search_query`), tag
// SQL (`tag_filter_sql`/`tag_hits`), and merge (`dedupe_and_rank_hits`) below
// mirror the sibling modules there — keep the two in sync.
fn parse_search_query(query: &str) -> ParsedSearchQuery {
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
struct SqlFragment {
    sql: String,
    params: Vec<SqlValue>,
}

fn tag_filter_sql(record_type: &str, record_id_expr: &str, tag_filters: &[String]) -> SqlFragment {
    tag_filter_sql_inner("?", Some(record_type), record_id_expr, tag_filters)
}

fn tag_filter_sql_for_expr(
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

fn should_search_tag_hits(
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

/// `brain search` — full-text across records, name matches, assets, and tags.
/// Output is the data array (stdout).
pub fn search(conn: &Connection, json: bool, query: &str, limit: usize) -> Result<(), CliError> {
    let mut hits: Vec<Value> = Vec::new();
    let parsed = parse_search_query(query);

    // Mirror core `globalSearch`: a query with no searchable tokens is "no query",
    // not a request for everything. Returning early stops a wildcard-only input
    // (e.g. "%") from collapsing into a `%%` LIKE that matches every record.
    let mq = to_match_query(&parsed.text, false);
    let like = to_like_pattern(&parsed.text);
    if mq.is_none() && like.is_none() && parsed.tag_filters.is_empty() {
        return emit_search(json, query, &hits);
    };
    let tag_like = to_like_pattern_lower(&parsed.text);

    if let Some(mq) = mq.as_deref() {
        for (table, fts, kind, record_date) in [
            ("documents", "documents_fts", "document", "t.updated_at"),
            (
                "interactions",
                "interactions_fts",
                "interaction",
                "t.occurred_at",
            ),
        ] {
            // Columns: 0=title, 1=body_text, 2=summary. Weight title highest, then the
            // summary (a curated digest / Granola note), then the raw body. Snippet from
            // body, falling back to summary then title so a summary-only record (no body)
            // still shows useful matched text.
            let tag_filter = tag_filter_sql(kind, "t.id", &parsed.tag_filters);
            let sql = format!(
                "SELECT t.id, t.title,
                        COALESCE(
                          NULLIF(snippet({fts}, 1, '[', ']', '…', 10), ''),
                          NULLIF(snippet({fts}, 2, '[', ']', '…', 10), ''),
                          NULLIF(snippet({fts}, 0, '[', ']', '…', 10), '')
                        ),
                        bm25({fts}, 10.0, 1.0, 2.0),
                        julianday('now') - julianday({record_date})
                 FROM {fts} JOIN {table} t ON t.rowid = {fts}.rowid
                 WHERE {fts} MATCH ?
                   AND t.archived_at IS NULL
                   {}
                 ORDER BY bm25({fts}, 10.0, 1.0, 2.0) LIMIT ?",
                tag_filter.sql
            );
            let mut stmt = conn.prepare(&sql)?;
            let mut query_params = vec![SqlValue::from(mq.to_string())];
            query_params.extend(tag_filter.params);
            query_params.push(SqlValue::from(limit as i64));
            let rows = stmt.query_map(params_from_iter(query_params), |row| {
                Ok(json!({
                    "kind": kind,
                    "id": row.get::<_, String>(0)?,
                    "title": row.get::<_, Option<String>>(1)?.unwrap_or_else(|| "(untitled)".into()),
                    "snippet": row.get::<_, Option<String>>(2)?.unwrap_or_default(),
                    "score": combined_search_score(
                        lexical_score(row.get::<_, f64>(3)?),
                        row.get::<_, Option<f64>>(4)?
                    ),
                }))
            })?;
            for row in rows {
                hits.push(row?);
            }
        }

        let asset_tag_filter = tag_filter_sql("asset", "s.asset_id", &parsed.tag_filters);
        let asset_sql = format!(
            "SELECT s.asset_id,
                    s.title,
                    s.subtitle,
                    COALESCE(
                      NULLIF(snippet(assets_fts, 0, '[', ']', '…', 10), ''),
                      NULLIF(snippet(assets_fts, 2, '[', ']', '…', 10), ''),
                      NULLIF(snippet(assets_fts, 3, '[', ']', '…', 10), ''),
                      NULLIF(snippet(assets_fts, 1, '[', ']', '…', 10), '')
                    ),
                    bm25(assets_fts, 10.0, 2.0, 2.0, 1.0),
                    julianday('now') - julianday(s.updated_at)
             FROM assets_fts
             JOIN asset_search s ON s.rowid = assets_fts.rowid
             JOIN assets a ON a.id = s.asset_id
             WHERE assets_fts MATCH ?
               AND a.archived_at IS NULL
               {}
             ORDER BY bm25(assets_fts, 10.0, 2.0, 2.0, 1.0)
             LIMIT ?",
            asset_tag_filter.sql
        );
        let mut asset_stmt = conn.prepare(&asset_sql)?;
        let mut asset_params = vec![SqlValue::from(mq.to_string())];
        asset_params.extend(asset_tag_filter.params);
        asset_params.push(SqlValue::from(limit as i64));
        let asset_rows = asset_stmt.query_map(params_from_iter(asset_params), |row| {
            Ok(json!({
                "kind": "asset",
                "id": row.get::<_, String>(0)?,
                "title": row.get::<_, String>(1)?,
                "subtitle": row.get::<_, Option<String>>(2)?,
                "snippet": row.get::<_, Option<String>>(3)?,
                "score": combined_search_score(
                    lexical_score(row.get::<_, f64>(4)?),
                    row.get::<_, Option<f64>>(5)?
                ),
            }))
        })?;
        for row in asset_rows {
            hits.push(row?);
        }

        let chunk_tag_filter =
            tag_filter_sql_for_expr("cc.record_type", "cc.record_id", &parsed.tag_filters);
        let chunk_sql = format!(
            "SELECT cc.record_type,
                    cc.record_id,
                    COALESCE(
                      p.full_name,
                      o.name,
                      op.one_line_description,
                      pr.name,
                      t.title,
                      ti.title,
                      an.title,
                      ef.key,
                      m.claim,
                      '(untitled)'
                    ) AS title,
                    snippet(content_chunks_fts, 0, '[', ']', '…', 10),
                    bm25(content_chunks_fts),
                    julianday('now') - julianday(COALESCE(
                      p.updated_at,
                      o.updated_at,
                      op.updated_at,
                      pr.updated_at,
                      t.updated_at,
                      ti.updated_at,
                      an.updated_at,
                      ef.updated_at,
                      m.updated_at
                    ))
             FROM content_chunks_fts
             JOIN content_chunks cc ON cc.rowid = content_chunks_fts.rowid
             LEFT JOIN people p
               ON cc.record_type = 'person' AND p.id = cc.record_id
             LEFT JOIN organizations o
               ON cc.record_type = 'organization' AND o.id = cc.record_id
             LEFT JOIN organization_profiles op
               ON cc.record_type = 'organization_profile' AND op.id = cc.record_id
             LEFT JOIN projects pr
               ON cc.record_type = 'project' AND pr.id = cc.record_id
             LEFT JOIN tasks t
               ON cc.record_type = 'task' AND t.id = cc.record_id
             LEFT JOIN interaction_transcripts tr
               ON cc.record_type = 'interaction_transcript' AND tr.id = cc.record_id
             LEFT JOIN interactions ti
               ON ti.id = tr.interaction_id
             LEFT JOIN ai_notes an
               ON cc.record_type = 'ai_note' AND an.id = cc.record_id
             LEFT JOIN extracted_facts ef
               ON cc.record_type = 'extracted_fact' AND ef.id = cc.record_id
             LEFT JOIN memories m
               ON cc.record_type = 'memory' AND m.id = cc.record_id
             WHERE content_chunks_fts MATCH ?
               AND cc.record_type NOT IN ('document', 'interaction', 'asset')
               {}
               AND (
                 (cc.record_type = 'person' AND p.archived_at IS NULL)
                 OR (cc.record_type = 'organization' AND o.archived_at IS NULL)
                 OR (cc.record_type = 'organization_profile' AND op.id IS NOT NULL)
                 OR (cc.record_type = 'project' AND pr.archived_at IS NULL)
                 OR (cc.record_type = 'task' AND t.archived_at IS NULL)
                 OR (cc.record_type = 'interaction_transcript' AND tr.id IS NOT NULL AND ti.archived_at IS NULL)
                 OR (cc.record_type = 'ai_note' AND an.id IS NOT NULL)
                 OR (cc.record_type = 'extracted_fact' AND ef.archived_at IS NULL)
                 OR (cc.record_type = 'memory' AND m.archived_at IS NULL)
               )
             ORDER BY bm25(content_chunks_fts)
             LIMIT ?",
            chunk_tag_filter.sql
        );
        let mut chunk_stmt = conn.prepare(&chunk_sql)?;
        let mut chunk_params = vec![SqlValue::from(mq.to_string())];
        chunk_params.extend(chunk_tag_filter.params);
        chunk_params.push(SqlValue::from(limit as i64));
        let chunk_rows = chunk_stmt.query_map(params_from_iter(chunk_params), |row| {
            Ok(json!({
                "kind": row.get::<_, String>(0)?,
                "id": row.get::<_, String>(1)?,
                "title": row.get::<_, Option<String>>(2)?.unwrap_or_else(|| "(untitled)".into()),
                "snippet": row.get::<_, Option<String>>(3)?.unwrap_or_default(),
                "score": combined_search_score(
                    lexical_score(row.get::<_, f64>(4)?),
                    row.get::<_, Option<f64>>(5)?
                ),
            }))
        })?;
        for row in chunk_rows {
            hits.push(row?);
        }
    }

    if let Some(like) = like.as_deref() {
        let query_lower = parsed.text.trim().to_lowercase();
        // People: match full_name, preferred_name, or primary_email; rank exact/prefix/substring matches high.
        {
            let tag_filter = tag_filter_sql("person", "people.id", &parsed.tag_filters);
            let sql = format!(
                "SELECT people.id,
                        people.full_name,
                        people.preferred_name,
                        julianday('now') - julianday(COALESCE(people.last_interaction_at, people.updated_at))
                 FROM people
                 WHERE archived_at IS NULL
                   AND (
                     full_name LIKE ? ESCAPE '\\'
                     OR COALESCE(preferred_name, '') LIKE ? ESCAPE '\\'
                     OR COALESCE(primary_email, '') LIKE ? ESCAPE '\\'
                   )
                   {}
                 ORDER BY (lower(full_name) = ? OR lower(COALESCE(preferred_name, '')) = ?) DESC,
                          length(full_name) ASC,
                          COALESCE(last_interaction_at, updated_at) DESC
                 LIMIT ?",
                tag_filter.sql
            );
            let mut stmt = conn.prepare(&sql)?;
            let mut query_params = vec![
                SqlValue::from(like.to_string()),
                SqlValue::from(like.to_string()),
                SqlValue::from(like.to_string()),
            ];
            query_params.extend(tag_filter.params);
            query_params.push(SqlValue::from(query_lower.clone()));
            query_params.push(SqlValue::from(query_lower.clone()));
            query_params.push(SqlValue::from(limit as i64));
            let rows = stmt.query_map(params_from_iter(query_params), |row| {
                let title = row
                    .get::<_, Option<String>>(1)?
                    .unwrap_or_else(|| "(untitled)".into());
                let preferred = row.get::<_, Option<String>>(2)?;
                let score = entity_search_score(
                    &parsed.text,
                    &title,
                    preferred.as_deref(),
                    row.get::<_, Option<f64>>(3)?,
                );
                Ok(json!({
                    "kind": "person",
                    "id": row.get::<_, String>(0)?,
                    "title": title,
                    "snippet": Value::Null,
                    "score": score,
                }))
            })?;
            for row in rows {
                hits.push(row?);
            }
        }

        for (table, name_col, kind, is_entity) in [
            ("organizations", "name", "organization", true),
            ("projects", "name", "project", true),
            ("tasks", "title", "task", false),
        ] {
            let record_id = format!("{table}.id");
            let tag_filter = tag_filter_sql(kind, &record_id, &parsed.tag_filters);
            let record_date = format!("{table}.updated_at");
            let sql = format!(
                "SELECT {table}.id, {name_col}, julianday('now') - julianday({record_date})
                 FROM {table}
                 WHERE archived_at IS NULL
                   AND {name_col} LIKE ? ESCAPE '\\'
                   {}
                 ORDER BY (lower({name_col}) = ?) DESC, length({name_col}) ASC, {record_date} DESC
                 LIMIT ?",
                tag_filter.sql
            );
            let mut stmt = conn.prepare(&sql)?;
            let mut query_params = vec![SqlValue::from(like.to_string())];
            query_params.extend(tag_filter.params);
            query_params.push(SqlValue::from(query_lower.clone()));
            query_params.push(SqlValue::from(limit as i64));
            let rows = stmt.query_map(params_from_iter(query_params), |row| {
                let title = row
                    .get::<_, Option<String>>(1)?
                    .unwrap_or_else(|| "(untitled)".into());
                let age = row.get::<_, Option<f64>>(2)?;
                let score = if is_entity {
                    entity_search_score(&parsed.text, &title, None, age)
                } else {
                    combined_search_score(NAME_HIT_SCORE, age)
                };
                Ok(json!({
                    "kind": kind,
                    "id": row.get::<_, String>(0)?,
                    "title": title,
                    "snippet": Value::Null,
                    "score": score,
                }))
            })?;
            for row in rows {
                hits.push(row?);
            }
        }
    }

    if should_search_tag_hits(conn, &parsed.text, tag_like.as_deref(), &parsed.tag_filters)? {
        hits.extend(tag_hits(
            conn,
            tag_like.as_deref(),
            &parsed.tag_filters,
            limit,
        )?);
    }

    let hits = dedupe_and_rank_hits(hits, limit);
    emit_search(json, query, &hits)
}

fn dedupe_and_rank_hits(hits: Vec<Value>, limit: usize) -> Vec<Value> {
    // Merge all kinds, rank by score, and apply one final cap — like the app's
    // `globalSearch`, instead of returning up to `limit` rows per source table.
    let mut unique_hits: Vec<Value> = Vec::new();
    let mut seen: HashMap<(String, String), usize> = HashMap::new();
    for hit in hits {
        let key = (
            hit["kind"].as_str().unwrap_or("").to_string(),
            hit["id"].as_str().unwrap_or("").to_string(),
        );
        if let Some(index) = seen.get(&key).copied() {
            let existing_score = unique_hits[index]["score"].as_f64().unwrap_or(0.0);
            let new_score = hit["score"].as_f64().unwrap_or(0.0);
            let existing_has_snippet = unique_hits[index]["snippet"].as_str().is_some();
            let new_has_snippet = hit["snippet"].as_str().is_some();
            if new_score > existing_score
                || (new_score == existing_score && !existing_has_snippet && new_has_snippet)
            {
                unique_hits[index] = hit;
            }
        } else {
            seen.insert(key, unique_hits.len());
            unique_hits.push(hit);
        }
    }
    unique_hits.sort_by(|a, b| {
        let sb = b["score"].as_f64().unwrap_or(0.0);
        let sa = a["score"].as_f64().unwrap_or(0.0);
        // Tie-break equal scores by title so ordering is deterministic, mirroring
        // core's `dedupeAndRank`. (This is byte ordering rather than JS
        // `localeCompare`, so non-ASCII titles can differ slightly.)
        sb.partial_cmp(&sa)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                let ta = a["title"].as_str().unwrap_or("");
                let tb = b["title"].as_str().unwrap_or("");
                ta.cmp(tb)
            })
    });
    unique_hits.truncate(limit);
    unique_hits
}

fn tag_hits(
    conn: &Connection,
    tag_like: Option<&str>,
    tag_filters: &[String],
    limit: usize,
) -> Result<Vec<Value>, CliError> {
    let tag_text_sql = if tag_like.is_some() {
        " AND EXISTS (
            SELECT 1
            FROM taggings text_taggings
            JOIN tags text_tags ON text_tags.id = text_taggings.tag_id
            WHERE text_taggings.record_type = records.kind
              AND text_taggings.record_id = records.id
              AND (
                lower(text_tags.name) LIKE ? ESCAPE '\\'
                OR lower(COALESCE(text_tags.slug, '')) LIKE ? ESCAPE '\\'
              )
          )"
    } else {
        ""
    };
    let tag_filter = tag_filter_sql_for_expr("records.kind", "records.id", tag_filters);
    let sql = format!(
        "WITH records(kind, id, title, subtitle, record_date) AS (
           SELECT 'person', id, full_name, headline, updated_at
           FROM people
           WHERE archived_at IS NULL
           UNION ALL
           SELECT 'organization', id, name, kind, updated_at
           FROM organizations
           WHERE archived_at IS NULL
           UNION ALL
           SELECT 'project', id, name, status, updated_at
           FROM projects
           WHERE archived_at IS NULL
           UNION ALL
           SELECT 'task', id, title, status, COALESCE(due_at, scheduled_for, updated_at)
           FROM tasks
           WHERE archived_at IS NULL
           UNION ALL
           SELECT 'document', id, title, kind, updated_at
           FROM documents
           WHERE archived_at IS NULL
           UNION ALL
           SELECT 'interaction', id, title, kind, COALESCE(occurred_at, updated_at)
           FROM interactions
           WHERE archived_at IS NULL
           UNION ALL
           SELECT 'asset',
                  id,
                  COALESCE(NULLIF(trim(original_filename), ''), storage_path),
                  COALESCE(NULLIF(trim(mime_type), ''), NULLIF(trim(kind), '')),
                  updated_at
           FROM assets
           WHERE archived_at IS NULL
         )
         SELECT
           records.kind,
           records.id,
           records.title,
           records.subtitle,
           (
             SELECT 'Tagged #' || group_concat(label, ', #')
             FROM (
               SELECT DISTINCT COALESCE(NULLIF(trim(tags.slug), ''), tags.name) AS label
               FROM taggings
               JOIN tags ON tags.id = taggings.tag_id
               WHERE taggings.record_type = records.kind
                 AND taggings.record_id = records.id
               ORDER BY label ASC
             )
           ) AS snippet
           ,
           julianday('now') - julianday(records.record_date)
         FROM records
         WHERE 1 = 1
           {}
           {tag_text_sql}
         ORDER BY records.record_date DESC
         LIMIT ?",
        tag_filter.sql
    );
    let mut stmt = conn.prepare(&sql)?;
    let mut hits = Vec::new();
    let mut query_params = tag_filter.params;
    if let Some(tag_like) = tag_like {
        query_params.push(SqlValue::from(tag_like.to_string()));
        query_params.push(SqlValue::from(tag_like.to_string()));
    }
    query_params.push(SqlValue::from(limit as i64));
    let rows = stmt.query_map(params_from_iter(query_params), tag_hit_from_row)?;
    for row in rows {
        hits.push(row?);
    }
    Ok(hits)
}

fn tag_hit_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "kind": row.get::<_, String>(0)?,
        "id": row.get::<_, String>(1)?,
        "title": row.get::<_, Option<String>>(2)?.unwrap_or_else(|| "(untitled)".into()),
        "subtitle": row.get::<_, Option<String>>(3)?,
        "snippet": row.get::<_, Option<String>>(4)?,
        "score": combined_search_score(TAG_HIT_SCORE, row.get::<_, Option<f64>>(5)?),
    }))
}

/// Render `brain search` hits as a JSON data array or a compact human table.
fn emit_search(json: bool, query: &str, hits: &[Value]) -> Result<(), CliError> {
    if json {
        return print_json(&json!({ "query": query, "results": hits }));
    }
    if hits.is_empty() {
        println!("(no matches)");
    }
    for hit in hits {
        println!(
            "{:>12}  {}  {}",
            hit["kind"].as_str().unwrap_or(""),
            hit["id"].as_str().unwrap_or(""),
            hit["title"].as_str().unwrap_or("")
        );
    }
    Ok(())
}

#[derive(Default)]
pub struct RetrieveArgs<'a> {
    pub query: Option<&'a str>,
    pub record_types: Vec<&'a str>,
    pub kinds: Vec<&'a str>,
    pub person: Option<&'a str>,
    pub project: Option<&'a str>,
    pub after: Option<&'a str>,
    pub before: Option<&'a str>,
    pub sort: &'a str,
    pub limit: usize,
    pub max_per_record: Option<usize>,
    pub lexical_only: bool,
}

#[derive(Default)]
pub struct GetRecordsArgs<'a> {
    pub records: Vec<&'a str>,
    pub chunk_ids: Vec<&'a str>,
    pub max_chars_per_record: usize,
}

struct RetrievalFilter {
    sql: String,
    params: Vec<SqlValue>,
    record_types: Vec<String>,
    has_non_record_type_filter: bool,
}

struct RetrievedChunkRow {
    chunk_id: String,
    text: String,
    content_hash: Option<String>,
    snippet: String,
    record_type: String,
    record_id: String,
    record_title: Option<String>,
    record_date: Option<String>,
    chunk_index: i64,
    score: f64,
    lexical_score: f64,
}

const CHUNK_RECORD_JOINS: &str = "
  LEFT JOIN people p ON p.id = cc.record_id AND cc.record_type = 'person'
  LEFT JOIN organizations o ON o.id = cc.record_id AND cc.record_type = 'organization'
  LEFT JOIN organization_profiles op ON op.id = cc.record_id AND cc.record_type = 'organization_profile'
  LEFT JOIN projects pr ON pr.id = cc.record_id AND cc.record_type = 'project'
  LEFT JOIN tasks t ON t.id = cc.record_id AND cc.record_type = 'task'
  LEFT JOIN documents d ON d.id = cc.record_id AND cc.record_type = 'document'
  LEFT JOIN interactions i ON i.id = cc.record_id AND cc.record_type = 'interaction'
  LEFT JOIN interaction_transcripts tr ON tr.id = cc.record_id AND cc.record_type = 'interaction_transcript'
  LEFT JOIN interactions transcript_interaction ON transcript_interaction.id = tr.interaction_id
  LEFT JOIN ai_notes an ON an.id = cc.record_id AND cc.record_type = 'ai_note'
  LEFT JOIN extracted_facts ef ON ef.id = cc.record_id AND cc.record_type = 'extracted_fact'
  LEFT JOIN memories m ON m.id = cc.record_id AND cc.record_type = 'memory'
  LEFT JOIN assets a ON a.id = cc.record_id AND cc.record_type = 'asset'
";

const CHUNK_VISIBILITY_FILTER: &str = "(
    (cc.record_type = 'person' AND p.archived_at IS NULL)
    OR (cc.record_type = 'organization' AND o.archived_at IS NULL)
    OR (cc.record_type = 'organization_profile' AND op.id IS NOT NULL)
    OR (cc.record_type = 'project' AND pr.archived_at IS NULL)
    OR (cc.record_type = 'task' AND t.archived_at IS NULL)
    OR (cc.record_type = 'document' AND d.archived_at IS NULL)
    OR (cc.record_type = 'interaction' AND i.archived_at IS NULL)
    OR (cc.record_type = 'interaction_transcript' AND tr.id IS NOT NULL AND transcript_interaction.archived_at IS NULL)
    OR (cc.record_type = 'ai_note' AND an.id IS NOT NULL)
    OR (cc.record_type = 'extracted_fact' AND ef.archived_at IS NULL)
    OR (cc.record_type = 'memory' AND m.archived_at IS NULL)
    OR (cc.record_type = 'asset' AND a.archived_at IS NULL)
)";

const CHUNK_RECORD_TITLE: &str = "COALESCE(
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

const CHUNK_RECORD_DATE: &str = "COALESCE(
    i.occurred_at,
    transcript_interaction.occurred_at,
    d.occurred_at,
    d.authored_at,
    t.due_at,
    an.generated_at,
    ef.observed_at,
    m.valid_from,
    p.last_interaction_at,
    d.updated_at,
    i.updated_at,
    p.updated_at,
    o.updated_at,
    pr.updated_at,
    t.updated_at,
    an.updated_at,
    ef.updated_at,
    m.updated_at,
    a.updated_at
)";

fn inclusive_upper_bound(value: &str) -> String {
    if value.len() == 10
        && value.as_bytes().get(4) == Some(&b'-')
        && value.as_bytes().get(7) == Some(&b'-')
    {
        format!("{value}T23:59:59.999Z")
    } else {
        value.to_string()
    }
}

const RETRIEVAL_STOPWORDS: &[&str] = &[
    "a", "an", "the", "and", "or", "of", "to", "in", "on", "for", "with", "about", "from", "by",
    "at", "is", "are", "was", "were", "be", "did", "do", "does", "have", "has", "had", "my", "me",
    "i", "we", "our", "you", "your", "what", "when", "where", "who", "which", "how", "that",
    "this", "these", "those", "it", "its", "text", "email", "message", "note", "find", "search",
    "show", "get", "link", "number",
];

fn is_retrieval_stopword(token: &str) -> bool {
    RETRIEVAL_STOPWORDS.contains(&token)
}

fn extract_content_terms(query: &str) -> Vec<String> {
    let lower = query.to_lowercase();
    let mut terms: Vec<String> = Vec::new();
    for raw in lower.split(|c: char| !c.is_alphanumeric()) {
        if raw.is_empty() || is_retrieval_stopword(raw) {
            continue;
        }
        let term = raw.to_string();
        if !terms.contains(&term) {
            terms.push(term);
        }
    }
    terms
}

fn effective_max_per_record(max_per_record: Option<usize>, limit: usize) -> usize {
    match max_per_record {
        Some(n) => n.max(1),
        None => {
            if limit <= 10 {
                1
            } else {
                2
            }
        }
    }
}

fn term_present_in(haystack_lower: &str, term: &str) -> bool {
    if haystack_lower.is_empty() || term.is_empty() {
        return false;
    }
    let prefix_ok = term.chars().count() >= 3;
    haystack_lower
        .split(|c: char| !c.is_alphanumeric())
        .any(|tok| !tok.is_empty() && (tok == term || (prefix_ok && tok.starts_with(term))))
}

fn title_and_participant_bonus_weighted(
    weighted_terms: &[(String, f64)],
    title: Option<&str>,
    participants: Option<&str>,
) -> f64 {
    let total_weight: f64 = weighted_terms.iter().map(|(_, w)| *w).sum();
    if total_weight <= 0.0 {
        return 0.0;
    }
    let title_lower = title.unwrap_or("").to_lowercase();
    let part_lower = participants.unwrap_or("").to_lowercase();
    let mut title_weight = 0.0;
    let mut part_weight = 0.0;
    for (term, weight) in weighted_terms {
        if !title_lower.is_empty() && term_present_in(&title_lower, term) {
            title_weight += weight;
        }
        if !part_lower.is_empty() && term_present_in(&part_lower, term) {
            part_weight += weight;
        }
    }
    let t_bonus = 0.25 * (title_weight / total_weight);
    let p_bonus = 0.15 * (part_weight / total_weight);
    (t_bonus + p_bonus).min(0.30)
}

fn fts_term_expr(term: &str) -> String {
    if term.chars().count() >= 3 {
        format!("\"{term}\"*")
    } else {
        format!("\"{term}\"")
    }
}

/// Compute per-term FTS5 document frequency (`df`) and squared smooth IDF weight
/// (`((N + 1) / (df + 1)).ln().max(0.1)^2`) for each content term.
fn compute_term_idf_weights(
    conn: &Connection,
    content_terms: &[String],
) -> Result<Vec<(String, i64, f64)>, CliError> {
    if content_terms.is_empty() {
        return Ok(Vec::new());
    }
    let total_chunks: i64 =
        conn.query_row("SELECT COUNT(*) FROM content_chunks", [], |row| row.get(0))?;
    let n = total_chunks.max(1) as f64;
    let mut out = Vec::with_capacity(content_terms.len());
    for term in content_terms {
        let expr = fts_term_expr(term);
        let df: i64 = conn.query_row(
            "SELECT COUNT(*) FROM content_chunks_fts WHERE content_chunks_fts MATCH ?1",
            params![expr],
            |row| row.get(0),
        )?;
        let idf = ((n + 1.0) / (df as f64 + 1.0)).ln().max(0.1);
        out.push((term.clone(), df, idf * idf));
    }
    Ok(out)
}

/// Build a compact snippet from chunk text with `[matched]` highlights centered
/// around the earliest occurrence of the highest-priority term in `terms`.
/// Computing snippets in Rust on only the final top-N rows avoids invoking
/// SQLite FTS5 `snippet()` across every pre-LIMIT match row.
fn highlight_snippet(text: &str, terms: &[String], max_chars: usize) -> String {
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
            tokens.push((s, idx, compact[s..idx].to_lowercase()));
        }
    }
    if let Some(s) = start {
        tokens.push((s, compact.len(), compact[s..].to_lowercase()));
    }

    let token_matches = |tok: &str, term: &str| -> bool {
        if tok.is_empty() || term.is_empty() {
            return false;
        }
        tok == term || (term.chars().count() >= 3 && tok.starts_with(term))
    };

    let anchor_byte = terms.iter().find_map(|term| {
        tokens
            .iter()
            .find(|(_, _, tok)| token_matches(tok, term))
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
        if terms.iter().any(|term| token_matches(tok, term)) {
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

fn resolve_person_ids_for_filter(conn: &Connection, raw: &str) -> Result<Vec<String>, CliError> {
    let key = raw.trim();
    if key.is_empty() {
        return Ok(Vec::new());
    }
    // 1. Exact ID match
    if let Some(id) = conn
        .query_row(
            "SELECT id FROM people WHERE id = ?1 AND archived_at IS NULL LIMIT 1",
            params![key],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    {
        return Ok(vec![id]);
    }
    // 2. Case-insensitive exact match on full_name, preferred_name, primary_email, or person_emails
    let lower = key.to_lowercase();
    {
        let mut stmt = conn.prepare(
            "SELECT p.id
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
             ORDER BY COALESCE(p.last_interaction_at, p.updated_at) DESC, p.id ASC",
        )?;
        let exact: Vec<String> = stmt
            .query_map(params![&lower], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<_>>()?;
        if !exact.is_empty() {
            return Ok(exact);
        }
    }
    // 3. Prefix/substring match on full_name, preferred_name, or primary_email
    if let Some(like) = to_like_pattern_lower(key) {
        let mut stmt = conn.prepare(
            "SELECT p.id
             FROM people p
             WHERE p.archived_at IS NULL
               AND (
                 lower(p.full_name) LIKE ?1 ESCAPE '\\'
                 OR lower(COALESCE(p.preferred_name, '')) LIKE ?1 ESCAPE '\\'
                 OR lower(COALESCE(p.primary_email, '')) LIKE ?1 ESCAPE '\\'
               )
             ORDER BY COALESCE(p.last_interaction_at, p.updated_at) DESC, p.id ASC
             LIMIT 10",
        )?;
        let matches: Vec<String> = stmt
            .query_map(params![&like], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<_>>()?;
        return Ok(matches);
    }
    Ok(Vec::new())
}

fn resolve_project_ids_for_filter(conn: &Connection, raw: &str) -> Result<Vec<String>, CliError> {
    let key = raw.trim();
    if key.is_empty() {
        return Ok(Vec::new());
    }
    // 1. Exact ID match
    if let Some(id) = conn
        .query_row(
            "SELECT id FROM projects WHERE id = ?1 AND archived_at IS NULL LIMIT 1",
            params![key],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    {
        return Ok(vec![id]);
    }
    // 2. Case-insensitive exact match on name
    let lower = key.to_lowercase();
    {
        let mut stmt = conn.prepare(
            "SELECT id
             FROM projects
             WHERE archived_at IS NULL AND lower(name) = ?1
             ORDER BY (status = 'active') DESC, updated_at DESC, id ASC",
        )?;
        let exact: Vec<String> = stmt
            .query_map(params![&lower], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<_>>()?;
        if !exact.is_empty() {
            return Ok(exact);
        }
    }
    // 3. Case-insensitive substring match on name
    if let Some(like) = to_like_pattern_lower(key) {
        let mut stmt = conn.prepare(
            "SELECT id
             FROM projects
             WHERE archived_at IS NULL AND lower(name) LIKE ?1 ESCAPE '\\'
             ORDER BY (status = 'active') DESC, updated_at DESC, id ASC
             LIMIT 10",
        )?;
        let matches: Vec<String> = stmt
            .query_map(params![&like], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<_>>()?;
        return Ok(matches);
    }
    Ok(Vec::new())
}

fn push_ids(params: &mut Vec<SqlValue>, ids: &[String]) {
    params.extend(ids.iter().cloned().map(SqlValue::from));
}

fn retrieval_filter(
    conn: &Connection,
    args: &RetrieveArgs<'_>,
) -> Result<RetrievalFilter, CliError> {
    let mut clauses = Vec::new();
    let mut params = Vec::new();
    let mut record_types = Vec::new();
    let mut has_non_record_type_filter = false;

    if !args.record_types.is_empty() {
        for record_type in &args.record_types {
            if !is_retrievable_record_type(record_type) {
                return Err(CliError::Runtime(format!(
                    "unsupported --record-type '{record_type}'"
                )));
            }
            record_types.push((*record_type).to_string());
        }
        let placeholders = std::iter::repeat_n("?", args.record_types.len())
            .collect::<Vec<_>>()
            .join(", ");
        clauses.push(format!("cc.record_type IN ({placeholders})"));
        params.extend(
            args.record_types
                .iter()
                .map(|record_type| SqlValue::from((*record_type).to_string())),
        );
    }

    if !args.kinds.is_empty() {
        has_non_record_type_filter = true;
        let placeholders = std::iter::repeat_n("?", args.kinds.len())
            .collect::<Vec<_>>()
            .join(", ");
        clauses.push(format!(
            "(i.kind IN ({placeholders}) OR transcript_interaction.kind IN ({placeholders}))"
        ));
        params.extend(
            args.kinds
                .iter()
                .map(|kind| SqlValue::from((*kind).to_string())),
        );
        params.extend(
            args.kinds
                .iter()
                .map(|kind| SqlValue::from((*kind).to_string())),
        );
    }

    if let Some(person_raw) = args.person.map(str::trim).filter(|s| !s.is_empty()) {
        has_non_record_type_filter = true;
        let person_ids = resolve_person_ids_for_filter(conn, person_raw)?;
        let participant_like = to_like_pattern_lower(person_raw);
        if !person_ids.is_empty() {
            let ph = std::iter::repeat_n("?", person_ids.len())
                .collect::<Vec<_>>()
                .join(", ");
            if let Some(like) = participant_like {
                let ip_match = format!(
                    "(ip.person_id IN ({ph})
                      OR (
                        ip.person_id IS NULL
                        AND (
                          lower(COALESCE(ip.display_name, '')) LIKE ? ESCAPE '\\'
                          OR lower(COALESCE(ip.handle, '')) LIKE ? ESCAPE '\\'
                        )
                      ))"
                );
                clauses.push(format!(
                    "(
                        (cc.record_type = 'person' AND cc.record_id IN ({ph}))
                        OR (cc.record_type = 'interaction' AND EXISTS (
                            SELECT 1 FROM interaction_participants ip
                            WHERE ip.interaction_id = cc.record_id AND {ip_match}
                        ))
                        OR (cc.record_type = 'interaction_transcript' AND EXISTS (
                            SELECT 1 FROM interaction_participants ip
                            WHERE ip.interaction_id = tr.interaction_id AND {ip_match}
                        ))
                        OR (cc.record_type = 'document' AND EXISTS (
                            SELECT 1 FROM document_people dp
                            WHERE dp.document_id = cc.record_id AND dp.person_id IN ({ph})
                        ))
                        OR (cc.record_type = 'task' AND EXISTS (
                            SELECT 1 FROM task_people tp
                            WHERE tp.task_id = cc.record_id AND tp.person_id IN ({ph})
                        ))
                        OR (cc.record_type = 'memory' AND EXISTS (
                            SELECT 1 FROM memory_links ml
                            WHERE ml.memory_id = cc.record_id AND ml.record_type = 'person' AND ml.record_id IN ({ph})
                        ))
                        OR (cc.record_type = 'extracted_fact' AND ef.subject_type = 'person' AND ef.subject_id IN ({ph}))
                        OR (cc.record_type = 'project' AND EXISTS (
                            SELECT 1 FROM project_people pp
                            WHERE pp.project_id = cc.record_id AND pp.person_id IN ({ph})
                        ))
                        OR (cc.record_type = 'ai_note' AND (
                            (an.subject_type = 'person' AND an.subject_id IN ({ph}))
                            OR (an.interaction_id IS NOT NULL AND EXISTS (
                                SELECT 1 FROM interaction_participants ip
                                WHERE ip.interaction_id = an.interaction_id AND {ip_match}
                            ))
                            OR (an.document_id IS NOT NULL AND EXISTS (
                                SELECT 1 FROM document_people dp
                                WHERE dp.document_id = an.document_id AND dp.person_id IN ({ph})
                            ))
                        ))
                    )"
                ));
                // 1. person
                push_ids(&mut params, &person_ids);
                // 2. interaction
                push_ids(&mut params, &person_ids);
                params.push(SqlValue::from(like.clone()));
                params.push(SqlValue::from(like.clone()));
                // 3. interaction_transcript
                push_ids(&mut params, &person_ids);
                params.push(SqlValue::from(like.clone()));
                params.push(SqlValue::from(like.clone()));
                // 4-9. document, task, memory, extracted_fact, project, ai_note subject
                for _ in 0..6 {
                    push_ids(&mut params, &person_ids);
                }
                // 10. ai_note interaction
                push_ids(&mut params, &person_ids);
                params.push(SqlValue::from(like.clone()));
                params.push(SqlValue::from(like));
                // 11. ai_note document
                push_ids(&mut params, &person_ids);
            } else {
                clauses.push(format!(
                    "(
                        (cc.record_type = 'person' AND cc.record_id IN ({ph}))
                        OR (cc.record_type = 'interaction' AND EXISTS (
                            SELECT 1 FROM interaction_participants ip
                            WHERE ip.interaction_id = cc.record_id AND ip.person_id IN ({ph})
                        ))
                        OR (cc.record_type = 'interaction_transcript' AND EXISTS (
                            SELECT 1 FROM interaction_participants ip
                            WHERE ip.interaction_id = tr.interaction_id AND ip.person_id IN ({ph})
                        ))
                        OR (cc.record_type = 'document' AND EXISTS (
                            SELECT 1 FROM document_people dp
                            WHERE dp.document_id = cc.record_id AND dp.person_id IN ({ph})
                        ))
                        OR (cc.record_type = 'task' AND EXISTS (
                            SELECT 1 FROM task_people tp
                            WHERE tp.task_id = cc.record_id AND tp.person_id IN ({ph})
                        ))
                        OR (cc.record_type = 'memory' AND EXISTS (
                            SELECT 1 FROM memory_links ml
                            WHERE ml.memory_id = cc.record_id AND ml.record_type = 'person' AND ml.record_id IN ({ph})
                        ))
                        OR (cc.record_type = 'extracted_fact' AND ef.subject_type = 'person' AND ef.subject_id IN ({ph}))
                        OR (cc.record_type = 'project' AND EXISTS (
                            SELECT 1 FROM project_people pp
                            WHERE pp.project_id = cc.record_id AND pp.person_id IN ({ph})
                        ))
                        OR (cc.record_type = 'ai_note' AND (
                            (an.subject_type = 'person' AND an.subject_id IN ({ph}))
                            OR (an.interaction_id IS NOT NULL AND EXISTS (
                                SELECT 1 FROM interaction_participants ip
                                WHERE ip.interaction_id = an.interaction_id AND ip.person_id IN ({ph})
                            ))
                            OR (an.document_id IS NOT NULL AND EXISTS (
                                SELECT 1 FROM document_people dp
                                WHERE dp.document_id = an.document_id AND dp.person_id IN ({ph})
                            ))
                        ))
                    )"
                ));
                for _ in 0..11 {
                    push_ids(&mut params, &person_ids);
                }
            }
        } else if let Some(like) = participant_like {
            // Unpromoted-participant fallback: even when no `people` row matches,
            // match interactions/transcripts/notes whose `interaction_participants`
            // display_name or handle matches the query.
            clauses.push(
                "(
                    (cc.record_type = 'interaction' AND EXISTS (
                        SELECT 1 FROM interaction_participants ip
                        WHERE ip.interaction_id = cc.record_id
                          AND (
                            lower(COALESCE(ip.display_name, '')) LIKE ? ESCAPE '\\'
                            OR lower(COALESCE(ip.handle, '')) LIKE ? ESCAPE '\\'
                          )
                    ))
                    OR (cc.record_type = 'interaction_transcript' AND EXISTS (
                        SELECT 1 FROM interaction_participants ip
                        WHERE ip.interaction_id = tr.interaction_id
                          AND (
                            lower(COALESCE(ip.display_name, '')) LIKE ? ESCAPE '\\'
                            OR lower(COALESCE(ip.handle, '')) LIKE ? ESCAPE '\\'
                          )
                    ))
                    OR (cc.record_type = 'ai_note' AND an.interaction_id IS NOT NULL AND EXISTS (
                        SELECT 1 FROM interaction_participants ip
                        WHERE ip.interaction_id = an.interaction_id
                          AND (
                            lower(COALESCE(ip.display_name, '')) LIKE ? ESCAPE '\\'
                            OR lower(COALESCE(ip.handle, '')) LIKE ? ESCAPE '\\'
                          )
                    ))
                )"
                .to_string(),
            );
            for _ in 0..6 {
                params.push(SqlValue::from(like.clone()));
            }
        } else {
            clauses.push("1 = 0".to_string());
        }
    }

    if let Some(project_raw) = args.project.map(str::trim).filter(|s| !s.is_empty()) {
        has_non_record_type_filter = true;
        let project_ids = resolve_project_ids_for_filter(conn, project_raw)?;
        if project_ids.is_empty() {
            clauses.push("1 = 0".to_string());
        } else {
            let ph = std::iter::repeat_n("?", project_ids.len())
                .collect::<Vec<_>>()
                .join(", ");
            clauses.push(format!(
                "(
                    (cc.record_type = 'project' AND cc.record_id IN ({ph}))
                    OR (cc.record_type = 'interaction' AND EXISTS (
                        SELECT 1 FROM project_interactions pi
                        WHERE pi.interaction_id = cc.record_id AND pi.project_id IN ({ph})
                    ))
                    OR (cc.record_type = 'interaction_transcript' AND EXISTS (
                        SELECT 1 FROM project_interactions pi
                        WHERE pi.interaction_id = tr.interaction_id AND pi.project_id IN ({ph})
                    ))
                    OR (cc.record_type = 'document' AND EXISTS (
                        SELECT 1 FROM project_documents pd
                        WHERE pd.document_id = cc.record_id AND pd.project_id IN ({ph})
                    ))
                    OR (cc.record_type = 'task' AND t.project_id IN ({ph}))
                    OR (cc.record_type = 'memory' AND EXISTS (
                        SELECT 1 FROM memory_links ml
                        WHERE ml.memory_id = cc.record_id AND ml.record_type = 'project' AND ml.record_id IN ({ph})
                    ))
                    OR (cc.record_type = 'extracted_fact' AND ef.subject_type = 'project' AND ef.subject_id IN ({ph}))
                    OR (cc.record_type = 'ai_note' AND (
                        (an.subject_type = 'project' AND an.subject_id IN ({ph}))
                        OR (an.interaction_id IS NOT NULL AND EXISTS (
                            SELECT 1 FROM project_interactions pi
                            WHERE pi.interaction_id = an.interaction_id AND pi.project_id IN ({ph})
                        ))
                        OR (an.document_id IS NOT NULL AND EXISTS (
                            SELECT 1 FROM project_documents pd
                            WHERE pd.document_id = an.document_id AND pd.project_id IN ({ph})
                        ))
                    ))
                )"
            ));
            for _ in 0..10 {
                push_ids(&mut params, &project_ids);
            }
        }
    }

    if let Some(after) = args.after {
        has_non_record_type_filter = true;
        clauses.push(format!("{CHUNK_RECORD_DATE} >= ?"));
        params.push(SqlValue::from(after.to_string()));
    }

    if let Some(before) = args.before {
        has_non_record_type_filter = true;
        clauses.push(format!("{CHUNK_RECORD_DATE} <= ?"));
        params.push(SqlValue::from(inclusive_upper_bound(before)));
    }

    let sql = if clauses.is_empty() {
        String::new()
    } else {
        format!(" AND {}", clauses.join(" AND "))
    };
    Ok(RetrievalFilter {
        sql,
        params,
        record_types,
        has_non_record_type_filter,
    })
}

fn retrieve_hit_json(hit: &RetrievedChunkRow) -> Value {
    json!({
        "chunkId": hit.chunk_id,
        "chunkIndex": hit.chunk_index,
        "recordType": hit.record_type,
        "recordId": hit.record_id,
        "recordRef": record_ref(&hit.record_type, &hit.record_id),
        "title": hit.record_title,
        "date": hit.record_date,
        "snippet": hit.snippet,
        "score": hit.score,
    })
}

/// Normalize chunk text for content-level deduplication across distinct chunk
/// ids. Strips repeated `>` quote markers, `*`/`_` markdown emphasis, and
/// collapses whitespace so deeply quoted reply variations collapse cleanly.
fn normalized_evidence_text(text: &str) -> String {
    let nfkc: String = text.nfkc().collect();
    let cleaned: String = nfkc
        .to_lowercase()
        .chars()
        .filter_map(|ch| match ch {
            '>' => Some(' '),
            '*' | '_' => None,
            other => Some(other),
        })
        .collect();
    cleaned.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Deduplicate hits by non-empty `content_hash` and quote-normalized text while
/// enforcing a per-record `(record_type, record_id)` diversity cap.
fn select_diverse_hits(
    hits: Vec<RetrievedChunkRow>,
    limit: usize,
    max_per_record: usize,
) -> Vec<RetrievedChunkRow> {
    if limit == 0 {
        return Vec::new();
    }
    let per_record_cap = max_per_record.max(1);
    let mut seen_hashes: HashSet<String> = HashSet::new();
    let mut seen_texts: HashSet<String> = HashSet::new();
    let mut per_record_counts: HashMap<(String, String), usize> = HashMap::new();
    let mut selected: Vec<RetrievedChunkRow> = Vec::with_capacity(limit.min(hits.len()));

    for hit in hits {
        let rec_key = (hit.record_type.clone(), hit.record_id.clone());
        if per_record_counts.get(&rec_key).copied().unwrap_or(0) >= per_record_cap {
            continue;
        }
        let content_hash = hit
            .content_hash
            .as_deref()
            .map(str::trim)
            .filter(|h| !h.is_empty());
        let normalized = normalized_evidence_text(&hit.text);
        if content_hash.is_some_and(|h| seen_hashes.contains(h))
            || (!normalized.is_empty() && seen_texts.contains(&normalized))
        {
            continue;
        }
        if let Some(h) = content_hash {
            seen_hashes.insert(h.to_string());
        }
        if !normalized.is_empty() {
            seen_texts.insert(normalized);
        }
        *per_record_counts.entry(rec_key).or_insert(0) += 1;
        selected.push(hit);
        if selected.len() >= limit {
            break;
        }
    }

    selected
}

/// Fuse lexical FTS5 and semantic `vec0` ranked lists via Reciprocal Rank
/// Fusion (`1.0 / (60.0 + rank)`), deduplicating by `chunk_id`, non-empty
/// `content_hash`, quote-normalized text, and enforcing per-record diversity.
fn fuse_rrf(
    lexical: Vec<RetrievedChunkRow>,
    semantic: Vec<RetrievedChunkRow>,
    limit: usize,
    max_per_record: usize,
) -> Vec<RetrievedChunkRow> {
    if limit == 0 {
        return Vec::new();
    }

    struct FusedEntry {
        hit: RetrievedChunkRow,
        rrf: f64,
    }

    let mut by_chunk: HashMap<String, FusedEntry> = HashMap::new();

    for (index, hit) in lexical.into_iter().enumerate() {
        let contribution = 1.0 / (RRF_K + (index + 1) as f64);
        match by_chunk.get_mut(&hit.chunk_id) {
            Some(entry) => {
                entry.rrf += contribution;
                if entry.hit.lexical_score <= 0.0 && hit.lexical_score > 0.0 {
                    entry.hit.snippet = hit.snippet;
                    entry.hit.lexical_score = hit.lexical_score;
                }
            }
            None => {
                by_chunk.insert(
                    hit.chunk_id.clone(),
                    FusedEntry {
                        hit,
                        rrf: contribution,
                    },
                );
            }
        }
    }

    for (index, hit) in semantic.into_iter().enumerate() {
        let contribution = 1.0 / (RRF_K + (index + 1) as f64);
        match by_chunk.get_mut(&hit.chunk_id) {
            Some(entry) => {
                entry.rrf += contribution;
                // Keep the FTS5 highlighted snippet when lexical contributed.
                if entry.hit.lexical_score <= 0.0 {
                    entry.hit.snippet = hit.snippet;
                }
            }
            None => {
                by_chunk.insert(
                    hit.chunk_id.clone(),
                    FusedEntry {
                        hit,
                        rrf: contribution,
                    },
                );
            }
        }
    }

    let mut entries: Vec<FusedEntry> = by_chunk.into_values().collect();
    entries.sort_by(|a, b| {
        b.rrf
            .partial_cmp(&a.rrf)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.hit.chunk_id.cmp(&b.hit.chunk_id))
    });

    let ranked: Vec<RetrievedChunkRow> = entries
        .into_iter()
        .map(|mut entry| {
            entry.hit.score = entry.rrf;
            entry.hit
        })
        .collect();
    select_diverse_hits(ranked, limit, max_per_record)
}

struct RetrieveOutcome {
    query: String,
    mode: &'static str,
    semantic_available: bool,
    hits: Vec<RetrievedChunkRow>,
}

/// Reusable hybrid retrieval returning the structured JSON response payload.
///
/// Pass an already-loaded `LocalEmbedder` (for example from a long-lived
/// `brain mcp` server) to avoid cold-loading ONNX per call, or `None` to
/// lazily load the local model only when embeddings exist in the database.
pub fn retrieve_value(
    conn: &Connection,
    args: RetrieveArgs<'_>,
    embedder: Option<&mut LocalEmbedder>,
) -> Result<Value, CliError> {
    let outcome = retrieve_outcome(conn, args, embedder, true)?;
    Ok(json!({
        "query": outcome.query,
        "mode": outcome.mode,
        "semanticAvailable": outcome.semantic_available,
        "hits": outcome.hits.iter().map(retrieve_hit_json).collect::<Vec<_>>(),
        "count": outcome.hits.len(),
    }))
}

fn retrieve_outcome<E: TextEmbedder>(
    conn: &Connection,
    args: RetrieveArgs<'_>,
    embedder: Option<&mut E>,
    allow_lazy_load: bool,
) -> Result<RetrieveOutcome, CliError> {
    let query = args.query.unwrap_or("").trim();
    let has_query_tokens = to_match_query(query, false).is_some();
    let has_filter = !args.record_types.is_empty()
        || !args.kinds.is_empty()
        || args.person.map(str::trim).is_some_and(|s| !s.is_empty())
        || args.project.map(str::trim).is_some_and(|s| !s.is_empty())
        || args.after.is_some()
        || args.before.is_some();
    if !has_query_tokens && !has_filter {
        return Err(CliError::Runtime(
            "provide a query or at least one filter (--record-type, --kind, --person, --project, --after, --before)"
                .into(),
        ));
    }

    let sort = match args.sort {
        "relevance" | "" => "relevance",
        "recency" => "recency",
        other => return Err(CliError::Runtime(format!("unsupported --sort '{other}'"))),
    };

    let max_per_record = effective_max_per_record(args.max_per_record, args.limit);
    let filter = retrieval_filter(conn, &args)?;
    if !has_query_tokens {
        let hits = retrieve_browse(conn, query, &filter, args.limit)?;
        return Ok(RetrieveOutcome {
            query: query.to_string(),
            mode: "browse",
            semantic_available: false,
            hits,
        });
    }

    let should_try_semantic = sort == "relevance"
        && !args.lexical_only
        && args.limit > 0
        && has_embeddings(conn).unwrap_or(false);

    if should_try_semantic {
        let query_vector = match embedder {
            Some(warm) => warm.embed_batch(&[query.to_string()]).and_then(|mut vecs| {
                vecs.pop()
                    .ok_or_else(|| brain_embed::EmbedError::Model("empty query vector".into()))
            }),
            None if allow_lazy_load => {
                LocalEmbedder::load_default().and_then(|mut loaded| loaded.embed_query(query))
            }
            None => Err(brain_embed::EmbedError::Model(
                "semantic embedder not provided".into(),
            )),
        };

        match query_vector {
            Ok(vector) => {
                let candidate_limit = args
                    .limit
                    .saturating_mul(HYBRID_CANDIDATE_MULTIPLIER)
                    .min(1000)
                    .max(args.limit);
                match retrieve_semantic(conn, &vector, &filter, has_filter, candidate_limit) {
                    Ok(semantic_hits) if !semantic_hits.is_empty() => {
                        let lexical_hits = retrieve_lexical(
                            conn,
                            query,
                            &filter,
                            sort,
                            candidate_limit,
                            max_per_record,
                        )?;
                        let fused =
                            fuse_rrf(lexical_hits, semantic_hits, args.limit, max_per_record);
                        return Ok(RetrieveOutcome {
                            query: query.to_string(),
                            mode: "hybrid",
                            semantic_available: true,
                            hits: fused,
                        });
                    }
                    Ok(_) => {
                        // Semantic leg ran cleanly, but no vectors fell within the
                        // cosine-distance threshold / filters; fall back to lexical.
                    }
                    Err(err) => {
                        diag(&format!(
                            "warning: semantic query failed, falling back to lexical: {err}"
                        ));
                    }
                }
            }
            Err(err) => {
                diag(&format!(
                    "warning: semantic search unavailable, falling back to lexical: {err}"
                ));
            }
        }
    }

    let hits = retrieve_lexical(conn, query, &filter, sort, args.limit, max_per_record)?;
    Ok(RetrieveOutcome {
        query: query.to_string(),
        mode: "lexical",
        semantic_available: false,
        hits,
    })
}

/// `brain retrieve` — agent-oriented grounded recall over universal chunks.
pub fn retrieve(conn: &Connection, json: bool, args: RetrieveArgs<'_>) -> Result<(), CliError> {
    let value = retrieve_value(conn, args, None)?;
    if json {
        print_json(&value)
    } else {
        if let Some(hits) = value["hits"].as_array() {
            for hit in hits {
                println!(
                    "{:>22}  {}  {}",
                    hit["recordRef"].as_str().unwrap_or(""),
                    hit["chunkId"].as_str().unwrap_or(""),
                    hit["title"].as_str().unwrap_or("(untitled)")
                );
            }
        }
        Ok(())
    }
}

fn retrieve_semantic(
    conn: &Connection,
    query_vector: &[f32],
    filter: &RetrievalFilter,
    has_filter: bool,
    limit: usize,
) -> Result<Vec<RetrievedChunkRow>, CliError> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    let total_vectors = conn.query_row(
        "SELECT COUNT(*) FROM chunk_embeddings WHERE model_id = ?1",
        params![MODEL_ID],
        |row| row.get::<_, i64>(0),
    )? as usize;
    if total_vectors == 0 {
        return Ok(Vec::new());
    }

    let query_vec_json = vector_json(query_vector);
    let max_k = total_vectors.min(MAX_VEC0_K);
    let mut k = limit
        .saturating_mul(HYBRID_CANDIDATE_MULTIPLIER)
        .max(MIN_VEC0_K)
        .min(max_k);

    let sql = format!(
        "WITH knn AS (
           SELECT rowid, distance
           FROM chunk_vectors
           WHERE embedding MATCH ? AND k = ?
         )
         SELECT cc.id,
                cc.text,
                cc.content_hash,
                cc.record_type,
                cc.record_id,
                cc.chunk_index,
                {CHUNK_RECORD_TITLE} AS title,
                {CHUNK_RECORD_DATE} AS record_date,
                knn.distance
         FROM knn
         JOIN chunk_embeddings ce
           ON ce.id = knn.rowid AND ce.model_id = ?
         JOIN content_chunks cc
           ON cc.id = ce.chunk_id AND cc.content_hash = ce.content_hash
         {CHUNK_RECORD_JOINS}
         WHERE {CHUNK_VISIBILITY_FILTER}
           {}
         ORDER BY knn.distance ASC",
        filter.sql
    );

    loop {
        let mut stmt = conn.prepare(&sql)?;
        let mut query_params = vec![
            SqlValue::from(query_vec_json.clone()),
            SqlValue::from(k as i64),
            SqlValue::from(MODEL_ID.to_string()),
        ];
        query_params.extend(filter.params.iter().cloned());

        let rows = stmt.query_map(params_from_iter(query_params), |row| {
            let text: String = row.get(1)?;
            let distance: f64 = row.get(8)?;
            Ok((
                distance,
                RetrievedChunkRow {
                    chunk_id: row.get(0)?,
                    snippet: preview_of(&text, 240),
                    text,
                    content_hash: row.get(2)?,
                    record_type: row.get(3)?,
                    record_id: row.get(4)?,
                    chunk_index: row.get(5)?,
                    record_title: row.get(6)?,
                    record_date: row.get(7)?,
                    score: 1.0 - distance,
                    lexical_score: 0.0,
                },
            ))
        })?;

        let mut hits = Vec::new();
        for row in rows {
            let (distance, hit) = row?;
            if distance <= MAX_COSINE_DISTANCE {
                hits.push(hit);
            }
        }

        if !has_filter || hits.len() >= limit || k >= max_k {
            hits.truncate(limit);
            return Ok(hits);
        }
        k = (k.saturating_mul(2)).min(max_k);
    }
}

struct RawLexicalRow {
    row: RetrievedChunkRow,
    age_days: Option<f64>,
    participants: Option<String>,
}

struct LexicalFtsQuery<'a> {
    match_query: &'a str,
    filter: &'a RetrievalFilter,
    sort: &'a str,
    cte_limit: usize,
    query_limit: usize,
    desired_min: usize,
    highlight_terms: &'a [String],
}

fn query_lexical_fts_inner(
    conn: &Connection,
    spec: &LexicalFtsQuery<'_>,
    cte_limit: Option<usize>,
) -> Result<Vec<RawLexicalRow>, CliError> {
    let mut query_params: Vec<SqlValue> = Vec::new();
    let sql = if let Some(inner_limit) = cte_limit.filter(|_| spec.sort != "recency") {
        // Fast inner-CTE path: rank posting-list candidates by BM25 inside FTS5
        // first (with record_type pushed in when active), then join the 13
        // CHUNK_RECORD_JOINS tables only on those top candidates.
        let cte_sql = if spec.filter.record_types.is_empty() {
            query_params.push(SqlValue::from(spec.match_query.to_string()));
            query_params.push(SqlValue::from(inner_limit as i64));
            "WITH fts_hits AS (
               SELECT rowid, bm25(content_chunks_fts) AS bm25_score
               FROM content_chunks_fts
               WHERE content_chunks_fts MATCH ?
               ORDER BY bm25(content_chunks_fts)
               LIMIT ?
             )"
            .to_string()
        } else {
            let ph = std::iter::repeat_n("?", spec.filter.record_types.len())
                .collect::<Vec<_>>()
                .join(", ");
            query_params.push(SqlValue::from(spec.match_query.to_string()));
            for rt in &spec.filter.record_types {
                query_params.push(SqlValue::from(rt.clone()));
            }
            query_params.push(SqlValue::from(inner_limit as i64));
            format!(
                "WITH fts_hits AS (
                   SELECT content_chunks_fts.rowid AS rowid,
                          bm25(content_chunks_fts) AS bm25_score
                   FROM content_chunks_fts
                   JOIN content_chunks cc_f ON cc_f.rowid = content_chunks_fts.rowid
                   WHERE content_chunks_fts MATCH ?
                     AND cc_f.record_type IN ({ph})
                   ORDER BY bm25(content_chunks_fts)
                   LIMIT ?
                 )"
            )
        };
        query_params.extend(spec.filter.params.iter().cloned());
        query_params.push(SqlValue::from(spec.query_limit as i64));
        format!(
            "{cte_sql}
             SELECT cc.id,
                    cc.text,
                    cc.content_hash,
                    cc.record_type,
                    cc.record_id,
                    cc.chunk_index,
                    {CHUNK_RECORD_TITLE} AS title,
                    {CHUNK_RECORD_DATE} AS record_date,
                    fts_hits.bm25_score,
                    julianday('now') - julianday({CHUNK_RECORD_DATE}),
                    CASE
                      WHEN cc.record_type = 'interaction' THEN (
                        SELECT group_concat(COALESCE(pp.full_name, ip.display_name), ' ')
                        FROM interaction_participants ip
                        LEFT JOIN people pp ON pp.id = ip.person_id
                        WHERE ip.interaction_id = cc.record_id
                      )
                      WHEN cc.record_type = 'interaction_transcript' THEN (
                        SELECT group_concat(COALESCE(pp.full_name, ip.display_name), ' ')
                        FROM interaction_participants ip
                        LEFT JOIN people pp ON pp.id = ip.person_id
                        WHERE ip.interaction_id = tr.interaction_id
                      )
                      ELSE NULL
                    END AS participant_names
             FROM fts_hits
             JOIN content_chunks cc ON cc.rowid = fts_hits.rowid
             {CHUNK_RECORD_JOINS}
             WHERE {CHUNK_VISIBILITY_FILTER}
               {}
             ORDER BY fts_hits.bm25_score
             LIMIT ?",
            spec.filter.sql
        )
    } else {
        let order_by = if spec.sort == "recency" {
            format!("{CHUNK_RECORD_DATE} DESC")
        } else {
            "bm25(content_chunks_fts)".to_string()
        };
        query_params.push(SqlValue::from(spec.match_query.to_string()));
        query_params.extend(spec.filter.params.iter().cloned());
        query_params.push(SqlValue::from(spec.query_limit as i64));
        format!(
            "SELECT cc.id,
                    cc.text,
                    cc.content_hash,
                    cc.record_type,
                    cc.record_id,
                    cc.chunk_index,
                    {CHUNK_RECORD_TITLE} AS title,
                    {CHUNK_RECORD_DATE} AS record_date,
                    bm25(content_chunks_fts),
                    julianday('now') - julianday({CHUNK_RECORD_DATE}),
                    CASE
                      WHEN cc.record_type = 'interaction' THEN (
                        SELECT group_concat(COALESCE(pp.full_name, ip.display_name), ' ')
                        FROM interaction_participants ip
                        LEFT JOIN people pp ON pp.id = ip.person_id
                        WHERE ip.interaction_id = cc.record_id
                      )
                      WHEN cc.record_type = 'interaction_transcript' THEN (
                        SELECT group_concat(COALESCE(pp.full_name, ip.display_name), ' ')
                        FROM interaction_participants ip
                        LEFT JOIN people pp ON pp.id = ip.person_id
                        WHERE ip.interaction_id = tr.interaction_id
                      )
                      ELSE NULL
                    END AS participant_names
             FROM content_chunks_fts
             JOIN content_chunks cc ON cc.rowid = content_chunks_fts.rowid
             {CHUNK_RECORD_JOINS}
             WHERE content_chunks_fts MATCH ?
               AND {CHUNK_VISIBILITY_FILTER}
               {}
             ORDER BY {order_by}
             LIMIT ?",
            spec.filter.sql
        )
    };

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(query_params), |row| {
        let text: String = row.get(1)?;
        let bm25 = row.get::<_, f64>(8)?;
        let age_days = row.get::<_, Option<f64>>(9)?;
        let lex = lexical_score(bm25);
        let snippet = highlight_snippet(&text, spec.highlight_terms, 220);
        Ok(RawLexicalRow {
            row: RetrievedChunkRow {
                chunk_id: row.get(0)?,
                text,
                content_hash: row.get(2)?,
                snippet,
                record_type: row.get(3)?,
                record_id: row.get(4)?,
                chunk_index: row.get(5)?,
                record_title: row.get(6)?,
                record_date: row.get(7)?,
                score: combined_search_score(lex, age_days),
                lexical_score: lex,
            },
            age_days,
            participants: row.get(10)?,
        })
    })?;
    rows.collect::<Result<Vec<_>, _>>().map_err(CliError::from)
}

fn query_lexical_fts(
    conn: &Connection,
    spec: &LexicalFtsQuery<'_>,
) -> Result<Vec<RawLexicalRow>, CliError> {
    let rows = query_lexical_fts_inner(conn, spec, Some(spec.cte_limit))?;
    // If a selective non-record-type filter (e.g. --person, --project, --kind,
    // date window) discarded candidates inside the tight inner CTE cap, run a
    // direct filtered pass so valid matches ranked past `cte_limit` are never lost.
    if spec.sort != "recency"
        && spec.filter.has_non_record_type_filter
        && rows.len() < spec.desired_min
    {
        return query_lexical_fts_inner(conn, spec, None);
    }
    Ok(rows)
}

fn build_relaxed_or_query(content_terms: &[String]) -> String {
    content_terms
        .iter()
        .map(|term| fts_term_expr(term))
        .collect::<Vec<_>>()
        .join(" OR ")
}

fn raw_alnum_terms(query: &str) -> Vec<String> {
    let lower = query.to_lowercase();
    let mut terms = Vec::new();
    for raw in lower.split(|c: char| !c.is_alphanumeric()) {
        if raw.is_empty() {
            continue;
        }
        let term = raw.to_string();
        if !terms.contains(&term) {
            terms.push(term);
        }
    }
    terms
}

fn boilerplate_fact_multiplier(
    record_type: &str,
    title: Option<&str>,
    content_terms: &[String],
) -> f64 {
    if record_type == "extracted_fact"
        && title.is_some_and(|t| t.eq_ignore_ascii_case("friend_crm_membership"))
        && !content_terms
            .iter()
            .any(|term| term == "friend" || term == "crm")
    {
        0.75
    } else {
        1.0
    }
}

fn retrieve_lexical(
    conn: &Connection,
    query: &str,
    filter: &RetrievalFilter,
    sort: &str,
    limit: usize,
    max_per_record: usize,
) -> Result<Vec<RetrievedChunkRow>, CliError> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    let content_terms = extract_content_terms(query);
    let strict_mq = if !content_terms.is_empty() {
        to_match_query(&content_terms.join(" "), false)
    } else {
        to_match_query(query, false)
    };
    let Some(strict_mq) = strict_mq else {
        return Ok(Vec::new());
    };

    let has_any_filter = !filter.record_types.is_empty() || filter.has_non_record_type_filter;
    let strict_cte_limit = if has_any_filter {
        250
    } else {
        limit.saturating_mul(6).clamp(40, 200)
    };
    let strict_query_limit = strict_cte_limit;
    let highlight_fallback = if content_terms.is_empty() {
        raw_alnum_terms(query)
    } else {
        content_terms.clone()
    };

    // Compute per-term IDF weights when multi-term so both strict and relaxed
    // scoring (and title bonuses) prioritize rare distinguishing nouns over
    // ubiquitous words.
    let term_stats = if content_terms.len() >= 2 {
        compute_term_idf_weights(conn, &content_terms)?
    } else {
        content_terms
            .iter()
            .map(|t| (t.clone(), 1_i64, 1.0_f64))
            .collect()
    };
    let weighted_terms: Vec<(String, f64)> =
        term_stats.iter().map(|(t, _, w)| (t.clone(), *w)).collect();
    let total_idf_weight: f64 = weighted_terms.iter().map(|(_, w)| *w).sum();

    // Order snippet highlight terms rarest-first so snippets center on the most
    // informative matched token.
    let mut rarest_first_terms: Vec<String> = if content_terms.len() >= 2 {
        let mut sorted = term_stats.clone();
        sorted.sort_by(|a, b| {
            b.2.partial_cmp(&a.2)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.0.cmp(&b.0))
        });
        sorted.into_iter().map(|(t, _, _)| t).collect()
    } else {
        highlight_fallback
    };
    if rarest_first_terms.is_empty() {
        rarest_first_terms = raw_alnum_terms(query);
    }

    let strict_raw = query_lexical_fts(
        conn,
        &LexicalFtsQuery {
            match_query: &strict_mq,
            filter,
            sort,
            cte_limit: strict_cte_limit,
            query_limit: strict_query_limit,
            desired_min: limit,
            highlight_terms: &rarest_first_terms,
        },
    )?;

    let mut strict_hits: Vec<RetrievedChunkRow> = Vec::with_capacity(strict_raw.len());
    let mut seen_chunk_ids: HashSet<String> = HashSet::new();
    let mut strict_records: HashSet<(String, String)> = HashSet::new();

    for mut item in strict_raw {
        let title_bonus = title_and_participant_bonus_weighted(
            &weighted_terms,
            item.row.record_title.as_deref(),
            item.participants.as_deref(),
        );
        // On multi-term queries, put strict (all-terms-present, idf_coverage=1.0)
        // hits on the exact same scoring scale as IDF-weighted relaxed hits.
        let base_score = if content_terms.len() >= 2 {
            (0.65 + 0.35 * item.row.lexical_score) + recency_score(item.age_days) * 0.12
        } else {
            combined_search_score(item.row.lexical_score, item.age_days)
        };
        let mult = boilerplate_fact_multiplier(
            &item.row.record_type,
            item.row.record_title.as_deref(),
            &content_terms,
        );
        item.row.score = (base_score + title_bonus) * mult;
        seen_chunk_ids.insert(item.row.chunk_id.clone());
        strict_records.insert((item.row.record_type.clone(), item.row.record_id.clone()));
        strict_hits.push(item.row);
    }

    let mut combined_hits = strict_hits;

    // IDF-weighted stopword-aware relaxed OR fallback when strict AND returns
    // fewer than `limit` distinct records and there are >= 2 content terms.
    if strict_records.len() < limit && content_terms.len() >= 2 {
        let relaxed_mq = build_relaxed_or_query(&content_terms);
        let relaxed_cte_limit = if has_any_filter {
            250
        } else {
            limit.saturating_mul(6).clamp(60, 120)
        };
        let mut relaxed_raw = query_lexical_fts(
            conn,
            &LexicalFtsQuery {
                match_query: &relaxed_mq,
                filter,
                sort,
                cte_limit: relaxed_cte_limit,
                query_limit: relaxed_cte_limit,
                desired_min: limit,
                highlight_terms: &rarest_first_terms,
            },
        )?;

        // When one content term is very rare compared to another common term
        // (e.g. "Hurlingham" df=5 vs "membership" df=500, or "passport" vs "renewal"),
        // also pull top chunks for the rarest present term (<1ms) so a flood of
        // common-term hits can never crowd out the rare term past `relaxed_cte_limit`.
        let max_df = term_stats.iter().map(|(_, df, _)| *df).max().unwrap_or(0);
        if let Some((rare_term, rare_df, _)) = term_stats
            .iter()
            .filter(|(_, df, _)| *df > 0 && *df <= 100)
            .min_by_key(|(_, df, _)| *df)
        {
            if max_df >= (*rare_df).saturating_mul(3).max(5) {
                let rare_mq = fts_term_expr(rare_term);
                let rare_cap = if has_any_filter { 120 } else { 60 };
                let rare_rows = query_lexical_fts(
                    conn,
                    &LexicalFtsQuery {
                        match_query: &rare_mq,
                        filter,
                        sort,
                        cte_limit: rare_cap,
                        query_limit: rare_cap,
                        desired_min: limit,
                        highlight_terms: &rarest_first_terms,
                    },
                )?;
                relaxed_raw.extend(rare_rows);
            }
        }

        for mut item in relaxed_raw {
            if seen_chunk_ids.contains(&item.row.chunk_id) {
                continue;
            }
            let combined_text = format!(
                "{} {} {}",
                item.row.text,
                item.row.record_title.as_deref().unwrap_or(""),
                item.participants.as_deref().unwrap_or("")
            )
            .to_lowercase();
            let mut matched_weight = 0.0_f64;
            let mut matched_terms = 0usize;
            for (term, weight) in &weighted_terms {
                if term_present_in(&combined_text, term) {
                    matched_weight += weight;
                    matched_terms += 1;
                }
            }
            if matched_terms == 0 {
                continue;
            }
            let idf_coverage = if total_idf_weight > 0.0 {
                matched_weight / total_idf_weight
            } else {
                matched_terms as f64 / content_terms.len() as f64
            };
            let title_bonus = title_and_participant_bonus_weighted(
                &weighted_terms,
                item.row.record_title.as_deref(),
                item.participants.as_deref(),
            );
            let mult = boilerplate_fact_multiplier(
                &item.row.record_type,
                item.row.record_title.as_deref(),
                &content_terms,
            );
            item.row.score = (idf_coverage * (0.65 + 0.35 * item.row.lexical_score)
                + recency_score(item.age_days) * 0.12
                + title_bonus)
                * mult;
            seen_chunk_ids.insert(item.row.chunk_id.clone());
            combined_hits.push(item.row);
        }
    } else if combined_hits.is_empty() && content_terms.is_empty() {
        // Query contained only stopwords; fall back to OR over raw tokens so it
        // still returns something rather than empty.
        if let Some(fallback_mq) = to_match_query(query, true) {
            let fallback_raw = query_lexical_fts(
                conn,
                &LexicalFtsQuery {
                    match_query: &fallback_mq,
                    filter,
                    sort,
                    cte_limit: strict_cte_limit,
                    query_limit: strict_query_limit,
                    desired_min: limit,
                    highlight_terms: &rarest_first_terms,
                },
            )?;
            combined_hits.extend(fallback_raw.into_iter().map(|item| item.row));
        }
    }

    if sort == "relevance" {
        combined_hits.sort_by(|a, b| {
            b.score
                .partial_cmp(&a.score)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.chunk_id.cmp(&b.chunk_id))
        });
    } else {
        combined_hits.sort_by(|a, b| {
            b.record_date
                .as_deref()
                .unwrap_or("")
                .cmp(a.record_date.as_deref().unwrap_or(""))
                .then_with(|| {
                    b.score
                        .partial_cmp(&a.score)
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
        });
    }

    Ok(select_diverse_hits(combined_hits, limit, max_per_record))
}

fn retrieve_browse(
    conn: &Connection,
    _query: &str,
    filter: &RetrievalFilter,
    limit: usize,
) -> Result<Vec<RetrievedChunkRow>, CliError> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    let sql = format!(
        "WITH first_chunks AS (
           SELECT *,
                  ROW_NUMBER() OVER (
                    PARTITION BY record_type, record_id
                    ORDER BY chunk_index ASC
                  ) AS rn
           FROM content_chunks
         )
         SELECT cc.id,
                cc.text,
                cc.content_hash,
                cc.record_type,
                cc.record_id,
                cc.chunk_index,
                {CHUNK_RECORD_TITLE} AS title,
                {CHUNK_RECORD_DATE} AS record_date,
                julianday('now') - julianday({CHUNK_RECORD_DATE})
         FROM first_chunks cc
         {CHUNK_RECORD_JOINS}
         WHERE cc.rn = 1
           AND {CHUNK_VISIBILITY_FILTER}
           {}
         ORDER BY {CHUNK_RECORD_DATE} DESC
         LIMIT ?",
        filter.sql
    );
    let mut stmt = conn.prepare(&sql)?;
    let mut query_params = filter.params.clone();
    query_params.push(SqlValue::from(limit as i64));
    let rows = stmt.query_map(params_from_iter(query_params), |row| {
        let text = row.get::<_, String>(1)?;
        let age_days = row.get::<_, Option<f64>>(8)?;
        Ok(RetrievedChunkRow {
            chunk_id: row.get(0)?,
            snippet: preview_of(&text, 240),
            text,
            content_hash: row.get(2)?,
            record_type: row.get(3)?,
            record_id: row.get(4)?,
            chunk_index: row.get(5)?,
            record_title: row.get(6)?,
            record_date: row.get(7)?,
            score: recency_score(age_days),
            lexical_score: 0.0,
        })
    })?;
    rows.collect::<Result<Vec<_>, _>>().map_err(CliError::from)
}

/// `brain get-records` — bounded context for records found by `brain retrieve`.
pub fn get_records(
    conn: &Connection,
    json: bool,
    args: GetRecordsArgs<'_>,
) -> Result<(), CliError> {
    if args.records.is_empty() {
        return Err(CliError::Runtime("provide at least one record ref".into()));
    }
    let max_chars = args
        .max_chars_per_record
        .clamp(1, MAX_RECORD_DETAIL_CHARS)
        .max(DEFAULT_RECORD_DETAIL_CHARS.min(args.max_chars_per_record.max(1)));
    let mut records = Vec::new();
    for raw in args.records {
        let (record_type, record_id) = parse_record_ref(raw)?;
        records.push(record_context(
            conn,
            record_type,
            record_id,
            &args.chunk_ids,
            max_chars,
        )?);
    }

    if json {
        print_json(&json!({
            "records": records,
            "count": records.len(),
        }))
    } else {
        println!("{}", serde_json::to_string_pretty(&json!(records))?);
        Ok(())
    }
}

fn parse_record_ref(raw: &str) -> Result<(&str, &str), CliError> {
    let Some((record_type, record_id)) = raw.split_once(':') else {
        return Err(CliError::Runtime(format!(
            "record ref '{raw}' must use kind:id syntax"
        )));
    };
    if !is_retrievable_record_type(record_type) {
        return Err(CliError::Runtime(format!(
            "unsupported record type '{record_type}'"
        )));
    }
    if record_id.trim().is_empty() {
        return Err(CliError::Runtime(format!(
            "record ref '{raw}' is missing an id"
        )));
    }
    Ok((record_type, record_id))
}

fn record_context(
    conn: &Connection,
    record_type: &str,
    record_id: &str,
    chunk_ids: &[&str],
    max_chars: usize,
) -> Result<Value, CliError> {
    let Some((title, date)) = record_header(conn, record_type, record_id)? else {
        return Ok(json!({
            "recordType": record_type,
            "recordId": record_id,
            "recordRef": record_ref(record_type, record_id),
            "found": false,
            "title": Value::Null,
            "date": Value::Null,
            "metadata": {},
            "chunks": [],
            "truncated": false,
        }));
    };
    let (chunks, truncated) = record_chunks(conn, record_type, record_id, chunk_ids, max_chars)?;
    Ok(json!({
        "recordType": record_type,
        "recordId": record_id,
        "recordRef": record_ref(record_type, record_id),
        "found": true,
        "title": title,
        "date": date,
        "metadata": {},
        "chunks": chunks,
        "truncated": truncated,
    }))
}

fn record_header(
    conn: &Connection,
    record_type: &str,
    record_id: &str,
) -> Result<Option<(Value, Value)>, CliError> {
    let sql = format!(
        "WITH selected_chunk AS (
           SELECT *
           FROM content_chunks
           WHERE record_type = ?1 AND record_id = ?2
           ORDER BY chunk_index ASC
           LIMIT 1
         )
         SELECT {CHUNK_RECORD_TITLE} AS title,
                {CHUNK_RECORD_DATE} AS record_date
         FROM selected_chunk cc
         {CHUNK_RECORD_JOINS}
         WHERE {CHUNK_VISIBILITY_FILTER}
         LIMIT 1"
    );
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query(params![record_type, record_id])?;
    let Some(row) = rows.next()? else {
        return Ok(None);
    };
    Ok(Some((value_at(row, 0)?, value_at(row, 1)?)))
}

fn record_chunks(
    conn: &Connection,
    record_type: &str,
    record_id: &str,
    chunk_ids: &[&str],
    max_chars: usize,
) -> Result<(Vec<Value>, bool), CliError> {
    let total: usize = conn.query_row(
        "SELECT COUNT(*) FROM content_chunks WHERE record_type = ?1 AND record_id = ?2",
        params![record_type, record_id],
        |row| row.get::<_, i64>(0),
    )? as usize;
    let rows = if chunk_ids.is_empty() {
        chunks_by_record(conn, record_type, record_id)?
    } else {
        chunks_around_ids(conn, record_type, record_id, chunk_ids)?
    };
    let (chunks, truncated_by_budget) = fit_chunks(rows, max_chars);
    let returned = chunks.len();
    Ok((chunks, truncated_by_budget || total > returned))
}

fn chunks_by_record(
    conn: &Connection,
    record_type: &str,
    record_id: &str,
) -> Result<Vec<(String, i64, String)>, CliError> {
    let mut stmt = conn.prepare(
        "SELECT id, chunk_index, text
         FROM content_chunks
         WHERE record_type = ?1 AND record_id = ?2
         ORDER BY chunk_index ASC",
    )?;
    let rows = stmt.query_map(params![record_type, record_id], |row| {
        Ok((row.get(0)?, row.get(1)?, row.get(2)?))
    })?;
    rows.collect::<Result<Vec<_>, _>>().map_err(CliError::from)
}

fn chunks_around_ids(
    conn: &Connection,
    record_type: &str,
    record_id: &str,
    chunk_ids: &[&str],
) -> Result<Vec<(String, i64, String)>, CliError> {
    let placeholders = std::iter::repeat_n("?", chunk_ids.len())
        .collect::<Vec<_>>()
        .join(", ");
    let index_sql = format!(
        "SELECT chunk_index
         FROM content_chunks
         WHERE record_type = ?
           AND record_id = ?
           AND id IN ({placeholders})"
    );
    let mut params = vec![
        SqlValue::from(record_type.to_string()),
        SqlValue::from(record_id.to_string()),
    ];
    params.extend(chunk_ids.iter().map(|id| SqlValue::from((*id).to_string())));
    let mut stmt = conn.prepare(&index_sql)?;
    let rows = stmt.query_map(params_from_iter(params), |row| row.get::<_, i64>(0))?;
    let mut indexes = Vec::new();
    for row in rows {
        let index = row?;
        if index > 0 {
            indexes.push(index - 1);
        }
        indexes.push(index);
        indexes.push(index + 1);
    }
    indexes.sort_unstable();
    indexes.dedup();
    if indexes.is_empty() {
        return Ok(Vec::new());
    }

    let index_placeholders = std::iter::repeat_n("?", indexes.len())
        .collect::<Vec<_>>()
        .join(", ");
    let chunk_sql = format!(
        "SELECT id, chunk_index, text
         FROM content_chunks
         WHERE record_type = ?
           AND record_id = ?
           AND chunk_index IN ({index_placeholders})
         ORDER BY chunk_index ASC"
    );
    let mut chunk_params = vec![
        SqlValue::from(record_type.to_string()),
        SqlValue::from(record_id.to_string()),
    ];
    chunk_params.extend(indexes.into_iter().map(SqlValue::from));
    let mut chunk_stmt = conn.prepare(&chunk_sql)?;
    let chunks = chunk_stmt.query_map(params_from_iter(chunk_params), |row| {
        Ok((row.get(0)?, row.get(1)?, row.get(2)?))
    })?;
    chunks
        .collect::<Result<Vec<_>, _>>()
        .map_err(CliError::from)
}

fn fit_chunks(rows: Vec<(String, i64, String)>, max_chars: usize) -> (Vec<Value>, bool) {
    let mut remaining = max_chars;
    let mut chunks = Vec::new();
    for (chunk_id, chunk_index, text) in rows {
        if remaining == 0 {
            return (chunks, true);
        }
        let text_chars = text.chars().count();
        let truncated = text_chars > remaining;
        let fitted = if truncated {
            truncate_to_boundary(&text, remaining).to_string()
        } else {
            text
        };
        let used = fitted.chars().count();
        chunks.push(json!({
            "chunkId": chunk_id,
            "chunkIndex": chunk_index,
            "text": fitted,
        }));
        if truncated {
            return (chunks, true);
        }
        remaining = remaining.saturating_sub(used);
    }
    (chunks, false)
}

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

/// `brain show <kind> <id-or-name>` — a record's core fields plus its linked neighborhood.
pub fn show(conn: &Connection, json: bool, kind: &str, id: &str) -> Result<(), CliError> {
    let record = match kind {
        "person" => match resolve_person_id_for_show(conn, id)? {
            Some(resolved_id) => fetch_one(
                conn,
                "SELECT people.id,
                        people.full_name AS title,
                        people.preferred_name,
                        people.headline AS subtitle,
                        people.primary_email,
                        people.primary_phone,
                        people.location,
                        people.summary,
                        people.notes,
                        relationship_strengths.relationship_strength,
                        relationship_strengths.last_interaction_at
                 FROM people
                 LEFT JOIN relationship_strengths ON relationship_strengths.person_id = people.id
                 WHERE people.id = ?1",
                &resolved_id,
            )?,
            None => None,
        },
        "organization" => match resolve_organization_id_for_show(conn, id)? {
            Some(resolved_id) => fetch_one(
                conn,
                "SELECT id, name AS title, kind AS subtitle, domain, location, summary, notes FROM organizations WHERE id = ?1",
                &resolved_id,
            )?,
            None => None,
        },
        "project" => match resolve_project_id_for_show(conn, id)? {
            Some(resolved_id) => fetch_one(
                conn,
                "SELECT id, name AS title, status AS subtitle, kind, summary, target_date FROM projects WHERE id = ?1",
                &resolved_id,
            )?,
            None => None,
        },
        "task" => fetch_one(
            conn,
            "SELECT id, title, status AS subtitle, description, due_at, scheduled_for, priority, project_id FROM tasks WHERE id = ?1",
            id,
        )?,
        "asset" => fetch_asset(conn, id)?,
        other => return Err(CliError::Runtime(format!("unknown record kind '{other}'"))),
    };
    let Some(record) = record else {
        return Err(CliError::NotFound(format!("{kind} {id} not found")));
    };

    if json {
        print_json(&record)
    } else {
        println!("{}", serde_json::to_string_pretty(&record)?);
        Ok(())
    }
}

fn fetch_asset(conn: &Connection, id: &str) -> Result<Option<Value>, CliError> {
    let Some(mut record) = fetch_one(
        conn,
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
        id,
    )?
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

/// Fetch one row as a JSON object keyed by column/alias name (camelCase-ish).
fn fetch_one(conn: &Connection, sql: &str, id: &str) -> Result<Option<Value>, CliError> {
    let mut stmt = conn.prepare(sql)?;
    let names: Vec<String> = stmt
        .column_names()
        .iter()
        .map(|c| snake_to_camel(c))
        .collect();
    let mut rows = stmt.query(params![id])?;
    if let Some(row) = rows.next()? {
        let mut obj = serde_json::Map::new();
        for (i, name) in names.iter().enumerate() {
            obj.insert(name.clone(), value_at(row, i)?);
        }
        Ok(Some(Value::Object(obj)))
    } else {
        Ok(None)
    }
}

fn value_at(row: &rusqlite::Row, i: usize) -> Result<Value, CliError> {
    use rusqlite::types::ValueRef;
    Ok(match row.get_ref(i)? {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(n) => Value::from(n),
        ValueRef::Real(f) => Value::from(f),
        ValueRef::Text(t) => Value::from(String::from_utf8_lossy(t).to_string()),
        ValueRef::Blob(_) => Value::Null,
    })
}

fn snake_to_camel(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut upper = false;
    for ch in name.chars() {
        if ch == '_' {
            upper = true;
        } else if upper {
            out.extend(ch.to_uppercase());
            upper = false;
        } else {
            out.push(ch);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::{
        combined_search_score, entity_search_score, fuse_rrf, normalized_evidence_text,
        parse_search_query, retrieve_outcome, RetrieveArgs, RetrievedChunkRow,
    };
    use brain_embed::{
        apply_chunks, EmbedError, EmbeddedChunk, TextEmbedder, MODEL_ID, VECTOR_DIM,
    };
    use rusqlite::{params, Connection};

    struct FixedQueryEmbedder {
        vector: Result<Vec<f32>, String>,
    }

    impl TextEmbedder for FixedQueryEmbedder {
        fn embed_batch(&mut self, texts: &[String]) -> Result<Vec<Vec<f32>>, EmbedError> {
            match &self.vector {
                Ok(vec) => Ok(texts.iter().map(|_| vec.clone()).collect()),
                Err(msg) => Err(EmbedError::Model(msg.clone())),
            }
        }
    }

    fn basis(axis: usize) -> Vec<f32> {
        let mut v = vec![0.0f32; VECTOR_DIM];
        v[axis] = 1.0;
        v
    }

    struct SeedInteraction<'a> {
        interaction_id: &'a str,
        kind: &'a str,
        title: &'a str,
        occurred_at: &'a str,
        chunk_id: &'a str,
        text: &'a str,
        vector: Vec<f32>,
    }

    fn seed_interaction_chunk(conn: &Connection, seed: SeedInteraction<'_>) {
        let hash = crate::text::content_hash(seed.text);
        conn.execute(
            "INSERT INTO interactions (id, kind, title, occurred_at, body_text)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                seed.interaction_id,
                seed.kind,
                seed.title,
                seed.occurred_at,
                seed.text
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO content_chunks
             (id, record_type, record_id, chunk_index, text, content_hash)
             VALUES (?1, 'interaction', ?2, 0, ?3, ?4)",
            params![seed.chunk_id, seed.interaction_id, seed.text, hash],
        )
        .unwrap();
        apply_chunks(
            conn,
            &[EmbeddedChunk {
                chunk_id: seed.chunk_id.into(),
                content_hash: hash,
                model_id: MODEL_ID.into(),
                vector: seed.vector,
            }],
        )
        .unwrap();
    }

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
    fn hybrid_retrieve_fuses_fts_and_vec0_with_filters_and_dedupe() {
        let conn = brain_schema::open_in_memory().unwrap();
        // Matches both lexically ("revenue") and semantically (axis 0).
        seed_interaction_chunk(
            &conn,
            SeedInteraction {
                interaction_id: "i-both",
                kind: "meeting",
                title: "Board sync",
                occurred_at: "2026-06-15T10:00:00Z",
                chunk_id: "c-both",
                text: "Quarterly revenue accelerated across enterprise accounts.",
                vector: basis(0),
            },
        );
        // Semantic-only match (no "revenue" keyword, but identical vector axis 0).
        seed_interaction_chunk(
            &conn,
            SeedInteraction {
                interaction_id: "i-sem",
                kind: "email",
                title: "Finance digest",
                occurred_at: "2026-06-18T10:00:00Z",
                chunk_id: "c-sem",
                text: "Annual recurring bookings and top-line sales beat forecast.",
                vector: basis(0),
            },
        );
        // Near-duplicate normalized text of `c-sem` under a different chunk id.
        seed_interaction_chunk(
            &conn,
            SeedInteraction {
                interaction_id: "i-dup",
                kind: "email",
                title: "Finance digest fwd",
                occurred_at: "2026-06-19T10:00:00Z",
                chunk_id: "c-dup",
                text: "  ANNUAL   recurring bookings and top-line sales beat forecast. ",
                vector: basis(0),
            },
        );
        // Lexical-only match (orthogonal vector axis 1 -> excluded by cosine cutoff).
        seed_interaction_chunk(
            &conn,
            SeedInteraction {
                interaction_id: "i-lex",
                kind: "meeting",
                title: "Old revenue note",
                occurred_at: "2025-01-01T10:00:00Z",
                chunk_id: "c-lex",
                text: "Legacy revenue recognition worksheet.",
                vector: basis(1),
            },
        );

        let mut embedder = FixedQueryEmbedder {
            vector: Ok(basis(0)),
        };

        let outcome = retrieve_outcome(
            &conn,
            RetrieveArgs {
                query: Some("revenue"),
                sort: "relevance",
                limit: 10,
                ..Default::default()
            },
            Some(&mut embedder),
            false,
        )
        .unwrap();
        assert_eq!(outcome.mode, "hybrid");
        assert!(outcome.semantic_available);
        let ids: Vec<&str> = outcome.hits.iter().map(|h| h.chunk_id.as_str()).collect();
        // `c-both` gets RRF contributions from BOTH lists so it ranks #1.
        assert_eq!(ids[0], "c-both");
        // Semantic-only `c-sem` (or `c-dup`) is included, and the normalized-text duplicate is dropped.
        assert_eq!(
            ids.iter()
                .filter(|id| **id == "c-sem" || **id == "c-dup")
                .count(),
            1,
            "normalized duplicate text must be deduplicated"
        );
        assert!(ids.contains(&"c-lex"));
        // Preserves FTS5 highlighted snippet for dual-matched chunk.
        assert!(outcome.hits[0].snippet.contains('['));

        // Respects `--kind email` and `--after 2026-06-01` across both legs.
        let filtered = retrieve_outcome(
            &conn,
            RetrieveArgs {
                query: Some("revenue"),
                kinds: vec!["email"],
                after: Some("2026-06-01"),
                sort: "relevance",
                limit: 10,
                ..Default::default()
            },
            Some(&mut embedder),
            false,
        )
        .unwrap();
        assert_eq!(filtered.mode, "hybrid");
        assert!(filtered.semantic_available);
        assert_eq!(filtered.hits.len(), 1);
        assert!(filtered.hits[0].chunk_id == "c-sem" || filtered.hits[0].chunk_id == "c-dup");

        // `--lexical-only` skips semantic even when embeddings are present.
        let lex_only = retrieve_outcome(
            &conn,
            RetrieveArgs {
                query: Some("revenue"),
                sort: "relevance",
                limit: 10,
                lexical_only: true,
                ..Default::default()
            },
            Some(&mut embedder),
            false,
        )
        .unwrap();
        assert_eq!(lex_only.mode, "lexical");
        assert!(!lex_only.semantic_available);
        assert!(!lex_only.hits.iter().any(|h| h.chunk_id == "c-sem"));

        // `--sort recency` stays lexical so chronological ordering is preserved.
        let recency = retrieve_outcome(
            &conn,
            RetrieveArgs {
                query: Some("revenue"),
                sort: "recency",
                limit: 10,
                ..Default::default()
            },
            Some(&mut embedder),
            false,
        )
        .unwrap();
        assert_eq!(recency.mode, "lexical");
        assert!(!recency.semantic_available);
    }

    #[test]
    fn hybrid_retrieve_falls_back_gracefully_when_embedder_fails() {
        let conn = brain_schema::open_in_memory().unwrap();
        seed_interaction_chunk(
            &conn,
            SeedInteraction {
                interaction_id: "i-1",
                kind: "note",
                title: "Launch plan",
                occurred_at: "2026-06-15T10:00:00Z",
                chunk_id: "c-1",
                text: "Northwind launch checklist and owners.",
                vector: basis(0),
            },
        );

        let mut broken = FixedQueryEmbedder {
            vector: Err("simulated model load failure".into()),
        };
        let outcome = retrieve_outcome(
            &conn,
            RetrieveArgs {
                query: Some("Northwind"),
                sort: "relevance",
                limit: 10,
                ..Default::default()
            },
            Some(&mut broken),
            false,
        )
        .unwrap();
        assert_eq!(outcome.mode, "lexical");
        assert!(!outcome.semantic_available);
        assert_eq!(outcome.hits.len(), 1);
        assert_eq!(outcome.hits[0].chunk_id, "c-1");
    }

    #[test]
    fn normalized_evidence_text_and_rrf_dedupe_collapse_equivalent_passages() {
        assert_eq!(
            normalized_evidence_text("  Hello\t\nWORLD  "),
            "hello world"
        );
        let mk = |id: &str, text: &str, lex: f64| RetrievedChunkRow {
            chunk_id: id.into(),
            text: text.into(),
            content_hash: None,
            snippet: text.into(),
            record_type: "document".into(),
            record_id: id.into(),
            record_title: Some(id.into()),
            record_date: None,
            chunk_index: 0,
            score: lex,
            lexical_score: lex,
        };
        let fused = fuse_rrf(
            vec![mk("c1", "Quoted Block", 0.9)],
            vec![
                mk("c2", "  quoted   block ", 0.0),
                mk("c3", "Distinct", 0.0),
            ],
            5,
            1,
        );
        let ids: Vec<&str> = fused.iter().map(|h| h.chunk_id.as_str()).collect();
        assert_eq!(ids, vec!["c1", "c3"]);
    }

    #[test]
    fn quote_normalized_dedupe_and_per_record_diversity_cap() {
        assert_eq!(
            normalized_evidence_text(">>>> *dimensions* of the _kitchen_"),
            normalized_evidence_text(">>>>>>>>>> dimensions of the kitchen")
        );

        let conn = brain_schema::open_in_memory().unwrap();
        // One email with 4 distinct chunks mentioning "dimensions", plus 2 other records.
        conn.execute(
            "INSERT INTO interactions (id, kind, title, occurred_at, body_text)
             VALUES ('i-multi', 'email', 'Floor plan', '2026-06-15T10:00:00Z', 'multi')",
            [],
        )
        .unwrap();
        for (idx, text) in [
            "Kitchen dimensions are 12x18 feet.",
            "Living room dimensions are 20x22 feet.",
            ">>>> Kitchen dimensions are 12x18 feet.",
            ">>>>>>>>>> *Kitchen* _dimensions_ are 12x18 feet.",
        ]
        .iter()
        .enumerate()
        {
            conn.execute(
                "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash)
                 VALUES (?1, 'interaction', 'i-multi', ?2, ?3, ?4)",
                params![
                    format!("cm-{idx}"),
                    idx as i64,
                    text,
                    crate::text::content_hash(text)
                ],
            )
            .unwrap();
        }
        for (id, title, text) in [
            ("i-other-1", "ADU spec", "ADU patio dimensions approved."),
            (
                "i-other-2",
                "Garage spec",
                "Garage ceiling dimensions confirmed.",
            ),
        ] {
            conn.execute(
                "INSERT INTO interactions (id, kind, title, occurred_at, body_text)
                 VALUES (?1, 'email', ?2, '2026-06-14T10:00:00Z', ?3)",
                params![id, title, text],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash)
                 VALUES (?1, 'interaction', ?2, 0, ?3, ?4)",
                params![
                    format!("c-{id}"),
                    id,
                    text,
                    crate::text::content_hash(text)
                ],
            )
            .unwrap();
        }

        // Default for limit <= 10 is max_per_record = 1 -> 3 distinct records, never multiple copies of i-multi.
        let top5 = retrieve_outcome(
            &conn,
            RetrieveArgs {
                query: Some("dimensions"),
                sort: "relevance",
                limit: 5,
                lexical_only: true,
                ..Default::default()
            },
            None::<&mut FixedQueryEmbedder>,
            false,
        )
        .unwrap();
        assert_eq!(top5.hits.len(), 3);
        let multi_count = top5
            .hits
            .iter()
            .filter(|h| h.record_id == "i-multi")
            .count();
        assert_eq!(multi_count, 1, "limit<=10 must cap at 1 chunk per record");

        // Explicit max_per_record = 2 allows 2 distinct non-quote-duplicate chunks from i-multi
        // while still collapsing the >>>> / >>>>>>>>>> quote duplicates.
        let capped2 = retrieve_outcome(
            &conn,
            RetrieveArgs {
                query: Some("dimensions"),
                sort: "relevance",
                limit: 5,
                max_per_record: Some(2),
                lexical_only: true,
                ..Default::default()
            },
            None::<&mut FixedQueryEmbedder>,
            false,
        )
        .unwrap();
        assert_eq!(capped2.hits.len(), 4);
        assert_eq!(
            capped2
                .hits
                .iter()
                .filter(|h| h.record_id == "i-multi")
                .count(),
            2
        );
    }

    #[test]
    fn relaxed_or_fallback_and_title_boost_handle_multiword_personal_queries() {
        let conn = brain_schema::open_in_memory().unwrap();
        conn.execute(
            "INSERT INTO interactions (id, kind, title, occurred_at, body_text)
             VALUES ('i-alice', 'message', 'WhatsApp: Alice Wyatt', '2026-06-19T10:00:00Z', 'Hurlingham membership form is ready.'),
                    ('i-noise', 'email', 'London club newsletter', '2026-06-20T10:00:00Z', 'General Hurlingham summer schedule updates.')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash)
             VALUES ('c-alice', 'interaction', 'i-alice', 0, 'Hurlingham membership form is ready.', 'ha'),
                    ('c-noise', 'interaction', 'i-noise', 0, 'General Hurlingham summer schedule updates.', 'hn')",
            [],
        )
        .unwrap();

        let outcome = retrieve_outcome(
            &conn,
            RetrieveArgs {
                query: Some("what did Alice text me about Hurlingham"),
                sort: "relevance",
                limit: 5,
                lexical_only: true,
                ..Default::default()
            },
            None::<&mut FixedQueryEmbedder>,
            false,
        )
        .unwrap();
        assert!(!outcome.hits.is_empty());
        assert_eq!(
            outcome.hits[0].record_id, "i-alice",
            "title match on Alice + body match on Hurlingham must rank #1"
        );

        // 3 content terms ("alice", "hurlingham", "membership") with limit = 1:
        // single-term noise ("i-noise" only matches "hurlingham") is filtered out
        // because multi-term candidates already satisfy `limit`.
        let three_term = retrieve_outcome(
            &conn,
            RetrieveArgs {
                query: Some("find email about Alice Hurlingham membership"),
                sort: "relevance",
                limit: 1,
                lexical_only: true,
                ..Default::default()
            },
            None::<&mut FixedQueryEmbedder>,
            false,
        )
        .unwrap();
        assert_eq!(three_term.hits.len(), 1);
        assert_eq!(three_term.hits[0].record_id, "i-alice");
    }

    #[test]
    fn person_and_project_filters_apply_across_lexical_semantic_and_browse_paths() {
        let conn = brain_schema::open_in_memory().unwrap();
        conn.execute(
            "INSERT INTO people (id, full_name, preferred_name, primary_email)
             VALUES ('p-alice', 'Alice Wyatt', 'Ali', 'alice@example.com'),
                    ('p-bob', 'Bob Stone', NULL, 'bob@example.com')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO projects (id, name, status)
             VALUES ('pr-house', 'House Renovation', 'active'),
                    ('pr-work', 'Picardo Launch', 'active')",
            [],
        )
        .unwrap();

        seed_interaction_chunk(
            &conn,
            SeedInteraction {
                interaction_id: "i-alice-house",
                kind: "email",
                title: "Tile quotes",
                occurred_at: "2026-06-18T10:00:00Z",
                chunk_id: "c-ah",
                text: "Bathroom tile quote arrived from the contractor.",
                vector: basis(0),
            },
        );
        seed_interaction_chunk(
            &conn,
            SeedInteraction {
                interaction_id: "i-bob-work",
                kind: "email",
                title: "Lab quotes",
                occurred_at: "2026-06-19T10:00:00Z",
                chunk_id: "c-bw",
                text: "Laboratory equipment quote arrived from vendor.",
                vector: basis(0),
            },
        );
        conn.execute(
            "INSERT INTO interaction_participants (id, interaction_id, person_id, role)
             VALUES ('ip1', 'i-alice-house', 'p-alice', 'from'),
                    ('ip2', 'i-bob-work', 'p-bob', 'from')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO project_interactions (id, project_id, interaction_id)
             VALUES ('pi1', 'pr-house', 'i-alice-house'),
                    ('pi2', 'pr-work', 'i-bob-work')",
            [],
        )
        .unwrap();

        let mut embedder = FixedQueryEmbedder {
            vector: Ok(basis(0)),
        };

        // Hybrid (lexical + semantic vec0) filtered by --person "Alice Wyatt"
        let by_person_hybrid = retrieve_outcome(
            &conn,
            RetrieveArgs {
                query: Some("quote"),
                person: Some("alice wyatt"),
                sort: "relevance",
                limit: 5,
                ..Default::default()
            },
            Some(&mut embedder),
            false,
        )
        .unwrap();
        assert_eq!(by_person_hybrid.mode, "hybrid");
        assert_eq!(by_person_hybrid.hits.len(), 1);
        assert_eq!(by_person_hybrid.hits[0].record_id, "i-alice-house");

        // Lexical filtered by --project "House Renovation"
        let by_project_lex = retrieve_outcome(
            &conn,
            RetrieveArgs {
                query: Some("quote"),
                project: Some("House Renovation"),
                sort: "relevance",
                limit: 5,
                lexical_only: true,
                ..Default::default()
            },
            None::<&mut FixedQueryEmbedder>,
            false,
        )
        .unwrap();
        assert_eq!(by_project_lex.hits.len(), 1);
        assert_eq!(by_project_lex.hits[0].record_id, "i-alice-house");

        // Browse mode (no query) filtered by --person "alice@example.com"
        let by_person_browse = retrieve_outcome(
            &conn,
            RetrieveArgs {
                query: None,
                person: Some("alice@example.com"),
                sort: "recency",
                limit: 5,
                ..Default::default()
            },
            None::<&mut FixedQueryEmbedder>,
            false,
        )
        .unwrap();
        assert_eq!(by_person_browse.mode, "browse");
        assert_eq!(by_person_browse.hits.len(), 1);
        assert_eq!(by_person_browse.hits[0].record_id, "i-alice-house");
    }

    #[test]
    fn idf_weighted_relaxed_or_ranks_rare_terms_above_frequent_terms() {
        let conn = brain_schema::open_in_memory().unwrap();

        // Seed 12 recent `friend_crm_membership` facts with ZERO "Hurlingham".
        conn.execute(
            "INSERT INTO people (id, full_name) VALUES ('p-member', 'Member Contact')",
            [],
        )
        .unwrap();
        for idx in 0..12 {
            let fid = format!("f-crm-{idx}");
            let text = format!("Contact {idx} has active membership in Friend CRM.");
            conn.execute(
                "INSERT INTO extracted_facts (id, subject_type, subject_id, key, value_text, observed_at, updated_at)
                 VALUES (?1, 'person', 'p-member', 'friend_crm_membership', ?2, '2026-11-29T10:00:00Z', '2026-11-29T10:00:00Z')",
                params![fid, text],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash)
                 VALUES (?1, 'extracted_fact', ?2, 0, ?3, ?4)",
                params![
                    format!("cf-{idx}"),
                    fid,
                    text,
                    crate::text::content_hash(&text)
                ],
            )
            .unwrap();
        }
        // Seed 1 older interaction mentioning rare "Hurlingham" (without the word "membership").
        conn.execute(
            "INSERT INTO interactions (id, kind, title, occurred_at, body_text)
             VALUES ('i-hurlingham', 'email', 'Club application', '2026-04-01T10:00:00Z', 'Hurlingham Club reference 88421 confirmed by committee.')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash)
             VALUES ('c-hurlingham', 'interaction', 'i-hurlingham', 0, 'Hurlingham Club reference 88421 confirmed by committee.', 'hh')",
            [],
        )
        .unwrap();

        let hurlingham = retrieve_outcome(
            &conn,
            RetrieveArgs {
                query: Some("Hurlingham membership number"),
                sort: "relevance",
                limit: 5,
                lexical_only: true,
                ..Default::default()
            },
            None::<&mut FixedQueryEmbedder>,
            false,
        )
        .unwrap();
        assert!(!hurlingham.hits.is_empty());
        assert_eq!(
            hurlingham.hits[0].record_id, "i-hurlingham",
            "rare 'Hurlingham' must rank #1 over frequent friend_crm_membership facts"
        );

        // Seed 12 recent `excess-renewal` documents matching BOTH "renewal" and "document",
        // plus 1 older document matching rare "passport".
        for idx in 0..12 {
            let did = format!("d-renewal-{idx}");
            let title = format!("excess-renewal-{idx}.pdf");
            let text = format!("Insurance excess renewal policy document number {idx}.");
            conn.execute(
                "INSERT INTO documents (id, title, body_text, updated_at)
                 VALUES (?1, ?2, ?3, '2026-11-29T10:00:00Z')",
                params![did, title, text],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash)
                 VALUES (?1, 'document', ?2, 0, ?3, ?4)",
                params![
                    format!("cd-ren-{idx}"),
                    did,
                    text,
                    crate::text::content_hash(&text)
                ],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO documents (id, title, body_text, updated_at)
             VALUES ('d-passport', 'UK ID scan', 'British passport expires May 2031.', '2025-12-01T10:00:00Z')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash)
             VALUES ('c-passport', 'document', 'd-passport', 0, 'British passport expires May 2031.', 'hp')",
            [],
        )
        .unwrap();

        let passport = retrieve_outcome(
            &conn,
            RetrieveArgs {
                query: Some("passport renewal or travel document"),
                sort: "relevance",
                limit: 5,
                lexical_only: true,
                ..Default::default()
            },
            None::<&mut FixedQueryEmbedder>,
            false,
        )
        .unwrap();
        assert!(!passport.hits.is_empty());
        assert_eq!(
            passport.hits[0].record_id, "d-passport",
            "rare 'passport' must rank #1 over frequent excess-renewal PDFs"
        );
    }

    #[test]
    fn person_filter_falls_back_to_unpromoted_interaction_participants() {
        let conn = brain_schema::open_in_memory().unwrap();

        // "Robyn" is NOT in `people` — only in `interaction_participants`.
        conn.execute(
            "INSERT INTO interactions (id, kind, title, occurred_at, body_text)
             VALUES ('i-robyn', 'email', 'Shared doc', '2026-11-10T10:00:00Z', 'Here is the Google Docs link for Q4.'),
                    ('i-other', 'email', 'Other doc', '2026-11-11T10:00:00Z', 'Another Google Docs link for Q4.')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash)
             VALUES ('c-robyn', 'interaction', 'i-robyn', 0, 'Here is the Google Docs link for Q4.', 'hr'),
                    ('c-other', 'interaction', 'i-other', 0, 'Another Google Docs link for Q4.', 'ho')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO interaction_participants (id, interaction_id, person_id, display_name, handle, role)
             VALUES ('ip-robyn', 'i-robyn', NULL, 'Robyn', 'robyn@studio.test', 'from'),
                    ('ip-other', 'i-other', NULL, 'Jordan', 'jordan@other.test', 'from')",
            [],
        )
        .unwrap();

        // Query by display_name when no `people` row exists.
        let by_name = retrieve_outcome(
            &conn,
            RetrieveArgs {
                query: Some("Google Docs"),
                person: Some("Robyn"),
                sort: "relevance",
                limit: 5,
                lexical_only: true,
                ..Default::default()
            },
            None::<&mut FixedQueryEmbedder>,
            false,
        )
        .unwrap();
        assert_eq!(by_name.hits.len(), 1);
        assert_eq!(by_name.hits[0].record_id, "i-robyn");

        // Query by handle when no `people` row exists.
        let by_handle = retrieve_outcome(
            &conn,
            RetrieveArgs {
                query: Some("Google Docs"),
                person: Some("robyn@studio.test"),
                sort: "relevance",
                limit: 5,
                lexical_only: true,
                ..Default::default()
            },
            None::<&mut FixedQueryEmbedder>,
            false,
        )
        .unwrap();
        assert_eq!(by_handle.hits.len(), 1);
        assert_eq!(by_handle.hits[0].record_id, "i-robyn");

        // Also when a `people` row DOES exist, match BOTH linked rows and
        // unresolved participant rows sharing the same display_name/handle.
        conn.execute(
            "INSERT INTO people (id, full_name) VALUES ('p-sam', 'Sam Park')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO interactions (id, kind, title, occurred_at, body_text)
             VALUES ('i-sam-linked', 'email', 'Linked', '2026-11-12T10:00:00Z', 'Budget sheet attached.'),
                    ('i-sam-unlinked', 'message', 'Unlinked', '2026-11-13T10:00:00Z', 'Budget sheet updated.')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash)
             VALUES ('c-sl', 'interaction', 'i-sam-linked', 0, 'Budget sheet attached.', 'hsl'),
                    ('c-su', 'interaction', 'i-sam-unlinked', 0, 'Budget sheet updated.', 'hsu')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO interaction_participants (id, interaction_id, person_id, display_name, role)
             VALUES ('ip-sl', 'i-sam-linked', 'p-sam', 'Sam Park', 'from'),
                    ('ip-su', 'i-sam-unlinked', NULL, 'Sam Park', 'from')",
            [],
        )
        .unwrap();

        let sam_hits = retrieve_outcome(
            &conn,
            RetrieveArgs {
                query: Some("Budget sheet"),
                person: Some("Sam Park"),
                sort: "relevance",
                limit: 5,
                lexical_only: true,
                ..Default::default()
            },
            None::<&mut FixedQueryEmbedder>,
            false,
        )
        .unwrap();
        let ids: HashSet<&str> = sam_hits.hits.iter().map(|h| h.record_id.as_str()).collect();
        assert!(ids.contains("i-sam-linked"));
        assert!(ids.contains("i-sam-unlinked"));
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
