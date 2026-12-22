use std::collections::HashSet;

use rusqlite::{params_from_iter, types::Value as SqlValue, Connection};

use super::ranking::{
    boilerplate_fact_multiplier, build_relaxed_or_query, compute_term_idf_weights,
    diverse_hit_flags, extract_content_terms, fts_term_expr, raw_alnum_terms, select_diverse_hits,
    term_present_in, title_and_participant_bonus_weighted,
};
use super::scope::RetrievalFilter;
use super::RetrievedChunkRow;
use crate::commands::read::query::{
    chunk_record_day_sql, combined_search_score, fold_for_match, highlight_snippet, lexical_score,
    recency_score, CHUNK_RECORD_DATE, CHUNK_RECORD_JOINS, CHUNK_RECORD_TITLE,
    CHUNK_VISIBILITY_FILTER,
};
use crate::commands::to_match_query;
use crate::error::CliError;

struct RawLexicalRow {
    row: RetrievedChunkRow,
    age_days: Option<f64>,
    participants: Option<String>,
}

struct LexicalFtsQuery<'a> {
    match_query: &'a str,
    filter: &'a RetrievalFilter,
    sort: &'a str,
    /// Chunks to rank before the slower exhaustive pass is considered.
    candidate_limit: usize,
    /// Distinct results that make the exhaustive pass unnecessary.
    wanted: usize,
    max_per_record: usize,
    highlight_terms: &'a [String],
}

/// Best chunks kept per record by the exhaustive pass. Above any usual
/// `max_per_record`, because near-duplicate chunks are dropped later.
const EXHAUSTIVE_CHUNKS_PER_RECORD: usize = 10;

fn lexical_select_cols() -> String {
    let record_day = chunk_record_day_sql();
    format!(
        "SELECT cc.id,
                cc.text,
                cc.content_hash,
                cc.record_type,
                cc.record_id,
                cc.chunk_index,
                {CHUNK_RECORD_TITLE} AS title,
                {CHUNK_RECORD_DATE} AS record_date,
                hits.bm25_score,
                julianday('now') - {record_day},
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
                END AS participant_names,
                {record_day} AS record_day"
    )
}

/// `WITH fts_hits AS (...)`: chunks matching the FTS query, with `record_type` and
/// the pre-resolved `--person`/`--project` scope pushed in when active, optionally
/// capped to the best `limit` by BM25.
fn fts_hits_cte(spec: &LexicalFtsQuery<'_>, limit: Option<usize>) -> (String, Vec<SqlValue>) {
    let mut params = vec![SqlValue::from(spec.match_query.to_string())];
    let mut joins = "";
    let mut inner_where = String::new();
    if !spec.filter.record_types.is_empty() {
        let ph = std::iter::repeat_n("?", spec.filter.record_types.len())
            .collect::<Vec<_>>()
            .join(", ");
        inner_where.push_str(&format!(" AND cc_f.record_type IN ({ph})"));
        for rt in &spec.filter.record_types {
            params.push(SqlValue::from(rt.clone()));
        }
    }
    if let Some(scope) = spec.filter.scope.as_ref() {
        let (scope_sql, scope_params) = scope.to_sql_clause("cc_f");
        inner_where.push_str(&format!(" AND {scope_sql}"));
        params.extend(scope_params);
    }
    if !inner_where.is_empty() {
        joins = "JOIN content_chunks cc_f ON cc_f.rowid = content_chunks_fts.rowid";
    }
    let limit_sql = match limit {
        Some(limit) => {
            params.push(SqlValue::from(limit as i64));
            "ORDER BY bm25(content_chunks_fts) LIMIT ?"
        }
        None => "",
    };
    let sql = format!(
        "WITH fts_hits AS MATERIALIZED (
           SELECT content_chunks_fts.rowid AS chunk_rowid,
                  bm25(content_chunks_fts) AS bm25_score
           FROM content_chunks_fts
           {joins}
           WHERE content_chunks_fts MATCH ?{inner_where}
           {limit_sql}
         )"
    );
    (sql, params)
}

