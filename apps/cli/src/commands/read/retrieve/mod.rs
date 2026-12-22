//! Agent-oriented grounded chunk retrieval (`brain retrieve` and MCP
//! `brain_retrieve`): strict AND FTS5, IDF-weighted relaxed OR, hybrid
//! `sqlite-vec` RRF fusion, per-record diversity cap, quote-normalized dedupe,
//! and pre-resolved `--person` / `--project` scoping.

mod lexical;
mod ranking;
mod scope;
mod semantic;
#[cfg(test)]
mod tests;

use brain_embed::{has_embeddings, LocalEmbedder, TextEmbedder};
use rusqlite::{params_from_iter, types::Value as SqlValue, Connection, Row};
use serde_json::{json, Value};

use super::super::to_match_query;
use super::query::{
    chunk_record_day_sql, preview_of, recency_score, record_ref, CHUNK_RECORD_DATE,
    CHUNK_RECORD_JOINS, CHUNK_RECORD_TITLE, CHUNK_VISIBILITY_FILTER,
};
use crate::error::CliError;
use crate::output::{diag, print_json};

use lexical::retrieve_lexical;
use ranking::{effective_max_per_record, fuse_rrf};
use scope::{retrieval_filter, RetrievalFilter};
use semantic::{retrieve_semantic, HYBRID_CANDIDATE_MULTIPLIER};

/// Arguments for `brain retrieve` / MCP `brain_retrieve`.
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

pub(super) struct RetrievedChunkRow {
    pub(super) chunk_id: String,
    pub(super) text: String,
    pub(super) content_hash: Option<String>,
    pub(super) snippet: String,
    pub(super) record_type: String,
    pub(super) record_id: String,
    pub(super) record_title: Option<String>,
    pub(super) record_date: Option<String>,
    /// `record_date` as a Julian day, set where results are sorted by date.
    pub(super) record_day: Option<f64>,
    pub(super) chunk_index: i64,
    pub(super) score: f64,
    pub(super) lexical_score: f64,
}

/// The leading `SELECT` columns (0-7) every retrieval leg shares, in the order
/// [`RetrievedChunkRow::from_row`] reads them. Legs append their own from 8.
pub(super) fn chunk_row_columns() -> String {
    format!(
        "cc.id,
                cc.text,
                cc.content_hash,
                cc.record_type,
                cc.record_id,
                cc.chunk_index,
                {CHUNK_RECORD_TITLE} AS title,
                {CHUNK_RECORD_DATE} AS record_date"
    )
}

impl RetrievedChunkRow {
    /// Read the [`chunk_row_columns`] of a row, building the snippet from its
    /// text. Scores start at zero; each leg sets its own.
    pub(super) fn from_row(
        row: &Row<'_>,
        snippet: impl FnOnce(&str) -> String,
    ) -> rusqlite::Result<Self> {
        let text: String = row.get(1)?;
        Ok(Self {
            chunk_id: row.get(0)?,
            snippet: snippet(&text),
            text,
            content_hash: row.get(2)?,
            record_type: row.get(3)?,
            record_id: row.get(4)?,
            chunk_index: row.get(5)?,
            record_title: row.get(6)?,
            record_date: row.get(7)?,
            record_day: None,
            score: 0.0,
            lexical_score: 0.0,
        })
    }
}

pub(super) struct RetrieveOutcome {
    pub(super) query: String,
    pub(super) mode: &'static str,
    pub(super) semantic_available: bool,
    pub(super) hits: Vec<RetrievedChunkRow>,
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

/// Reusable hybrid retrieval returning the structured JSON response payload.
///
/// Pass an already-loaded `LocalEmbedder` (for example from a long-lived
/// `brain mcp` server) to avoid cold-loading the embedding model per call. With
/// `None`, `allow_lazy_load` decides whether to load the local model when
/// embeddings exist in the database, or to stay lexical.
pub fn retrieve_value(
    conn: &Connection,
    args: RetrieveArgs<'_>,
    embedder: Option<&mut LocalEmbedder>,
    allow_lazy_load: bool,
) -> Result<Value, CliError> {
    let outcome = retrieve_outcome(conn, args, embedder, allow_lazy_load)?;
    Ok(json!({
        "query": outcome.query,
        "mode": outcome.mode,
        "semanticAvailable": outcome.semantic_available,
        "hits": outcome.hits.iter().map(retrieve_hit_json).collect::<Vec<_>>(),
        "count": outcome.hits.len(),
    }))
}

pub(super) fn retrieve_outcome<E: TextEmbedder>(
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
    if filter.is_impossible {
        return Ok(RetrieveOutcome {
            query: query.to_string(),
            mode: if has_query_tokens {
                "lexical"
            } else {
                "browse"
            },
            semantic_available: false,
            hits: Vec::new(),
        });
    }
    if !has_query_tokens {
        let hits = retrieve_browse(conn, &filter, args.limit)?;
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
        && (embedder.is_some() || (allow_lazy_load && brain_embed::supported()))
        && has_embeddings(conn).unwrap_or(false);

    if should_try_semantic {
        let query_vector = match embedder {
            Some(warm) => warm.embed_query(query),
            None => LocalEmbedder::load_default().and_then(|mut loaded| loaded.embed_query(query)),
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
                            args.limit,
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

    let hits = retrieve_lexical(
        conn,
        query,
        &filter,
        sort,
        args.limit,
        args.limit,
        max_per_record,
    )?;
    Ok(RetrieveOutcome {
        query: query.to_string(),
        mode: "lexical",
        semantic_available: false,
        hits,
    })
}

/// `brain retrieve` — agent-oriented grounded recall over universal chunks.
pub fn retrieve(conn: &Connection, json: bool, args: RetrieveArgs<'_>) -> Result<(), CliError> {
    let value = retrieve_value(conn, args, None, true)?;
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

fn retrieve_browse(
    conn: &Connection,
    filter: &RetrievalFilter,
    limit: usize,
) -> Result<Vec<RetrievedChunkRow>, CliError> {
    if limit == 0 || filter.is_impossible {
        return Ok(Vec::new());
    }
    let (inner_where, mut query_params) = filter.pushdown_clauses("content_chunks");
    let inner_where_sql = if inner_where.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", inner_where.join(" AND "))
    };
    query_params.extend(filter.params.iter().cloned());
    query_params.push(SqlValue::from(limit as i64));

    let chunk_columns = chunk_row_columns();
    let record_day = chunk_record_day_sql();
    let sql = format!(
        "WITH first_chunks AS (
           SELECT *,
                  ROW_NUMBER() OVER (
                    PARTITION BY record_type, record_id
                    ORDER BY chunk_index ASC
                  ) AS rn
           FROM content_chunks
           {inner_where_sql}
         )
         SELECT {chunk_columns},
                julianday('now') - {record_day}
         FROM first_chunks cc
         {CHUNK_RECORD_JOINS}
         WHERE cc.rn = 1
           AND {CHUNK_VISIBILITY_FILTER}
           {}
         ORDER BY {record_day} DESC
         LIMIT ?",
        filter.sql
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(query_params), |row| {
        let age_days = row.get::<_, Option<f64>>(8)?;
        let mut hit = RetrievedChunkRow::from_row(row, |text| preview_of(text, 240))?;
        hit.score = recency_score(age_days);
        Ok(hit)
    })?;
    rows.collect::<Result<Vec<_>, _>>().map_err(CliError::from)
}
