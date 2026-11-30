//! Agent-oriented grounded chunk retrieval (`brain retrieve` and MCP
//! `brain_retrieve`): strict AND FTS5, IDF-weighted relaxed OR, hybrid
//! `sqlite-vec` RRF fusion, per-record diversity cap, quote-normalized dedupe,
//! and pre-resolved `--person` / `--project` scoping.

use std::collections::{HashMap, HashSet};

use brain_embed::{
    has_embeddings, vector_json, LocalEmbedder, TextEmbedder, MAX_COSINE_DISTANCE, MODEL_ID, RRF_K,
};
use rusqlite::{params, params_from_iter, types::Value as SqlValue, Connection, OptionalExtension};
use serde_json::{json, Value};
use unicode_normalization::UnicodeNormalization;

use super::super::{to_like_pattern_lower, to_match_query};
use super::query::{
    combined_search_score, highlight_snippet, is_retrievable_record_type, lexical_score,
    preview_of, recency_score, record_ref, CHUNK_RECORD_DATE, CHUNK_RECORD_JOINS,
    CHUNK_RECORD_TITLE, CHUNK_VISIBILITY_FILTER,
};
use crate::error::CliError;
use crate::output::{diag, print_json};

const HYBRID_CANDIDATE_MULTIPLIER: usize = 4;
const MIN_VEC0_K: usize = 24;
const MAX_VEC0_K: usize = 4096;
const MAX_SCOPED_VEC0_K: usize = 512;
const SCOPED_EXACT_SEMANTIC_MAX_CHUNKS: usize = 2000;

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

/// Pre-resolved `(record_type -> record_ids)` candidate scope built once per
/// `--person` and/or `--project` filter so queries never evaluate correlated
/// `EXISTS` scans over unindexed join tables per row.
#[derive(Clone, Debug)]
struct ResolvedScope {
    by_type: Vec<(&'static str, Vec<String>)>,
}

impl ResolvedScope {
    fn is_empty(&self) -> bool {
        self.by_type.is_empty()
    }

