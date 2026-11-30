//! Semantic KNN search over `chunk_vectors` (`sqlite-vec`) joined with
//! `chunk_embeddings` and `content_chunks`.

use rusqlite::{params, Connection};

use crate::store::vector_json;
use crate::{EmbedError, MODEL_ID, VECTOR_DIM};

/// Cosine-distance cutoff calibrated for 256-dim EmbeddingGemma (mirrors
/// `@local-brain/core` and Reflect Open TDR 0006). Neighbours farther than
/// this are treated as noise rather than matches.
pub const MAX_COSINE_DISTANCE: f64 = 0.6;

/// Standard Reciprocal Rank Fusion damping constant.
pub const RRF_K: f64 = 60.0;

/// Maximum KNN candidate pool requested from `vec0` in a single query.
const MAX_VEC0_K: usize = 4096;

/// One semantic KNN match against `content_chunks`.
#[derive(Debug, Clone, PartialEq)]
pub struct SemanticChunkHit {
    pub chunk_id: String,
    pub record_type: String,
    pub record_id: String,
    pub chunk_index: i64,
    pub text: String,
    pub content_hash: Option<String>,
    pub distance: f64,
    pub similarity: f64,
}

/// Find the closest `content_chunks` to `query_vector` by cosine distance,
/// pinned to [`MODEL_ID`] and matching `content_hash`, filtering out matches
/// beyond [`MAX_COSINE_DISTANCE`].
pub fn semantic_search_chunks(
    conn: &Connection,
    query_vector: &[f32],
    limit: usize,
) -> Result<Vec<SemanticChunkHit>, EmbedError> {
    semantic_search_chunks_with_threshold(conn, query_vector, limit, MAX_COSINE_DISTANCE)
}

/// Like [`semantic_search_chunks`], with an explicit maximum cosine distance
/// threshold.
pub fn semantic_search_chunks_with_threshold(
    conn: &Connection,
    query_vector: &[f32],
    limit: usize,
    max_distance: f64,
) -> Result<Vec<SemanticChunkHit>, EmbedError> {
    if query_vector.len() != VECTOR_DIM {
        return Err(EmbedError::InvalidDimension {
            chunk_id: "query".to_string(),
            actual: query_vector.len(),
            expected: VECTOR_DIM,
        });
    }
    if limit == 0 {
        return Ok(Vec::new());
    }

    // Over-fetch slightly so stale/other-model rows inside `chunk_vectors`
    // cannot starve the requested `limit`.
    let k = limit.saturating_mul(2).max(limit).min(MAX_VEC0_K) as i64;
    let query_json = vector_json(query_vector);

    let mut stmt = conn.prepare(
        "WITH knn AS (
           SELECT rowid, distance
           FROM chunk_vectors
           WHERE embedding MATCH ?1 AND k = ?2
         )
         SELECT
           cc.id,
           cc.record_type,
           cc.record_id,
           cc.chunk_index,
           cc.text,
           cc.content_hash,
           knn.distance
         FROM knn
         JOIN chunk_embeddings ce
           ON ce.id = knn.rowid AND ce.model_id = ?3
         JOIN content_chunks cc
           ON cc.id = ce.chunk_id AND cc.content_hash = ce.content_hash
         ORDER BY knn.distance ASC",
    )?;

    let rows = stmt.query_map(params![query_json, k, MODEL_ID], |row| {
        let distance: f64 = row.get(6)?;
        Ok(SemanticChunkHit {
            chunk_id: row.get(0)?,
            record_type: row.get(1)?,
            record_id: row.get(2)?,
            chunk_index: row.get(3)?,
            text: row.get(4)?,
            content_hash: row.get(5)?,
            distance,
            similarity: 1.0 - distance,
        })
    })?;

    let mut hits = Vec::new();
    for row in rows {
        let hit = row?;
        if hit.distance <= max_distance {
            hits.push(hit);
            if hits.len() >= limit {
                break;
            }
        }
    }
    Ok(hits)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{apply_chunks, EmbeddedChunk};

    fn basis(axis: usize, val: f32) -> Vec<f32> {
        let mut v = vec![0.0f32; VECTOR_DIM];
        v[axis] = val;
        v
    }

    fn mixed(x: f32, y: f32) -> Vec<f32> {
        let mut v = vec![0.0f32; VECTOR_DIM];
        v[0] = x;
        v[1] = y;
        v
    }

    fn insert_chunk(conn: &Connection, id: &str, text: &str, hash: &str) {
        conn.execute(
            "INSERT INTO content_chunks \
             (id, record_type, record_id, chunk_index, text, content_hash) \
             VALUES (?1, 'document', ?1, 0, ?2, ?3)",
            params![id, text, hash],
        )
        .unwrap();
    }

    #[test]
    fn semantic_search_ranks_by_cosine_and_enforces_model_and_hash() {
        let conn = brain_schema::open_in_memory().unwrap();
        insert_chunk(&conn, "exact", "Exact match chunk", "h-exact");
        insert_chunk(&conn, "near", "Near match chunk", "h-near");
        insert_chunk(&conn, "far", "Orthogonal noise chunk", "h-far");
        insert_chunk(&conn, "stale", "Updated text", "h-stale-v1");
        insert_chunk(&conn, "other_model", "Other model chunk", "h-other");

        apply_chunks(
            &conn,
            &[
                EmbeddedChunk {
                    chunk_id: "exact".into(),
                    content_hash: "h-exact".into(),
                    model_id: MODEL_ID.into(),
                    vector: basis(0, 1.0),
                },
                EmbeddedChunk {
                    chunk_id: "near".into(),
                    content_hash: "h-near".into(),
                    model_id: MODEL_ID.into(),
                    vector: mixed(0.9, 0.2),
                },
                EmbeddedChunk {
                    chunk_id: "far".into(),
                    content_hash: "h-far".into(),
                    model_id: MODEL_ID.into(),
                    vector: basis(1, 1.0),
                },
                EmbeddedChunk {
                    chunk_id: "stale".into(),
                    content_hash: "h-stale-v1".into(),
                    model_id: MODEL_ID.into(),
                    vector: basis(0, 1.0),
                },
                EmbeddedChunk {
                    chunk_id: "other_model".into(),
                    content_hash: "h-other".into(),
                    model_id: "legacy-model".into(),
                    vector: basis(0, 1.0),
                },
            ],
        )
        .unwrap();

        // Mutate `stale` chunk's content_hash after embedding so it must be excluded.
        conn.execute(
            "UPDATE content_chunks SET content_hash = 'h-stale-v2' WHERE id = 'stale'",
            [],
        )
        .unwrap();

        let hits = semantic_search_chunks(&conn, &basis(0, 1.0), 10).unwrap();
        let ids: Vec<&str> = hits.iter().map(|h| h.chunk_id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["exact", "near"],
            "must rank exact then near, excluding orthogonal noise, stale hashes, and other models"
        );
        assert!(hits[0].similarity > hits[1].similarity);
        assert!(hits[0].distance < 1e-5);
    }

    #[test]
    fn semantic_search_rejects_wrong_query_dimension() {
        let conn = brain_schema::open_in_memory().unwrap();
        let err = semantic_search_chunks(&conn, &[1.0, 2.0, 3.0], 5).unwrap_err();
        assert!(matches!(err, EmbedError::InvalidDimension { .. }));
    }
}
