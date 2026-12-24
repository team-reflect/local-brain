use std::collections::{HashMap, HashSet};

use rusqlite::{params, params_from_iter, types::Value as SqlValue, Connection};

use super::RetrieveArgs;
use crate::commands::read::query::{
    chunk_record_day_sql, find_id, is_retrievable_record_type, placeholders,
};
use crate::commands::{inclusive_upper_bound, to_like_pattern_lower, utc_timestamp_arg};
use crate::error::CliError;

/// Pre-resolved `(record_type -> record_ids)` candidate scope built once per
/// `--person` and/or `--project` filter so queries never evaluate correlated
/// `EXISTS` scans over unindexed join tables per row.
#[derive(Clone, Debug)]
pub(super) struct ResolvedScope {
    by_type: Vec<(&'static str, Vec<String>)>,
}

impl ResolvedScope {
    pub(super) fn is_empty(&self) -> bool {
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
    pub(super) fn to_sql_clause(&self, cc_alias: &str) -> (String, Vec<SqlValue>) {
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

pub(super) struct RetrievalFilter {
    pub(super) sql: String,
    pub(super) params: Vec<SqlValue>,
    pub(super) record_types: Vec<String>,
    pub(super) scope: Option<ResolvedScope>,
    /// True when filters exist that cannot be pushed into the `fts_hits` CTE
    /// (`--kind`, `--after`, `--before`).
    pub(super) has_unpushed_filter: bool,
    /// True when the resolved scope is provably empty (0 possible hits).
    pub(super) is_impossible: bool,
}

impl RetrievalFilter {
    /// The record-type and scope predicates over `content_chunks` (as `cc_alias`)
    /// that can run inside an inner CTE, with their parameters in clause order.
    pub(super) fn pushdown_clauses(&self, cc_alias: &str) -> (Vec<String>, Vec<SqlValue>) {
        let mut clauses = Vec::new();
        let mut params = Vec::new();
        if !self.record_types.is_empty() {
            let type_placeholders = placeholders(self.record_types.len());
            clauses.push(format!("{cc_alias}.record_type IN ({type_placeholders})"));
            params.extend(self.record_types.iter().cloned().map(SqlValue::from));
        }
        if let Some(scope) = self.scope.as_ref() {
            let (scope_sql, scope_params) = scope.to_sql_clause(cc_alias);
            clauses.push(scope_sql);
            params.extend(scope_params);
        }
        (clauses, params)
    }
}

fn ids_json_array(ids: &[String]) -> String {
    serde_json::to_string(ids).unwrap_or_else(|_| "[]".to_string())
}

fn resolve_person_ids_for_filter(conn: &Connection, raw: &str) -> Result<Vec<String>, CliError> {
    let key = raw.trim();
    if key.is_empty() {
        return Ok(Vec::new());
    }
    // 1. Exact ID match
    if let Some(id) = find_id(
        conn,
        "SELECT id FROM people WHERE id = ?1 AND archived_at IS NULL LIMIT 1",
        key,
    )? {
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
    if let Some(id) = find_id(
        conn,
        "SELECT id FROM projects WHERE id = ?1 AND archived_at IS NULL LIMIT 1",
        key,
    )? {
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

pub(super) fn retrieval_filter(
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
        let type_placeholders = placeholders(args.record_types.len());
        clauses.push(format!("cc.record_type IN ({type_placeholders})"));
        params.extend(
            args.record_types
                .iter()
                .map(|record_type| SqlValue::from((*record_type).to_string())),
        );
    }

    if !args.kinds.is_empty() {
        has_unpushed_filter = true;
        let kind_placeholders = placeholders(args.kinds.len());
        clauses.push(format!(
            "(i.kind IN ({kind_placeholders}) OR transcript_interaction.kind IN ({kind_placeholders}))"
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
        clauses.push(format!("{} >= julianday(?)", chunk_record_day_sql()));
        params.push(SqlValue::from(utc_timestamp_arg(conn, "after", after)?));
    }

    if let Some(before) = args.before {
        has_unpushed_filter = true;
        clauses.push(format!("{} <= julianday(?)", chunk_record_day_sql()));
        params.push(SqlValue::from(utc_timestamp_arg(
            conn,
            "before",
            &inclusive_upper_bound(before.trim()),
        )?));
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