/// Rank the best `spec.candidate_limit` matches, joining the record tables only
/// for those.
fn query_capped(
    conn: &Connection,
    spec: &LexicalFtsQuery<'_>,
) -> Result<Vec<RawLexicalRow>, CliError> {
    let (cte_sql, mut params) = fts_hits_cte(spec, Some(spec.candidate_limit));
    params.extend(spec.filter.params.iter().cloned());
    let sql = format!(
        "{cte_sql}
         {}
         FROM fts_hits hits
         JOIN content_chunks cc ON cc.rowid = hits.chunk_rowid
         {CHUNK_RECORD_JOINS}
         WHERE {CHUNK_VISIBILITY_FILTER}
           {}
         ORDER BY hits.bm25_score",
        lexical_select_cols(),
        spec.filter.sql
    );
    collect_rows(conn, spec, &sql, params)
}

/// Rank every match, keeping only each record's best chunks so that neither
/// archived records nor one long record can use up the LIMIT. Text and display
/// columns are only read for the rows that survive it.
fn query_exhaustive(
    conn: &Connection,
    spec: &LexicalFtsQuery<'_>,
) -> Result<Vec<RawLexicalRow>, CliError> {
    let per_record = spec.max_per_record.max(EXHAUSTIVE_CHUNKS_PER_RECORD);
    let (cte_sql, mut params) = fts_hits_cte(spec, None);
    params.push(SqlValue::from(per_record as i64));
    params.extend(spec.filter.params.iter().cloned());
    params.push(SqlValue::from(
        spec.candidate_limit
            .max(spec.wanted.saturating_mul(per_record)) as i64,
    ));
    let order_by = if spec.sort == "recency" {
        format!("{} DESC, ranked.bm25_score", chunk_record_day_sql())
    } else {
        "ranked.bm25_score".to_string()
    };
    let sql = format!(
        "{cte_sql},
         ranked AS (
           SELECT fts_hits.chunk_rowid,
                  fts_hits.bm25_score,
                  ROW_NUMBER() OVER (
                    PARTITION BY cc_r.record_type, cc_r.record_id
                    ORDER BY fts_hits.bm25_score, cc_r.chunk_index
                  ) AS record_rank
           FROM fts_hits
           JOIN content_chunks cc_r ON cc_r.rowid = fts_hits.chunk_rowid
         ),
         hits AS MATERIALIZED (
           SELECT ranked.chunk_rowid, ranked.bm25_score
           FROM ranked
           JOIN content_chunks cc ON cc.rowid = ranked.chunk_rowid
           {CHUNK_RECORD_JOINS}
           WHERE ranked.record_rank <= ?
             AND {CHUNK_VISIBILITY_FILTER}
             {}
           ORDER BY {order_by}
           LIMIT ?
         )
         {}
         FROM hits
         JOIN content_chunks cc ON cc.rowid = hits.chunk_rowid
         {CHUNK_RECORD_JOINS}",
        spec.filter.sql,
        lexical_select_cols()
    );
    collect_rows(conn, spec, &sql, params)
}

fn collect_rows(
    conn: &Connection,
    spec: &LexicalFtsQuery<'_>,
    sql: &str,
    query_params: Vec<SqlValue>,
) -> Result<Vec<RawLexicalRow>, CliError> {
    let mut stmt = conn.prepare(sql)?;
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
                record_day: row.get(11)?,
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
    if spec.sort == "recency" {
        return query_exhaustive(conn, spec);
    }
    let rows = query_capped(conn, spec)?;
    // Visibility, unpushed filters (`--kind`, `--after`, `--before`), and the
    // per-record cap all apply after the candidate cap, so valid matches ranked
    // past it may be missing.
    let distinct = diverse_hit_flags(
        rows.iter().map(|item| &item.row),
        spec.wanted,
        spec.max_per_record,
    )
    .into_iter()
    .filter(|keep| *keep)
    .count();
    if distinct >= spec.wanted {
        return Ok(rows);
    }
    let (cte_sql, params) = fts_hits_cte(spec, Some(spec.candidate_limit));
    let candidates: i64 = conn.query_row(
        &format!("{cte_sql} SELECT COUNT(*) FROM fts_hits"),
        params_from_iter(params),
        |row| row.get(0),
    )?;
    if (candidates as usize) < spec.candidate_limit {
        return Ok(rows);
    }
    query_exhaustive(conn, spec)
}

