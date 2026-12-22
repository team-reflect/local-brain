//! Bounded record context loading (`brain get-records` and MCP `brain_get_records`)
//! for record refs returned by `brain retrieve`.

use rusqlite::{params, params_from_iter, types::Value as SqlValue, Connection, OptionalExtension};
use serde_json::{json, Value};

use super::query::{
    record_ref, truncate_to_boundary, CHUNK_RECORD_DATE, CHUNK_RECORD_JOINS, CHUNK_RECORD_TITLE,
    CHUNK_VISIBILITY_FILTER, DEFAULT_RECORD_DETAIL_CHARS, MAX_RECORD_DETAIL_CHARS,
};
use crate::commands::record_ref::parse_record_ref;
use crate::error::CliError;
use crate::output::print_json;

/// Arguments for loading bounded record context across one or more `kind:id` refs.
#[derive(Default)]
pub struct GetRecordsArgs<'a> {
    pub records: Vec<&'a str>,
    pub chunk_ids: Vec<&'a str>,
    pub max_chars_per_record: usize,
}

/// Load bounded record context and cited chunks for the given `kind:id` refs,
/// returning `{ records, count }`. Shared by `brain get-records` and MCP
/// `brain_get_records`.
pub fn get_records_value(conn: &Connection, args: GetRecordsArgs<'_>) -> Result<Value, CliError> {
    if args.records.is_empty() {
        return Err(CliError::Runtime("provide at least one record ref".into()));
    }
    let raw_max = if args.max_chars_per_record == 0 {
        DEFAULT_RECORD_DETAIL_CHARS
    } else {
        args.max_chars_per_record
    };
    let max_chars = raw_max.clamp(1, MAX_RECORD_DETAIL_CHARS);
    let mut records = Vec::with_capacity(args.records.len());
    for raw in args.records {
        let (record_type, record_id) = parse_record_ref(raw, "record ref")?;
        records.push(record_context(
            conn,
            &record_type,
            &record_id,
            &args.chunk_ids,
            max_chars,
        )?);
    }
    Ok(json!({
        "records": records,
        "count": records.len(),
    }))
}

/// `brain get-records` — bounded context for records found by `brain retrieve`.
pub fn get_records(
    conn: &Connection,
    json: bool,
    args: GetRecordsArgs<'_>,
) -> Result<(), CliError> {
    let payload = get_records_value(conn, args)?;
    if json {
        print_json(&payload)
    } else {
        println!("{}", serde_json::to_string_pretty(&payload["records"])?);
        Ok(())
    }
}

struct RecordHeader {
    title: Option<String>,
    date: Option<String>,
}

fn record_context(
    conn: &Connection,
    record_type: &str,
    record_id: &str,
    chunk_ids: &[&str],
    max_chars: usize,
) -> Result<Value, CliError> {
    let Some(header) = record_header(conn, record_type, record_id)? else {
        return Ok(json!({
            "recordType": record_type,
            "recordId": record_id,
            "recordRef": record_ref(record_type, record_id),
            "found": false,
            "title": Value::Null,
            "date": Value::Null,
            "metadata": {},
            "chunks": [],
            "truncated": false,
        }));
    };
    let (chunks, truncated) = record_chunks(conn, record_type, record_id, chunk_ids, max_chars)?;
    Ok(json!({
        "recordType": record_type,
        "recordId": record_id,
        "recordRef": record_ref(record_type, record_id),
        "found": true,
        "title": header.title,
        "date": header.date,
        "metadata": {},
        "chunks": chunks,
        "truncated": truncated,
    }))
}

fn record_header(
    conn: &Connection,
    record_type: &str,
    record_id: &str,
) -> Result<Option<RecordHeader>, CliError> {
    // Driven by the ref, not by its chunks: a record without text (most people,
    // for example) still exists.
    let sql = format!(
        "SELECT {CHUNK_RECORD_TITLE} AS title,
                {CHUNK_RECORD_DATE} AS record_date
         FROM (SELECT ?1 AS record_type, ?2 AS record_id) cc
         {CHUNK_RECORD_JOINS}
         WHERE {CHUNK_VISIBILITY_FILTER}
         LIMIT 1"
    );
    conn.query_row(&sql, params![record_type, record_id], |row| {
        Ok(RecordHeader {
            title: row.get(0)?,
            date: row.get(1)?,
        })
    })
    .optional()
    .map_err(CliError::from)
}

