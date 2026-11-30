//! Quick navigational search (`brain search` and MCP `brain_search`) across
//! documents, interactions, assets, universal content chunks, entity names,
//! and `#tag` filters.

use std::collections::HashMap;

use rusqlite::{params_from_iter, types::Value as SqlValue, Connection};
use serde_json::{json, Value};

use super::super::{to_like_pattern, to_like_pattern_lower, to_match_query};
use super::query::{
    combined_search_score, entity_search_score, lexical_score, parse_search_query,
    should_search_tag_hits, tag_filter_sql, tag_filter_sql_for_expr, NAME_HIT_SCORE, TAG_HIT_SCORE,
};
use crate::error::CliError;
use crate::output::print_json;

/// Execute a navigational search across records, name matches, assets, and tags,
/// returning `{ query, count, results }`.
pub fn search_value(conn: &Connection, query: &str, limit: usize) -> Result<Value, CliError> {
    let mut hits: Vec<Value> = Vec::new();
    let parsed = parse_search_query(query);

    // Mirror core `globalSearch`: a query with no searchable tokens is "no query",
    // not a request for everything. Returning early stops a wildcard-only input
    // (e.g. "%") from collapsing into a `%%` LIKE that matches every record.
    let mq = to_match_query(&parsed.text, false);
    let like = to_like_pattern(&parsed.text);
    if mq.is_none() && like.is_none() && parsed.tag_filters.is_empty() {
        return Ok(json!({
            "query": query,
            "count": 0,
            "results": hits,
        }));
    }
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
                        people.headline,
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
                let subtitle = row.get::<_, Option<String>>(3)?;
                let score = entity_search_score(
                    &parsed.text,
                    &title,
                    preferred.as_deref(),
                    row.get::<_, Option<f64>>(4)?,
                );
                Ok(json!({
                    "kind": "person",
                    "id": row.get::<_, String>(0)?,
                    "title": title,
                    "subtitle": subtitle,
                    "snippet": Value::Null,
                    "score": score,
                }))
            })?;
            for row in rows {
                hits.push(row?);
            }
        }

        for (table, name_col, subtitle_expr, kind, is_entity) in [
            (
                "organizations",
                "name",
                "COALESCE(headline, kind)",
                "organization",
                true,
            ),
            ("projects", "name", "status", "project", true),
            ("tasks", "title", "status", "task", false),
        ] {
            let record_id = format!("{table}.id");
            let tag_filter = tag_filter_sql(kind, &record_id, &parsed.tag_filters);
            let record_date = format!("{table}.updated_at");
            let match_clause = if table == "organizations" {
                "(name LIKE ? ESCAPE '\\' OR COALESCE(domain, '') LIKE ? ESCAPE '\\')"
            } else {
                &format!("{name_col} LIKE ? ESCAPE '\\'")
            };
            let sql = format!(
                "SELECT {table}.id, {name_col}, {subtitle_expr}, julianday('now') - julianday({record_date})
                 FROM {table}
                 WHERE archived_at IS NULL
                   AND {match_clause}
                   {}
                 ORDER BY (lower({name_col}) = ?) DESC, length({name_col}) ASC, {record_date} DESC
                 LIMIT ?",
                tag_filter.sql
            );
            let mut stmt = conn.prepare(&sql)?;
            let mut query_params = vec![SqlValue::from(like.to_string())];
            if table == "organizations" {
                query_params.push(SqlValue::from(like.to_string()));
            }
            query_params.extend(tag_filter.params);
            query_params.push(SqlValue::from(query_lower.clone()));
            query_params.push(SqlValue::from(limit as i64));
            let rows = stmt.query_map(params_from_iter(query_params), |row| {
                let title = row
                    .get::<_, Option<String>>(1)?
                    .unwrap_or_else(|| "(untitled)".into());
                let subtitle = row.get::<_, Option<String>>(2)?;
                let age = row.get::<_, Option<f64>>(3)?;
                let score = if is_entity {
                    entity_search_score(&parsed.text, &title, None, age)
                } else {
                    combined_search_score(NAME_HIT_SCORE, age)
                };
                Ok(json!({
                    "kind": kind,
                    "id": row.get::<_, String>(0)?,
                    "title": title,
                    "subtitle": subtitle,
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
    Ok(json!({
        "query": query,
        "count": hits.len(),
        "results": hits,
    }))
}

/// `brain search` — full-text across records, name matches, assets, and tags.
/// Output is the data array (stdout).
pub fn search(conn: &Connection, json: bool, query: &str, limit: usize) -> Result<(), CliError> {
    let payload = search_value(conn, query, limit)?;
    if json {
        return print_json(&payload);
    }
    let hits = payload["results"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[]);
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