    fn from_buckets(buckets: Vec<(&'static str, Vec<String>)>) -> Self {
        let mut by_type = Vec::new();
        for (rt, mut ids) in buckets {
            if ids.is_empty() {
                continue;
            }
            ids.sort();
            ids.dedup();
            by_type.push((rt, ids));
        }
        Self { by_type }
    }

    fn intersect(self, other: Self) -> Self {
        let mut other_map: HashMap<&'static str, HashSet<String>> = HashMap::new();
        for (rt, ids) in other.by_type {
            other_map.insert(rt, ids.into_iter().collect());
        }
        let mut by_type = Vec::new();
        for (rt, ids) in self.by_type {
            if let Some(allowed) = other_map.get(rt) {
                let common: Vec<String> =
                    ids.into_iter().filter(|id| allowed.contains(id)).collect();
                if !common.is_empty() {
                    by_type.push((rt, common));
                }
            }
        }
        Self { by_type }
    }

    fn filter_record_types(self, record_types: &[String]) -> Self {
        if record_types.is_empty() {
            return self;
        }
        let allowed: HashSet<&str> = record_types.iter().map(String::as_str).collect();
        let by_type = self
            .by_type
            .into_iter()
            .filter(|(rt, _)| allowed.contains(*rt))
            .collect();
        Self { by_type }
    }

    /// Build a `(alias.record_type = ? AND alias.record_id IN (SELECT value FROM json_each(?)))`
    /// predicate touching ONLY `content_chunks` columns so it can be pushed into
    /// inner CTEs and indexed lookups.
    fn to_sql_clause(&self, cc_alias: &str) -> (String, Vec<SqlValue>) {
        if self.by_type.is_empty() {
            return ("1 = 0".to_string(), Vec::new());
        }
        let mut parts = Vec::with_capacity(self.by_type.len());
        let mut params = Vec::with_capacity(self.by_type.len() * 2);
        for (rt, ids) in &self.by_type {
            parts.push(format!(
                "({cc_alias}.record_type = ? AND {cc_alias}.record_id IN (SELECT value FROM json_each(?)))"
            ));
            params.push(SqlValue::from((*rt).to_string()));
            params.push(SqlValue::from(ids_json_array(ids)));
        }
        (format!("({})", parts.join(" OR ")), params)
    }
}

fn ids_json_array(ids: &[String]) -> String {
    serde_json::to_string(ids).unwrap_or_else(|_| "[]".to_string())
}

struct RetrievalFilter {
    sql: String,
    params: Vec<SqlValue>,
    record_types: Vec<String>,
    scope: Option<ResolvedScope>,
    /// True when filters exist that cannot be pushed into the `fts_hits` CTE
    /// (`--kind`, `--after`, `--before`).
    has_unpushed_filter: bool,
    /// True when the resolved scope is provably empty (0 possible hits).
    is_impossible: bool,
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

fn collect_string_column(
    conn: &Connection,
    sql: &str,
    query_params: Vec<SqlValue>,
) -> Result<Vec<String>, CliError> {
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt
        .query_map(params_from_iter(query_params), |row| {
            row.get::<_, String>(0)
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// Pre-resolve `--person` into exact matching record IDs per record type in one
/// pass so neither lexical FTS nor semantic vector search ever runs correlated
/// per-row scans against `interaction_participants`.
fn resolve_person_scope(conn: &Connection, person_raw: &str) -> Result<ResolvedScope, CliError> {
    let person_ids = resolve_person_ids_for_filter(conn, person_raw)?;
    let participant_like = to_like_pattern_lower(person_raw);

    let interaction_ids = match (!person_ids.is_empty(), participant_like.as_deref()) {
        (true, Some(like)) => collect_string_column(
            conn,
            "SELECT DISTINCT interaction_id
             FROM interaction_participants
             WHERE person_id IN (SELECT value FROM json_each(?1))
                OR (
                  person_id IS NULL
                  AND (
                    lower(COALESCE(display_name, '')) LIKE ?2 ESCAPE '\\'
                    OR lower(COALESCE(handle, '')) LIKE ?2 ESCAPE '\\'
                  )
                )",
            vec![
                SqlValue::from(ids_json_array(&person_ids)),
                SqlValue::from(like.to_string()),
            ],
        )?,
        (true, None) => collect_string_column(
            conn,
            "SELECT DISTINCT interaction_id
             FROM interaction_participants
             WHERE person_id IN (SELECT value FROM json_each(?1))",
            vec![SqlValue::from(ids_json_array(&person_ids))],
        )?,
        (false, Some(like)) => collect_string_column(
            conn,
            "SELECT DISTINCT interaction_id
             FROM interaction_participants
             WHERE lower(COALESCE(display_name, '')) LIKE ?1 ESCAPE '\\'
                OR lower(COALESCE(handle, '')) LIKE ?1 ESCAPE '\\'",
            vec![SqlValue::from(like.to_string())],
        )?,
        (false, None) => Vec::new(),
    };

    let (document_ids, task_ids, memory_ids, fact_ids, project_ids) = if !person_ids.is_empty() {
        let pj = ids_json_array(&person_ids);
        (
            collect_string_column(
                conn,
                "SELECT DISTINCT document_id FROM document_people
                 WHERE person_id IN (SELECT value FROM json_each(?1))",
                vec![SqlValue::from(pj.clone())],
            )?,
            collect_string_column(
                conn,
                "SELECT DISTINCT task_id FROM task_people
                 WHERE person_id IN (SELECT value FROM json_each(?1))",
                vec![SqlValue::from(pj.clone())],
            )?,
            collect_string_column(
                conn,
                "SELECT DISTINCT memory_id FROM memory_links
                 WHERE record_type = 'person'
                   AND record_id IN (SELECT value FROM json_each(?1))",
                vec![SqlValue::from(pj.clone())],
            )?,
            collect_string_column(
                conn,
                "SELECT id FROM extracted_facts
                 WHERE subject_type = 'person'
                   AND subject_id IN (SELECT value FROM json_each(?1))",
                vec![SqlValue::from(pj.clone())],
            )?,
            collect_string_column(
                conn,
                "SELECT DISTINCT project_id FROM project_people
                 WHERE person_id IN (SELECT value FROM json_each(?1))",
                vec![SqlValue::from(pj)],
            )?,
        )
    } else {
        (Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new())
    };

    let transcript_ids = if !interaction_ids.is_empty() {
        collect_string_column(
            conn,
            "SELECT id FROM interaction_transcripts
             WHERE interaction_id IN (SELECT value FROM json_each(?1))",
            vec![SqlValue::from(ids_json_array(&interaction_ids))],
        )?
    } else {
        Vec::new()
    };

    let ai_note_ids =
        resolve_ai_note_ids(conn, "person", &person_ids, &interaction_ids, &document_ids)?;

    Ok(ResolvedScope::from_buckets(vec![
        ("person", person_ids),
        ("interaction", interaction_ids),
        ("interaction_transcript", transcript_ids),
        ("document", document_ids),
        ("task", task_ids),
        ("memory", memory_ids),
        ("extracted_fact", fact_ids),
        ("project", project_ids),
        ("ai_note", ai_note_ids),
    ]))
}

/// Pre-resolve `--project` into exact matching record IDs per record type.
fn resolve_project_scope(conn: &Connection, project_raw: &str) -> Result<ResolvedScope, CliError> {
    let project_ids = resolve_project_ids_for_filter(conn, project_raw)?;
    if project_ids.is_empty() {
        return Ok(ResolvedScope {
            by_type: Vec::new(),
        });
    }
    let pj = ids_json_array(&project_ids);
    let interaction_ids = collect_string_column(
        conn,
        "SELECT DISTINCT interaction_id FROM project_interactions
         WHERE project_id IN (SELECT value FROM json_each(?1))",
        vec![SqlValue::from(pj.clone())],
    )?;
    let transcript_ids = if !interaction_ids.is_empty() {
        collect_string_column(
            conn,
            "SELECT id FROM interaction_transcripts
             WHERE interaction_id IN (SELECT value FROM json_each(?1))",
            vec![SqlValue::from(ids_json_array(&interaction_ids))],
        )?
    } else {
        Vec::new()
    };
    let document_ids = collect_string_column(
        conn,
        "SELECT DISTINCT document_id FROM project_documents
         WHERE project_id IN (SELECT value FROM json_each(?1))",
        vec![SqlValue::from(pj.clone())],
    )?;
    let task_ids = collect_string_column(
        conn,
        "SELECT id FROM tasks
         WHERE project_id IN (SELECT value FROM json_each(?1))",
        vec![SqlValue::from(pj.clone())],
    )?;
    let memory_ids = collect_string_column(
        conn,
        "SELECT DISTINCT memory_id FROM memory_links
         WHERE record_type = 'project'
           AND record_id IN (SELECT value FROM json_each(?1))",
        vec![SqlValue::from(pj.clone())],
    )?;
    let fact_ids = collect_string_column(
        conn,
        "SELECT id FROM extracted_facts
         WHERE subject_type = 'project'
           AND subject_id IN (SELECT value FROM json_each(?1))",
        vec![SqlValue::from(pj)],
    )?;
    let ai_note_ids = resolve_ai_note_ids(
        conn,
        "project",
        &project_ids,
        &interaction_ids,
        &document_ids,
    )?;

    Ok(ResolvedScope::from_buckets(vec![
        ("project", project_ids),
        ("interaction", interaction_ids),
        ("interaction_transcript", transcript_ids),
        ("document", document_ids),
        ("task", task_ids),
        ("memory", memory_ids),
        ("extracted_fact", fact_ids),
        ("ai_note", ai_note_ids),
    ]))
}

fn resolve_ai_note_ids(
    conn: &Connection,
    subject_type: &str,
    subject_ids: &[String],
    interaction_ids: &[String],
    document_ids: &[String],
) -> Result<Vec<String>, CliError> {
    let mut parts = Vec::new();
    let mut params = Vec::new();
    if !subject_ids.is_empty() {
        parts.push("(subject_type = ? AND subject_id IN (SELECT value FROM json_each(?)))");
        params.push(SqlValue::from(subject_type.to_string()));
        params.push(SqlValue::from(ids_json_array(subject_ids)));
    }
    if !interaction_ids.is_empty() {
        parts.push("interaction_id IN (SELECT value FROM json_each(?))");
        params.push(SqlValue::from(ids_json_array(interaction_ids)));
    }
    if !document_ids.is_empty() {
        parts.push("document_id IN (SELECT value FROM json_each(?))");
        params.push(SqlValue::from(ids_json_array(document_ids)));
    }
    if parts.is_empty() {
        return Ok(Vec::new());
    }
    let sql = format!("SELECT id FROM ai_notes WHERE {}", parts.join(" OR "));
    collect_string_column(conn, &sql, params)
}

fn retrieval_filter(
    conn: &Connection,
    args: &RetrieveArgs<'_>,
) -> Result<RetrievalFilter, CliError> {
    let mut clauses = Vec::new();
    let mut params = Vec::new();
    let mut record_types = Vec::new();
    let mut has_unpushed_filter = false;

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
        has_unpushed_filter = true;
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

    let mut scope: Option<ResolvedScope> = None;
    if let Some(person_raw) = args.person.map(str::trim).filter(|s| !s.is_empty()) {
        scope = Some(resolve_person_scope(conn, person_raw)?);
    }
    if let Some(project_raw) = args.project.map(str::trim).filter(|s| !s.is_empty()) {
        let project_scope = resolve_project_scope(conn, project_raw)?;
        scope = Some(match scope {
            Some(existing) => existing.intersect(project_scope),
            None => project_scope,
        });
    }
    if let Some(resolved) = scope.take() {
        let narrowed = resolved.filter_record_types(&record_types);
        let (scope_sql, scope_params) = narrowed.to_sql_clause("cc");
        clauses.push(scope_sql);
        params.extend(scope_params);
        scope = Some(narrowed);
    }

    if let Some(after) = args.after {
        has_unpushed_filter = true;
        clauses.push(format!("{CHUNK_RECORD_DATE} >= ?"));
        params.push(SqlValue::from(after.to_string()));
    }

    if let Some(before) = args.before {
        has_unpushed_filter = true;
        clauses.push(format!("{CHUNK_RECORD_DATE} <= ?"));
        params.push(SqlValue::from(inclusive_upper_bound(before)));
    }

    let is_impossible = scope.as_ref().is_some_and(ResolvedScope::is_empty);
    let sql = if clauses.is_empty() {
        String::new()
    } else {
        format!(" AND {}", clauses.join(" AND "))
    };
    Ok(RetrievalFilter {
        sql,
        params,
        record_types,
        scope,
        has_unpushed_filter,
        is_impossible,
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
/// `brain mcp` server) to avoid cold-loading the embedding model per call, or `None` to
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
        && (embedder.is_some() || brain_embed::supported())
        && has_embeddings(conn).unwrap_or(false);

    if should_try_semantic {
        let query_vector = match embedder {
            Some(warm) => warm.embed_query(query),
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

fn cosine_distance_f32_le(query: &[f32], blob: &[u8]) -> Option<f64> {
    let (chunks, remainder) = blob.as_chunks::<4>();
    if !remainder.is_empty() || chunks.len() != query.len() {
        return None;
    }
    let mut dot = 0.0_f64;
    let mut norm_q = 0.0_f64;
    let mut norm_v = 0.0_f64;
    for (&q, &chunk) in query.iter().zip(chunks) {
        let v = f32::from_le_bytes(chunk) as f64;
        let q = q as f64;
        dot += q * v;
        norm_q += q * q;
        norm_v += v * v;
    }
    let denom = norm_q.sqrt() * norm_v.sqrt();
    if denom == 0.0 {
        return Some(1.0);
    }
    Some((1.0 - (dot / denom)).clamp(0.0, 2.0))
}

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
                score: 0.0,
                lexical_score: 0.0,
            },
        ))
    })?;

    let mut scored: Vec<(f64, RetrievedChunkRow)> = Vec::new();
    for row in rows {
        let (blob, mut hit) = row?;
        let Some(distance) = cosine_distance_f32_le(query_vector, &blob) else {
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

fn retrieve_semantic(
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
    // If an unpushed selective filter (e.g. `--kind`, `--after`, `--before`)
    // discarded candidates inside the tight inner CTE cap, run a direct
    // filtered pass so valid matches ranked past `cte_limit` are never lost.
    if spec.sort != "recency" && spec.filter.has_unpushed_filter && rows.len() < spec.desired_min {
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

fn retrieve_browse(
    conn: &Connection,
    _query: &str,
    filter: &RetrievalFilter,
    limit: usize,
) -> Result<Vec<RetrievedChunkRow>, CliError> {
    if limit == 0 || filter.is_impossible {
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

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use brain_embed::{
        apply_chunks, EmbedError, EmbeddedChunk, TextEmbedder, MODEL_ID, VECTOR_DIM,
    };
    use rusqlite::{params, Connection};

    use super::{
        fuse_rrf, normalized_evidence_text, retrieve_outcome, RetrieveArgs, RetrievedChunkRow,
    };

    struct FixedQueryEmbedder {
        vector: Result<Vec<f32>, String>,
    }

    impl TextEmbedder for FixedQueryEmbedder {
        fn embed_document(&mut self, _text: &str) -> Result<Vec<f32>, EmbedError> {
            Err(EmbedError::Model(
                "retrieve must call embed_query, not embed_document".into(),
            ))
        }

        fn embed_query(&mut self, _text: &str) -> Result<Vec<f32>, EmbedError> {
            match &self.vector {
                Ok(vec) => Ok(vec.clone()),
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

        // Hybrid (lexical + semantic exact scoped) filtered by --person "Alice Wyatt"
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

        // Nonexistent person short-circuits cleanly to 0 hits.
        let missing = retrieve_outcome(
            &conn,
            RetrieveArgs {
                query: Some("Google Docs"),
                person: Some("Definitely Nobody"),
                sort: "relevance",
                limit: 5,
                ..Default::default()
            },
            None::<&mut FixedQueryEmbedder>,
            false,
        )
        .unwrap();
        assert!(missing.hits.is_empty());
    }

    #[test]
    fn scoped_exact_semantic_scores_unpromoted_participant_and_combined_person_project() {
        let conn = brain_schema::open_in_memory().unwrap();
        conn.execute(
            "INSERT INTO projects (id, name, status) VALUES ('pr-nz', 'New Zealand Trip', 'active')",
            [],
        )
        .unwrap();

        // Semantic-only hit for unpromoted participant Robyn inside project New Zealand Trip.
        seed_interaction_chunk(
            &conn,
            SeedInteraction {
                interaction_id: "i-robyn-nz",
                kind: "message",
                title: "WhatsApp: New Zealand",
                occurred_at: "2026-01-10T10:00:00Z",
                chunk_id: "c-robyn-nz",
                text: "Shared itinerary spreadsheet URL for Queenstown flights.",
                vector: basis(0),
            },
        );
        // Semantic hit for Robyn outside the project.
        seed_interaction_chunk(
            &conn,
            SeedInteraction {
                interaction_id: "i-robyn-other",
                kind: "message",
                title: "WhatsApp: Weekend",
                occurred_at: "2026-01-11T10:00:00Z",
                chunk_id: "c-robyn-other",
                text: "Shared restaurant reservation link.",
                vector: basis(0),
            },
        );
        // Orthogonal vector for Robyn inside the project (excluded by cosine cutoff).
        seed_interaction_chunk(
            &conn,
            SeedInteraction {
                interaction_id: "i-robyn-far",
                kind: "message",
                title: "WhatsApp: Packing",
                occurred_at: "2026-01-12T10:00:00Z",
                chunk_id: "c-robyn-far",
                text: "Rain jackets and hiking boots.",
                vector: basis(1),
            },
        );
        conn.execute(
            "INSERT INTO interaction_participants (id, interaction_id, person_id, display_name, role)
             VALUES ('ip-r1', 'i-robyn-nz', NULL, 'Robyn', 'from'),
                    ('ip-r2', 'i-robyn-other', NULL, 'Robyn', 'from'),
                    ('ip-r3', 'i-robyn-far', NULL, 'Robyn', 'from')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO project_interactions (id, project_id, interaction_id)
             VALUES ('pi-r1', 'pr-nz', 'i-robyn-nz'),
                    ('pi-r3', 'pr-nz', 'i-robyn-far')",
            [],
        )
        .unwrap();

        let mut embedder = FixedQueryEmbedder {
            vector: Ok(basis(0)),
        };

        let outcome = retrieve_outcome(
            &conn,
            RetrieveArgs {
                query: Some("Google Docs link"),
                person: Some("Robyn"),
                project: Some("New Zealand Trip"),
                sort: "relevance",
                limit: 5,
                ..Default::default()
            },
            Some(&mut embedder),
            false,
        )
        .unwrap();
        assert_eq!(outcome.mode, "hybrid");
        assert!(outcome.semantic_available);
        assert_eq!(outcome.hits.len(), 1);
        assert_eq!(outcome.hits[0].record_id, "i-robyn-nz");
    }
}
