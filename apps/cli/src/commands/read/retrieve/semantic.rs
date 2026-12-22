use brain_embed::{cosine_distance_f32_le, vector_json, MAX_COSINE_DISTANCE, MODEL_ID};
use rusqlite::{params, params_from_iter, types::Value as SqlValue, Connection};

use super::scope::{ResolvedScope, RetrievalFilter};
use super::RetrievedChunkRow;
use crate::commands::read::query::{
    preview_of, CHUNK_RECORD_DATE, CHUNK_RECORD_JOINS, CHUNK_RECORD_TITLE, CHUNK_VISIBILITY_FILTER,
};
use crate::error::CliError;

pub(super) const HYBRID_CANDIDATE_MULTIPLIER: usize = 4;
const MIN_VEC0_K: usize = 24;
const MAX_VEC0_K: usize = 4096;
const MAX_SCOPED_VEC0_K: usize = 512;
const SCOPED_EXACT_SEMANTIC_MAX_CHUNKS: usize = 2000;

/// Exact cosine-distance scoring over a bounded pre-resolved `--person` or
/// `--project` chunk set (<= `SCOPED_EXACT_SEMANTIC_MAX_CHUNKS`). Avoids
/// expensive global `vec0` overfetch loops while delivering 100% recall inside
/// the selective scope in a few milliseconds.
fn retrieve_semantic_scoped_exact(
    conn: &Connection,
    query_vector: &[f32],
    filter: &RetrievalFilter,
    scope: &ResolvedScope,
    limit: usize,
) -> Result<Option<Vec<RetrievedChunkRow>>, CliError> {
    let (scope_sql, scope_params) = scope.to_sql_clause("cc");
    let count_sql = format!(
        "SELECT COUNT(*) FROM (
           SELECT 1
           FROM content_chunks cc
           WHERE {scope_sql}
           LIMIT ?
         )"
    );
    let mut count_params = scope_params;
    count_params.push(SqlValue::from(
        (SCOPED_EXACT_SEMANTIC_MAX_CHUNKS + 1) as i64,
    ));
    let scoped_count: usize = conn.query_row(&count_sql, params_from_iter(count_params), |row| {
        row.get::<_, i64>(0)
    })? as usize;
    if scoped_count == 0 {
        return Ok(Some(Vec::new()));
    }
    if scoped_count > SCOPED_EXACT_SEMANTIC_MAX_CHUNKS {
        return Ok(None);
    }

    let sql = format!(
        "SELECT cc.id,
                cc.text,
                cc.content_hash,
                cc.record_type,
                cc.record_id,
                cc.chunk_index,
                {CHUNK_RECORD_TITLE} AS title,
                {CHUNK_RECORD_DATE} AS record_date,
                cv.embedding
         FROM content_chunks cc
         JOIN chunk_embeddings ce
           ON ce.chunk_id = cc.id AND ce.content_hash = cc.content_hash AND ce.model_id = ?
         JOIN chunk_vectors cv
           ON cv.rowid = ce.id
         {CHUNK_RECORD_JOINS}
         WHERE {CHUNK_VISIBILITY_FILTER}
           {}",
        filter.sql
    );

    let mut stmt = conn.prepare(&sql)?;
    let mut query_params = vec![SqlValue::from(MODEL_ID.to_string())];
    query_params.extend(filter.params.iter().cloned());

    let rows = stmt.query_map(params_from_iter(query_params), |row| {
        let blob: Vec<u8> = row.get(8)?;
        let text: String = row.get(1)?;
        Ok((
            blob,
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
                record_day: None,
                score: 0.0,
                lexical_score: 0.0,
            },
        ))
    })?;

    let mut scored: Vec<(f64, RetrievedChunkRow)> = Vec::new();
    for row in rows {
        let (blob, mut hit) = row?;
        let Some(distance) = cosine_distance_f32_le(query_vector, &blob).map(f64::from) else {
            continue;
        };
        if distance <= MAX_COSINE_DISTANCE {
            hit.score = 1.0 - distance;
            scored.push((distance, hit));
        }
    }
    scored.sort_by(|a, b| {
        a.0.partial_cmp(&b.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.1.chunk_id.cmp(&b.1.chunk_id))
    });
    scored.truncate(limit);
    Ok(Some(scored.into_iter().map(|(_, hit)| hit).collect()))
}

pub(super) fn retrieve_semantic(
    conn: &Connection,
    query_vector: &[f32],
    filter: &RetrievalFilter,
    has_filter: bool,
    limit: usize,
) -> Result<Vec<RetrievedChunkRow>, CliError> {
    if limit == 0 || filter.is_impossible {
        return Ok(Vec::new());
    }

    // Fast exact cosine path for selective `--person` / `--project` scopes.
    if let Some(scope) = filter.scope.as_ref() {
        if let Some(scoped_hits) =
            retrieve_semantic_scoped_exact(conn, query_vector, filter, scope, limit)?
        {
            return Ok(scoped_hits);
        }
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
    // Cap `vec0` overfetch tightly when a selective `--person` / `--project`
    // scope is active so KNN never loops through thousands of irrelevant rows.
    let k_cap = if filter.scope.is_some() {
        MAX_SCOPED_VEC0_K
    } else {
        MAX_VEC0_K
    };
    let max_k = total_vectors.min(k_cap);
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
                    record_day: None,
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
