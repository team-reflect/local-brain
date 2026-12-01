use std::collections::HashSet;

use rusqlite::{params_from_iter, types::Value as SqlValue, Connection};

use super::ranking::{
    boilerplate_fact_multiplier, build_relaxed_or_query, compute_term_idf_weights,
    extract_content_terms, fts_term_expr, raw_alnum_terms, select_diverse_hits, term_present_in,
    title_and_participant_bonus_weighted,
};
use super::scope::RetrievalFilter;
use super::RetrievedChunkRow;
use crate::commands::read::query::{
    combined_search_score, highlight_snippet, lexical_score, recency_score, CHUNK_RECORD_DATE,
    CHUNK_RECORD_JOINS, CHUNK_RECORD_TITLE, CHUNK_VISIBILITY_FILTER,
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
    cte_limit: usize,
    query_limit: usize,
    desired_min: usize,
    highlight_terms: &'a [String],
}

fn lexical_select_cols(bm25_expr: &str) -> String {
    format!(
        "SELECT cc.id,
                cc.text,
                cc.content_hash,
                cc.record_type,
                cc.record_id,
                cc.chunk_index,
                {CHUNK_RECORD_TITLE} AS title,
                {CHUNK_RECORD_DATE} AS record_date,
                {bm25_expr},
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
                END AS participant_names"
    )
}

fn query_lexical_fts_inner(
    conn: &Connection,
    spec: &LexicalFtsQuery<'_>,
    cte_limit: Option<usize>,
) -> Result<Vec<RawLexicalRow>, CliError> {
    let mut query_params: Vec<SqlValue> = Vec::new();
    let sql = if let Some(inner_limit) = cte_limit.filter(|_| spec.sort != "recency") {
        // Fast inner-CTE path: rank posting-list candidates by BM25 inside FTS5
        // first (with `record_type` and pre-resolved `--person`/`--project` scope
        // pushed in when active), then join the 13 CHUNK_RECORD_JOINS tables only
        // on those top candidates.
        let cte_sql = if spec.filter.record_types.is_empty() && spec.filter.scope.is_none() {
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
            query_params.push(SqlValue::from(spec.match_query.to_string()));
            let mut inner_where = Vec::new();
            if !spec.filter.record_types.is_empty() {
                let ph = std::iter::repeat_n("?", spec.filter.record_types.len())
                    .collect::<Vec<_>>()
                    .join(", ");
                inner_where.push(format!("cc_f.record_type IN ({ph})"));
                for rt in &spec.filter.record_types {
                    query_params.push(SqlValue::from(rt.clone()));
                }
            }
            if let Some(scope) = spec.filter.scope.as_ref() {
                let (scope_sql, scope_params) = scope.to_sql_clause("cc_f");
                inner_where.push(scope_sql);
                query_params.extend(scope_params);
            }
            query_params.push(SqlValue::from(inner_limit as i64));
            format!(
                "WITH fts_hits AS (
                   SELECT content_chunks_fts.rowid AS rowid,
                          bm25(content_chunks_fts) AS bm25_score
                   FROM content_chunks_fts
                   JOIN content_chunks cc_f ON cc_f.rowid = content_chunks_fts.rowid
                   WHERE content_chunks_fts MATCH ?
                     AND {}
                   ORDER BY bm25(content_chunks_fts)
                   LIMIT ?
                 )",
                inner_where.join(" AND ")
            )
        };
        query_params.extend(spec.filter.params.iter().cloned());
        query_params.push(SqlValue::from(spec.query_limit as i64));
        let select_cols = lexical_select_cols("fts_hits.bm25_score");
        format!(
            "{cte_sql}
             {select_cols}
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
        let select_cols = lexical_select_cols("bm25(content_chunks_fts)");
        format!(
            "{select_cols}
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
    // If an unpushed selective filter (e.g. `--kind`, `--after`, `--before`)
    // discarded candidates inside the tight inner CTE cap, run a direct
    // filtered pass so valid matches ranked past `cte_limit` are never lost.
    if spec.sort != "recency" && spec.filter.has_unpushed_filter && rows.len() < spec.desired_min {
        return query_lexical_fts_inner(conn, spec, None);
    }
    Ok(rows)
}

pub(super) fn retrieve_lexical(
    conn: &Connection,
    query: &str,
    filter: &RetrievalFilter,
    sort: &str,
    limit: usize,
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
