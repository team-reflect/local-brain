use std::collections::{HashMap, HashSet};

use brain_embed::RRF_K;
use rusqlite::{params, Connection};
use unicode_normalization::UnicodeNormalization;

use super::RetrievedChunkRow;
use crate::commands::read::query::{fold_for_match, token_matches_term};
use crate::error::CliError;

const RETRIEVAL_STOPWORDS: &[&str] = &[
    "a", "an", "the", "and", "or", "of", "to", "in", "on", "for", "with", "about", "from", "by",
    "at", "is", "are", "was", "were", "be", "did", "do", "does", "have", "has", "had", "my", "me",
    "i", "we", "our", "you", "your", "what", "when", "where", "who", "which", "how", "that",
    "this", "these", "those", "it", "its", "text", "email", "message", "note", "find", "search",
    "show", "get", "link", "number",
];

/// Policy helper: boilerplate extracted-fact keys down-weighted unless the
/// query explicitly mentions one of their trigger terms.
const BOILERPLATE_FACT_POLICIES: &[(&str, &[&str], f64)] =
    &[("friend_crm_membership", &["friend", "crm"], 0.75)];

fn is_retrieval_stopword(token: &str) -> bool {
    RETRIEVAL_STOPWORDS.contains(&token)
}

pub(super) fn extract_content_terms(query: &str) -> Vec<String> {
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

pub(super) fn raw_alnum_terms(query: &str) -> Vec<String> {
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

pub(super) fn effective_max_per_record(max_per_record: Option<usize>, limit: usize) -> usize {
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

/// Whether `term` occurs in `haystack`, which must be [`fold_for_match`]ed.
pub(super) fn term_present_in(haystack: &str, term: &str) -> bool {
    let term = fold_for_match(term);
    haystack
        .split(|c: char| !c.is_alphanumeric())
        .any(|token| token_matches_term(token, &term))
}

pub(super) fn title_and_participant_bonus_weighted(
    weighted_terms: &[(String, f64)],
    title: Option<&str>,
    participants: Option<&str>,
) -> f64 {
    let total_weight: f64 = weighted_terms.iter().map(|(_, w)| *w).sum();
    if total_weight <= 0.0 {
        return 0.0;
    }
    let title_folded = fold_for_match(title.unwrap_or(""));
    let part_folded = fold_for_match(participants.unwrap_or(""));
    let mut title_weight = 0.0;
    let mut part_weight = 0.0;
    for (term, weight) in weighted_terms {
        if term_present_in(&title_folded, term) {
            title_weight += weight;
        }
        if term_present_in(&part_folded, term) {
            part_weight += weight;
        }
    }
    let t_bonus = 0.25 * (title_weight / total_weight);
    let p_bonus = 0.15 * (part_weight / total_weight);
    (t_bonus + p_bonus).min(0.30)
}

pub(super) fn fts_term_expr(term: &str) -> String {
    if term.chars().count() >= 3 {
        format!("\"{term}\"*")
    } else {
        format!("\"{term}\"")
    }
}

pub(super) fn build_relaxed_or_query(content_terms: &[String]) -> String {
    content_terms
        .iter()
        .map(|term| fts_term_expr(term))
        .collect::<Vec<_>>()
        .join(" OR ")
}

/// Compute per-term FTS5 document frequency (`df`) and squared smooth IDF weight
/// (`((N + 1) / (df + 1)).ln().max(0.1)^2`) for each content term.
pub(super) fn compute_term_idf_weights(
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

pub(super) fn boilerplate_fact_multiplier(
    record_type: &str,
    title: Option<&str>,
    content_terms: &[String],
) -> f64 {
    if record_type != "extracted_fact" {
        return 1.0;
    }
    let Some(title) = title else {
        return 1.0;
    };
    for (fact_key, explicit_terms, multiplier) in BOILERPLATE_FACT_POLICIES {
        if title.eq_ignore_ascii_case(fact_key)
            && !content_terms
                .iter()
                .any(|term| explicit_terms.contains(&term.as_str()))
        {
            return *multiplier;
        }
    }
    1.0
}

/// Normalize chunk text for content-level deduplication across distinct chunk
/// ids. Strips repeated `>` quote markers, `*`/`_` markdown emphasis, and
/// collapses whitespace so deeply quoted reply variations collapse cleanly.
pub(super) fn normalized_evidence_text(text: &str) -> String {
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
pub(super) fn select_diverse_hits(
    hits: Vec<RetrievedChunkRow>,
    limit: usize,
    max_per_record: usize,
) -> Vec<RetrievedChunkRow> {
    let selected = diverse_hit_flags(hits.iter(), limit, max_per_record);
    hits.into_iter()
        .zip(selected)
        .filter_map(|(hit, keep)| keep.then_some(hit))
        .collect()
}

/// Which `hits` [`select_diverse_hits`] keeps, in order. Stops at `limit`, so the
/// result may be shorter than the input.
pub(super) fn diverse_hit_flags<'a>(
    hits: impl Iterator<Item = &'a RetrievedChunkRow>,
    limit: usize,
    max_per_record: usize,
) -> Vec<bool> {
    let per_record_cap = max_per_record.max(1);
    let mut seen_hashes: HashSet<&str> = HashSet::new();
    let mut seen_texts: HashSet<String> = HashSet::new();
    let mut per_record_counts: HashMap<(&str, &str), usize> = HashMap::new();
    let mut flags = Vec::new();
    let mut selected = 0;

    for hit in hits {
        if selected >= limit {
            break;
        }
        flags.push(false);
        let rec_key = (hit.record_type.as_str(), hit.record_id.as_str());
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
            seen_hashes.insert(h);
        }
        if !normalized.is_empty() {
            seen_texts.insert(normalized);
        }
        *per_record_counts.entry(rec_key).or_insert(0) += 1;
        flags.pop();
        flags.push(true);
        selected += 1;
    }

    flags
}

/// Fuse lexical FTS5 and semantic `vec0` ranked lists via Reciprocal Rank
/// Fusion (`1.0 / (60.0 + rank)`), deduplicating by `chunk_id`, non-empty
/// `content_hash`, quote-normalized text, and enforcing per-record diversity.
pub(super) fn fuse_rrf(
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
