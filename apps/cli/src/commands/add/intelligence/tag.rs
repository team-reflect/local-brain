use rusqlite::{params, Connection, OptionalExtension};
use serde_json::json;

use crate::commands::add::identity::source_id;
use crate::commands::add::text::normalize_optional;
use crate::commands::record_ref::{parse_record_ref, require_record};
use crate::error::CliError;
use crate::id::new_id;
use crate::output::print_json;

/// Inputs for `brain tag ensure`.
///
/// Tags are reusable user-facing labels that can be attached to any typed
/// record through `taggings`.
pub struct TagEnsureArgs<'a> {
    pub name: &'a str,
    pub slug: Option<&'a str>,
    pub color: Option<&'a str>,
    pub description: Option<&'a str>,
}

/// Inputs for `brain tag attach`.
///
/// `record` is a provider-neutral typed reference such as `project:<id>` or
/// `interaction:<id>`.
pub struct TagAttachArgs<'a> {
    pub tag: &'a str,
    pub record: &'a str,
    pub source_slug: Option<&'a str>,
}

pub fn ensure_tag(
    conn: &mut Connection,
    json_output: bool,
    args: TagEnsureArgs,
) -> Result<(), CliError> {
    let name = normalize_optional(Some(args.name))
        .ok_or_else(|| CliError::Runtime("--name cannot be blank".into()))?;
    let slug = normalize_optional(args.slug).unwrap_or_else(|| slugify(&name));
    let existing = conn
        .query_row(
            "SELECT id FROM tags WHERE slug = ?1 OR name = ?2 LIMIT 1",
            params![slug, name],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let id = match existing {
        Some(id) => {
            conn.execute(
                "UPDATE tags
                 SET name = ?2,
                     slug = COALESCE(?3, slug),
                     color = COALESCE(?4, color),
                     description = COALESCE(?5, description),
                     updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                 WHERE id = ?1",
                params![
                    id,
                    name,
                    slug,
                    normalize_optional(args.color),
                    normalize_optional(args.description),
                ],
            )?;
            id
        }
        None => {
            let id = new_id();
            conn.execute(
                "INSERT INTO tags (id, name, slug, color, description)
                 VALUES (?1,?2,?3,?4,?5)",
                params![
                    id,
                    name,
                    slug,
                    normalize_optional(args.color),
                    normalize_optional(args.description),
                ],
            )?;
            id
        }
    };
    if json_output {
        print_json(&json!({ "kind": "tag", "id": id, "slug": slug }))
    } else {
        println!("tag {id} ({slug})");
        Ok(())
    }
}

pub fn attach_tag(
    conn: &mut Connection,
    json_output: bool,
    args: TagAttachArgs,
) -> Result<(), CliError> {
    let (record_type, record_id) = parse_record_ref(args.record, "--record")?;
    require_record(conn, &record_type, &record_id)?;
    let tag_id = resolve_tag_id(conn, args.tag)?;
    let source_id = source_id(conn, args.source_slug)?;
    conn.execute(
        "INSERT OR IGNORE INTO taggings (id, tag_id, record_type, record_id, source_id)
         VALUES (?1,?2,?3,?4,?5)",
        params![
            new_id(),
            tag_id,
            record_type,
            record_id,
            source_id.as_deref()
        ],
    )?;
    if json_output {
        print_json(&json!({
            "kind": "tagging",
            "tagId": tag_id,
            "recordType": record_type,
            "recordId": record_id,
        }))
    } else {
        println!("tagged {record_type}:{record_id}");
        Ok(())
    }
}

fn slugify(name: &str) -> String {
    let mut slug = String::new();
    let mut last_dash = false;
    for ch in name.to_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch);
            last_dash = false;
        } else if !last_dash {
            slug.push('-');
            last_dash = true;
        }
    }
    slug.trim_matches('-').to_string()
}

fn resolve_tag_id(conn: &Connection, raw: &str) -> Result<String, CliError> {
    let tag = normalize_optional(Some(raw))
        .ok_or_else(|| CliError::Runtime("--tag cannot be blank".into()))?;
    conn.query_row(
        "SELECT id FROM tags WHERE id = ?1 OR slug = ?1 OR name = ?1 LIMIT 1",
        params![tag],
        |row| row.get::<_, String>(0),
    )
    .optional()?
    .ok_or_else(|| CliError::NotFound(format!("tag {tag} not found")))
}
