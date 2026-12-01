//! Semantic KNN search over `chunk_vectors` (`sqlite-vec`) joined with
//! `chunk_embeddings` and `content_chunks`, plus exact cosine-distance scoring
//! for pre-scoped vector blobs.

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

/// Compute the cosine distance (`1.0 - cosine_similarity`, clamped to `[0.0, 2.0]`)
/// between `query` and a packed little-endian `f32` vector `blob`.
///
/// Returns `None` if `blob`'s byte length is not `query.len() * 4` or if either
/// vector contains a non-finite float (`NaN` / `±Inf`). Returns `Some(1.0)` when
/// either vector has zero norm.
pub fn cosine_distance_f32_le(query: &[f32], blob: &[u8]) -> Option<f32> {
    let (chunks, remainder) = blob.as_chunks::<4>();
    if !remainder.is_empty() || chunks.len() != query.len() {
        return None;
    }

    let mut dot = 0.0_f64;
    let mut norm_q = 0.0_f64;
    let mut norm_v = 0.0_f64;
    for (&q, &chunk) in query.iter().zip(chunks) {
        let v = f32::from_le_bytes(chunk);
        if !q.is_finite() || !v.is_finite() {
            return None;
        }
        let q = q as f64;
        let v = v as f64;
        dot += q * v;
        norm_q += q * q;
        norm_v += v * v;
    }

    let denom = norm_q.sqrt() * norm_v.sqrt();
    if denom == 0.0 {
        return Some(1.0);
    }
    Some((1.0 - (dot / denom)).clamp(0.0, 2.0) as f32)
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
///
/// Because `vec0` selects global nearest neighbours before joining against
/// [`MODEL_ID`] and current `content_hash`, this starts with a 2× overfetched
/// candidate pool and doubles `k` up to `min(total_vectors, MAX_VEC0_K)` until
/// `limit` valid hits are found or distances exceed `max_distance`.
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
    if query_vector.iter().any(|value| !value.is_finite()) {
        return Err(EmbedError::Model(
            "query vector contains a non-finite float value".to_string(),
        ));
    }
    if limit == 0 {
        return Ok(Vec::new());
    }

    let total_vectors = conn.query_row("SELECT COUNT(*) FROM chunk_vectors", [], |row| {
        row.get::<_, i64>(0)
    })? as usize;
    if total_vectors == 0 {
        return Ok(Vec::new());
    }

    let max_k = total_vectors.min(MAX_VEC0_K);
    let mut k = limit.saturating_mul(2).max(limit).min(max_k);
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

    loop {
        let rows = stmt.query_map(params![&query_json, k as i64, MODEL_ID], |row| {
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
        let mut exceeded_threshold = false;
        for row in rows {
            let hit = row?;
            if hit.distance <= max_distance {
                hits.push(hit);
                if hits.len() >= limit {
                    break;
                }
            } else {
                exceeded_threshold = true;
                break;
            }
        }

        if hits.len() >= limit || exceeded_threshold || k >= max_k {
            return Ok(hits);
        }

        k = k.saturating_mul(2).min(max_k);
    }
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

    fn pack_le(values: &[f32]) -> Vec<u8> {
        let mut out = Vec::with_capacity(values.len() * 4);
        for v in values {
            out.extend_from_slice(&v.to_le_bytes());
        }
        out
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
    fn semantic_search_doubles_knn_pool_past_stale_and_other_model_rows() {
        let conn = brain_schema::open_in_memory().unwrap();
        let mut chunks = Vec::new();

        // Insert 20 legacy-model rows at distance 0.0 that would starve a fixed
        // 2x overfetch when limit = 3 (initial k = 6).
        for idx in 0..20 {
            let id = format!("legacy-{idx}");
            let hash = format!("h-legacy-{idx}");
            insert_chunk(&conn, &id, "legacy text", &hash);
            chunks.push(EmbeddedChunk {
                chunk_id: id,
                content_hash: hash,
                model_id: "legacy-model".into(),
                vector: basis(0, 1.0),
            });
        }

        // Insert 3 valid current-model rows slightly farther than the legacy ones.
        for idx in 0..3 {
            let id = format!("valid-{idx}");
            let hash = format!("h-valid-{idx}");
            insert_chunk(&conn, &id, "valid text", &hash);
            chunks.push(EmbeddedChunk {
                chunk_id: id,
                content_hash: hash,
                model_id: MODEL_ID.into(),
                vector: mixed(0.95, 0.1 * (idx as f32 + 1.0)),
            });
        }

        apply_chunks(&conn, &chunks).unwrap();

        let hits = semantic_search_chunks(&conn, &basis(0, 1.0), 3).unwrap();
        let ids: Vec<&str> = hits.iter().map(|h| h.chunk_id.as_str()).collect();
        assert_eq!(ids, vec!["valid-0", "valid-1", "valid-2"]);
    }

    #[test]
    fn semantic_search_rejects_wrong_query_dimension_and_non_finite_values() {
        let conn = brain_schema::open_in_memory().unwrap();
        let err = semantic_search_chunks(&conn, &[1.0, 2.0, 3.0], 5).unwrap_err();
        assert!(matches!(err, EmbedError::InvalidDimension { .. }));

        let mut nan_query = basis(0, 1.0);
        nan_query[5] = f32::NAN;
        let err = semantic_search_chunks(&conn, &nan_query, 5).unwrap_err();
        assert!(matches!(err, EmbedError::Model(_)));
    }

    #[test]
    fn cosine_distance_f32_le_handles_exact_orthogonal_opposite_and_invalid() {
        let q = [1.0f32, 0.0, 0.0];
        let same = cosine_distance_f32_le(&q, &pack_le(&[2.0, 0.0, 0.0])).unwrap();
        assert!(same.abs() < 1e-6);

        let ortho = cosine_distance_f32_le(&q, &pack_le(&[0.0, 1.0, 0.0])).unwrap();
        assert!((ortho - 1.0).abs() < 1e-6);

        let opp = cosine_distance_f32_le(&q, &pack_le(&[-1.0, 0.0, 0.0])).unwrap();
        assert!((opp - 2.0).abs() < 1e-6);

        let zero = cosine_distance_f32_le(&q, &pack_le(&[0.0, 0.0, 0.0])).unwrap();
        assert!((zero - 1.0).abs() < 1e-6);

        assert_eq!(cosine_distance_f32_le(&q, &[0u8; 3]), None);
        assert_eq!(cosine_distance_f32_le(&q, &pack_le(&[1.0, 0.0])), None);
        assert_eq!(
            cosine_distance_f32_le(&q, &pack_le(&[f32::NAN, 0.0, 0.0])),
            None
        );
        assert_eq!(
            cosine_distance_f32_le(&[f32::INFINITY, 0.0, 0.0], &pack_le(&q)),
            None
        );
    }
}
