use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::commands::add::identity::{insert_record_provenance, RecordProvenanceWrite};
use crate::commands::add::links::{
    delete_record_chunks_and_vectors, insert_chunks, replace_chunks,
};
use crate::commands::add::text::normalize_optional;
use crate::commands::{now_iso, today};
use crate::error::CliError;
use crate::id::new_id;
use crate::output::print_json;
use crate::text::normalize_text;

/// Inputs for `brain brief set`.
pub struct SetBriefArgs<'a> {
    pub date: Option<&'a str>,
    pub title: Option<&'a str>,
    pub content: String,
    pub model: Option<&'a str>,
}

fn validate_brief_date(raw: &str) -> Result<String, CliError> {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    let valid = bytes.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes[..4].iter().all(u8::is_ascii_digit)
        && bytes[5..7].iter().all(u8::is_ascii_digit)
        && bytes[8..10].iter().all(u8::is_ascii_digit);
    if !valid {
        return Err(CliError::Runtime(format!(
            "invalid --date '{raw}' (expected YYYY-MM-DD)"
        )));
    }
    Ok(trimmed.to_string())
}

fn extract_brief_date(
    subject_id: Option<&str>,
    title: Option<&str>,
    generated_at: Option<&str>,
) -> Option<String> {
    if let Some(id) = subject_id {
        if validate_brief_date(id).is_ok() {
            return Some(id.trim().to_string());
        }
    }
    if let Some(t) = title {
        if let Some(rest) = t.strip_prefix("Daily brief - ") {
            if validate_brief_date(rest).is_ok() {
                return Some(rest.trim().to_string());
            }
        }
    }
    generated_at.and_then(|ts| {
        if ts.chars().count() < 10 {
            return None;
        }
        Some(ts.chars().take(10).collect())
    })
}

/// Fetch the latest or date-specific `daily_brief` AI note as a JSON value.
/// Shared by `brain brief get`, `report.rs`, and `mcp`.
pub fn get_daily_brief_value(
    conn: &Connection,
    date: Option<&str>,
) -> Result<Option<Value>, CliError> {
    let row = if let Some(raw_date) = date {
        let date = validate_brief_date(raw_date)?;
        let default_title = format!("Daily brief - {date}");
        conn.query_row(
            "SELECT id, subject_id, title, content, model, generated_at, updated_at
             FROM ai_notes
             WHERE kind = 'daily_brief'
               AND (
                 (subject_type = 'daily_brief' AND subject_id = ?1)
                 OR title = ?2
               )
             ORDER BY COALESCE(generated_at, created_at) DESC, created_at DESC, id DESC
             LIMIT 1",
            params![date, default_title],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, String>(6)?,
                ))
            },
        )
        .optional()?
    } else {
        conn.query_row(
            "SELECT id, subject_id, title, content, model, generated_at, updated_at
             FROM ai_notes
             WHERE kind = 'daily_brief'
             ORDER BY COALESCE(generated_at, created_at) DESC, created_at DESC, id DESC
             LIMIT 1",
            [],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                    row.get::<_, String>(6)?,
                ))
            },
        )
        .optional()?
    };

    Ok(row.map(
        |(id, subject_id, title, content, model, generated_at, updated_at)| {
            let brief_date = extract_brief_date(
                subject_id.as_deref(),
                title.as_deref(),
                generated_at.as_deref(),
            );
            json!({
                "id": id,
                "date": brief_date,
                "title": title,
                "content": content,
                "model": model,
                "generatedAt": generated_at,
                "updatedAt": updated_at,
            })
        },
    ))
}

pub fn brief_get(conn: &Connection, json_output: bool, date: Option<&str>) -> Result<(), CliError> {
    let brief = get_daily_brief_value(conn, date)?;
    if json_output {
        match brief {
            Some(mut value) => {
                if let Some(obj) = value.as_object_mut() {
                    obj.insert("found".to_string(), json!(true));
                }
                print_json(&value)
            }
            None => print_json(&json!({
                "found": false,
                "date": date,
                "brief": Value::Null,
            })),
        }
    } else {
        match brief {
            Some(value) => {
                if let Some(title) = value["title"].as_str() {
                    println!("{title}\n");
                }
                println!("{}", value["content"].as_str().unwrap_or(""));
            }
            None => println!("(no daily brief found)"),
        }
        Ok(())
    }
}

