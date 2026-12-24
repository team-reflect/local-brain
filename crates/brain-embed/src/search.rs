//! Shared semantic-search constants and exact cosine-distance scoring over
//! packed `sqlite-vec` vector blobs. The KNN queries live with their callers,
//! which join different record tables and filters.

/// Cosine-distance cutoff calibrated for 256-dim EmbeddingGemma (mirrors
/// `@local-brain/core` and Reflect Open TDR 0006). Neighbours farther than
/// this are treated as noise rather than matches.
pub const MAX_COSINE_DISTANCE: f64 = 0.6;

/// Standard Reciprocal Rank Fusion damping constant.
pub const RRF_K: f64 = 60.0;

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

#[cfg(test)]
mod tests {
    use super::*;

    fn pack_le(values: &[f32]) -> Vec<u8> {
        let mut out = Vec::with_capacity(values.len() * 4);
        for v in values {
            out.extend_from_slice(&v.to_le_bytes());
        }
        out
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