fn record_chunks(
    conn: &Connection,
    record_type: &str,
    record_id: &str,
    chunk_ids: &[&str],
    max_chars: usize,
) -> Result<(Vec<Value>, bool), CliError> {
    let total: usize = conn.query_row(
        "SELECT COUNT(*) FROM content_chunks WHERE record_type = ?1 AND record_id = ?2",
        params![record_type, record_id],
        |row| row.get::<_, i64>(0),
    )? as usize;
    let mut rows = chunks_around_ids(conn, record_type, record_id, chunk_ids)?;
    // The ids may all belong to another record in the same request.
    if rows.is_empty() {
        rows = chunks_by_record(conn, record_type, record_id)?;
    }
    // Spend the budget on the cited chunks before their neighbours.
    rows.sort_by_key(|(id, index, _)| (!chunk_ids.contains(&id.as_str()), *index));
    let (mut chunks, truncated_by_budget) = fit_chunks(rows, max_chars);
    chunks.sort_by_key(|chunk| chunk["chunkIndex"].as_i64());
    let returned = chunks.len();
    Ok((chunks, truncated_by_budget || total > returned))
}

fn chunks_by_record(
    conn: &Connection,
    record_type: &str,
    record_id: &str,
) -> Result<Vec<(String, i64, String)>, CliError> {
    let mut stmt = conn.prepare(
        "SELECT id, chunk_index, text
         FROM content_chunks
         WHERE record_type = ?1 AND record_id = ?2
         ORDER BY chunk_index ASC",
    )?;
    let rows = stmt.query_map(params![record_type, record_id], |row| {
        Ok((row.get(0)?, row.get(1)?, row.get(2)?))
    })?;
    rows.collect::<Result<Vec<_>, _>>().map_err(CliError::from)
}

fn chunks_around_ids(
    conn: &Connection,
    record_type: &str,
    record_id: &str,
    chunk_ids: &[&str],
) -> Result<Vec<(String, i64, String)>, CliError> {
    if chunk_ids.is_empty() {
        return Ok(Vec::new());
    }
    let placeholders = std::iter::repeat_n("?", chunk_ids.len())
        .collect::<Vec<_>>()
        .join(", ");
    let index_sql = format!(
        "SELECT chunk_index
         FROM content_chunks
         WHERE record_type = ?
           AND record_id = ?
           AND id IN ({placeholders})"
    );
    let mut query_params = vec![
        SqlValue::from(record_type.to_string()),
        SqlValue::from(record_id.to_string()),
    ];
    query_params.extend(chunk_ids.iter().map(|id| SqlValue::from((*id).to_string())));
    let mut stmt = conn.prepare(&index_sql)?;
    let rows = stmt.query_map(params_from_iter(query_params), |row| row.get::<_, i64>(0))?;
    let mut indexes = Vec::new();
    for row in rows {
        let index = row?;
        if index > 0 {
            indexes.push(index - 1);
        }
        indexes.push(index);
        indexes.push(index + 1);
    }
    indexes.sort_unstable();
    indexes.dedup();
    if indexes.is_empty() {
        return Ok(Vec::new());
    }

    let index_placeholders = std::iter::repeat_n("?", indexes.len())
        .collect::<Vec<_>>()
        .join(", ");
    let chunk_sql = format!(
        "SELECT id, chunk_index, text
         FROM content_chunks
         WHERE record_type = ?
           AND record_id = ?
           AND chunk_index IN ({index_placeholders})
         ORDER BY chunk_index ASC"
    );
    let mut chunk_params = vec![
        SqlValue::from(record_type.to_string()),
        SqlValue::from(record_id.to_string()),
    ];
    chunk_params.extend(indexes.into_iter().map(SqlValue::from));
    let mut chunk_stmt = conn.prepare(&chunk_sql)?;
    let chunks = chunk_stmt.query_map(params_from_iter(chunk_params), |row| {
        Ok((row.get(0)?, row.get(1)?, row.get(2)?))
    })?;
    chunks
        .collect::<Result<Vec<_>, _>>()
        .map_err(CliError::from)
}

fn fit_chunks(rows: Vec<(String, i64, String)>, max_chars: usize) -> (Vec<Value>, bool) {
    let mut remaining = max_chars;
    let mut chunks = Vec::new();
    for (chunk_id, chunk_index, text) in rows {
        if remaining == 0 {
            return (chunks, true);
        }
        let text_chars = text.chars().count();
        let truncated = text_chars > remaining;
        let fitted = if truncated {
            truncate_to_boundary(&text, remaining).to_string()
        } else {
            text
        };
        let used = fitted.chars().count();
        chunks.push(json!({
            "chunkId": chunk_id,
            "chunkIndex": chunk_index,
            "text": fitted,
        }));
        if truncated {
            return (chunks, true);
        }
        remaining = remaining.saturating_sub(used);
    }
    (chunks, false)
}