pub fn brief_set(
    conn: &mut Connection,
    json_output: bool,
    args: SetBriefArgs<'_>,
) -> Result<(), CliError> {
    let content = normalize_text(&args.content);
    if content.is_empty() {
        return Err(CliError::Runtime("a daily brief needs content".into()));
    }
    let date = match args.date {
        Some(raw) => validate_brief_date(raw)?,
        None => today(conn)?,
    };
    let default_title = format!("Daily brief - {date}");
    let title = normalize_optional(args.title).unwrap_or_else(|| default_title.clone());
    let model = normalize_optional(args.model);
    let citation_label = format!("Daily brief {date}");

    let existing_ids: Vec<String> = {
        let mut stmt = conn.prepare(
            "SELECT id
             FROM ai_notes
             WHERE kind = 'daily_brief'
               AND (
                 (subject_type = 'daily_brief' AND subject_id = ?1)
                 OR title = ?2
               )
             ORDER BY COALESCE(generated_at, created_at) DESC, created_at DESC, id DESC",
        )?;
        let rows = stmt.query_map(params![&date, &default_title], |row| {
            row.get::<_, String>(0)
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };

    let tx = conn.transaction()?;
    let now = now_iso(&tx)?;
    let (id, updated, chunk_count) = if let Some(keep_id) = existing_ids.first() {
        for duplicate_id in existing_ids.iter().skip(1) {
            tx.execute(
                "DELETE FROM evidence_refs
                 WHERE (subject_type = 'ai_note' AND subject_id = ?1)
                    OR chunk_id IN (
                      SELECT id FROM content_chunks
                      WHERE record_type = 'ai_note' AND record_id = ?1
                    )",
                params![duplicate_id],
            )?;
            delete_record_chunks_and_vectors(&tx, "ai_note", duplicate_id, false)?;
            tx.execute("DELETE FROM ai_notes WHERE id = ?1", params![duplicate_id])?;
        }
        tx.execute(
            "UPDATE ai_notes
             SET subject_type = 'daily_brief',
                 subject_id = ?2,
                 title = ?3,
                 content = ?4,
                 content_format = 'markdown',
                 model = COALESCE(?5, model),
                 generated_at = ?6,
                 updated_at = ?6
             WHERE id = ?1",
            params![keep_id, &date, &title, &content, model.as_deref(), &now],
        )?;
        let count = replace_chunks(&tx, "ai_note", keep_id, &content)?;
        tx.execute(
            "UPDATE content_chunks
             SET citation_label = ?1
             WHERE record_type = 'ai_note' AND record_id = ?2",
            params![&citation_label, keep_id],
        )?;
        insert_record_provenance(
            &tx,
            RecordProvenanceWrite {
                record_type: "ai_note",
                record_id: keep_id,
                provenance_kind: "refreshed",
                source_id: None,
                original_path: None,
                original_url: None,
                model: args.model,
                prompt_fingerprint: None,
                metadata_json: None,
            },
        )?;
        (keep_id.clone(), true, count)
    } else {
        let new_note_id = new_id();
        tx.execute(
            "INSERT INTO ai_notes
               (id, kind, subject_type, subject_id, title, content, content_format, model, generated_at)
             VALUES (?1, 'daily_brief', 'daily_brief', ?2, ?3, ?4, 'markdown', ?5, ?6)",
            params![
                &new_note_id,
                &date,
                &title,
                &content,
                model.as_deref(),
                &now
            ],
        )?;
        let count = insert_chunks(&tx, "ai_note", &new_note_id, &content)?;
        tx.execute(
            "UPDATE content_chunks
             SET citation_label = ?1
             WHERE record_type = 'ai_note' AND record_id = ?2",
            params![&citation_label, &new_note_id],
        )?;
        insert_record_provenance(
            &tx,
            RecordProvenanceWrite {
                record_type: "ai_note",
                record_id: &new_note_id,
                provenance_kind: "generated",
                source_id: None,
                original_path: None,
                original_url: None,
                model: args.model,
                prompt_fingerprint: None,
                metadata_json: None,
            },
        )?;
        (new_note_id, false, count)
    };
    tx.commit()?;

    if json_output {
        print_json(&json!({
            "kind": "daily_brief",
            "id": id,
            "date": date,
            "title": title,
            "generatedAt": now,
            "updated": updated,
            "chunkCount": chunk_count,
        }))
    } else {
        let verb = if updated { "updated" } else { "created" };
        println!("daily_brief {id} ({date}, {verb}, {chunk_count} chunks)");
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_brief_date_handles_multibyte_utf8_without_panicking() {
        // 4 multi-byte emoji = 16 bytes, < 10 chars; previously panicked on ts[..10].
        assert_eq!(extract_brief_date(None, None, Some("🎉🎉🎉🎉")), None);
        // 10+ chars where byte 10 falls mid-codepoint; must slice on char boundary.
        assert_eq!(
            extract_brief_date(None, None, Some("2026-04-2🎉extra")),
            Some("2026-04-2🎉".to_string())
        );
        // Normal ISO timestamp still extracts YYYY-MM-DD.
        assert_eq!(
            extract_brief_date(None, None, Some("2026-04-20T08:30:00Z")),
            Some("2026-04-20".to_string())
        );
    }

    /// The provenance kinds and chunk labels recorded for one brief.
    fn brief_side_effects(conn: &Connection, id: &str) -> (Vec<String>, Vec<String>) {
        let column = |sql: &str| -> Vec<String> {
            conn.prepare(sql)
                .unwrap()
                .query_map([id], |row| row.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap()
        };
        (
            column(
                "SELECT provenance_kind || ':' || COALESCE(model, '') FROM record_provenance
                 WHERE record_type = 'ai_note' AND record_id = ?1 ORDER BY rowid",
            ),
            column(
                "SELECT citation_label FROM content_chunks
                 WHERE record_type = 'ai_note' AND record_id = ?1",
            ),
        )
    }

    #[test]
    fn brief_set_labels_chunks_records_provenance_and_collapses_duplicates() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        let set = |conn: &mut Connection, content: &str, model: Option<&str>| {
            brief_set(
                conn,
                true,
                SetBriefArgs {
                    date: Some("2026-06-21"),
                    title: None,
                    content: content.to_string(),
                    model,
                },
            )
            .unwrap();
        };
        set(&mut conn, "First", Some("agent-v1"));
        let id: String = conn
            .query_row("SELECT id FROM ai_notes", [], |row| row.get(0))
            .unwrap();
        assert_eq!(
            brief_side_effects(&conn, &id),
            (
                vec!["generated:agent-v1".to_string()],
                vec!["Daily brief 2026-06-21".to_string()]
            )
        );

        // An older note with the default title counts as the same day's brief.
        conn.execute_batch(
            "INSERT INTO ai_notes (id, kind, subject_type, subject_id, title, content, generated_at)
             VALUES ('older', 'daily_brief', 'person', 'p', 'Daily brief - 2026-06-21', 'Old',
                     '2026-01-01T00:00:00.000Z');
             INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text)
             VALUES ('old-chunk', 'ai_note', 'older', 0, 'Old');
             INSERT INTO evidence_refs (id, subject_type, subject_id, chunk_id)
             VALUES ('old-ref', 'ai_note', 'older', 'old-chunk');",
        )
        .unwrap();
        set(&mut conn, "Second", None);
        assert_eq!(
            brief_side_effects(&conn, &id),
            (
                vec!["generated:agent-v1".to_string(), "refreshed:".to_string()],
                vec!["Daily brief 2026-06-21".to_string()]
            )
        );
        let leftovers: i64 = conn
            .query_row(
                "SELECT (SELECT COUNT(*) FROM ai_notes WHERE id = 'older')
                      + (SELECT COUNT(*) FROM content_chunks WHERE record_id = 'older')
                      + (SELECT COUNT(*) FROM evidence_refs WHERE subject_id = 'older')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(leftovers, 0);

        let dated = get_daily_brief_value(&conn, Some("2026-06-21"))
            .unwrap()
            .unwrap();
        assert_eq!(get_daily_brief_value(&conn, None).unwrap().unwrap(), dated);
        assert_eq!(dated["id"], id);
        assert_eq!(dated["date"], "2026-06-21");
        assert_eq!(dated["content"], "Second");
        assert_eq!(dated["model"], "agent-v1");
    }
}