/// Lexical retrieval of up to `limit` chunks. `wanted` is how many the caller
/// really needs: hybrid search asks for a larger candidate pool, which is not
/// worth an exhaustive pass to fill.
pub(super) fn retrieve_lexical(
    conn: &Connection,
    query: &str,
    filter: &RetrievalFilter,
    sort: &str,
    limit: usize,
    wanted: usize,
    max_per_record: usize,
) -> Result<Vec<RetrievedChunkRow>, CliError> {
    if limit == 0 || filter.is_impossible {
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

    let has_any_filter =
        !filter.record_types.is_empty() || filter.scope.is_some() || filter.has_unpushed_filter;
    // Filters that only apply after the candidate cap can thin the pool a lot.
    let wanted = if filter.has_unpushed_filter {
        limit
    } else {
        wanted
    };
    let min_candidates = limit.saturating_mul(max_per_record);
    let strict_candidates = if has_any_filter {
        250
    } else {
        limit.saturating_mul(6).clamp(40, 200)
    }
    .max(min_candidates);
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
            candidate_limit: strict_candidates,
            wanted,
            max_per_record,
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

    if sort == "recency" {
        strict_hits.sort_by(newest_first);
    }
    let strict_count = strict_hits.len();
    let mut combined_hits = strict_hits;

    // IDF-weighted stopword-aware relaxed OR fallback when strict AND returns
    // fewer than `limit` distinct records and there are >= 2 content terms.
    if strict_records.len() < limit && content_terms.len() >= 2 {
        let relaxed_mq = build_relaxed_or_query(&content_terms);
        let relaxed_candidates = if has_any_filter {
            250
        } else {
            limit.saturating_mul(6).clamp(60, 120)
        }
        .max(min_candidates);
        let mut relaxed_raw = query_lexical_fts(
            conn,
            &LexicalFtsQuery {
                match_query: &relaxed_mq,
                filter,
                sort,
                candidate_limit: relaxed_candidates,
                wanted,
                max_per_record,
                highlight_terms: &rarest_first_terms,
            },
        )?;

        // When one content term is very rare compared to another common term
        // (e.g. "Hurlingham" df=5 vs "membership" df=500, or "passport" vs "renewal"),
        // also pull top chunks for the rarest present term (<1ms) so a flood of
        // common-term hits can never crowd out the rare term past `relaxed_candidates`.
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
                        candidate_limit: rare_cap,
                        wanted,
                        max_per_record,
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
            let combined_text = fold_for_match(&format!(
                "{} {} {}",
                item.row.text,
                item.row.record_title.as_deref().unwrap_or(""),
                item.participants.as_deref().unwrap_or("")
            ));
            let mut matched_weight = 0.0_f64;
            let mut matched_terms = 0usize;
            for (term, weight) in &weighted_terms {
                if term_present_in(&combined_text, term) {
                    matched_weight += weight;
                    matched_terms += 1;
                }
            }
            // FTS stems harder than `term_present_in`, so it can match a row where
            // no term is found here. Credit the least informative term.
            if matched_terms == 0 {
                matched_terms = 1;
                matched_weight = weighted_terms
                    .iter()
                    .map(|(_, weight)| *weight)
                    .fold(f64::INFINITY, f64::min);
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
                    candidate_limit: strict_candidates,
                    wanted,
                    max_per_record,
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
        return Ok(select_diverse_hits(combined_hits, limit, max_per_record));
    }

    // Fill the limit with strict hits first, so newer loose OR matches only take
    // the remaining places, then order the selection by date.
    combined_hits[strict_count..].sort_by(newest_first);
    let mut selected = select_diverse_hits(combined_hits, limit, max_per_record);
    selected.sort_by(newest_first);
    Ok(selected)
}

/// Newest record first (undated last), then best score.
fn newest_first(a: &RetrievedChunkRow, b: &RetrievedChunkRow) -> std::cmp::Ordering {
    let day = |hit: &RetrievedChunkRow| hit.record_day.unwrap_or(f64::NEG_INFINITY);
    day(b)
        .total_cmp(&day(a))
        .then_with(|| b.score.total_cmp(&a.score))
}
