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

/// Create a tag or refresh the one it names. With a name alone, only a tag spelled
/// the same way (ignoring case and separators) is that tag; one that merely
/// shares the derived slug is unrelated, and the new tag gets a numbered slug.
/// An explicit `--slug` identifies the tag, so it can be used to rename it.
pub fn ensure_tag(
    conn: &mut Connection,
    json_output: bool,
    args: TagEnsureArgs,
) -> Result<(), CliError> {
    let name = normalize_optional(Some(args.name))
        .ok_or_else(|| CliError::Runtime("--name cannot be blank".into()))?;
    let explicit_slug = normalize_optional(args.slug);
    let tx = conn.transaction()?;
    let tags = load_tags(&tx)?;
    let by_name = tags.iter().find(|tag| tag.name == name);
    let by_slug = explicit_slug
        .as_deref()
        .and_then(|slug| tags.iter().find(|tag| tag.slug.as_deref() == Some(slug)));
    let existing = match (by_name, by_slug) {
        (Some(named), Some(slugged)) if named.id != slugged.id => {
            return Err(CliError::Runtime(format!(
                "tag slug '{}' already belongs to tag '{}', and tag '{name}' also exists",
                explicit_slug.as_deref().unwrap_or_default(),
                slugged.name
            )));
        }
        (Some(tag), _) | (None, Some(tag)) => Some(tag),
        (None, None) if explicit_slug.is_none() => {
            let key = spelling_key(&name);
            tags.iter().find(|tag| spelling_key(&tag.name) == key)
        }
        (None, None) => None,
    };
    let slug = explicit_slug
        .or_else(|| existing.and_then(|tag| normalize_optional(tag.slug.as_deref())))
        .unwrap_or_else(|| unused_slug(&tags, &name));
    let id = match existing {
        Some(tag) => {
            tx.execute(
                "UPDATE tags
                 SET name = ?2,
                     slug = ?3,
                     color = COALESCE(?4, color),
                     description = COALESCE(?5, description),
                     updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                 WHERE id = ?1",
                params![
                    tag.id,
                    name,
                    slug,
                    normalize_optional(args.color),
                    normalize_optional(args.description),
                ],
            )?;
            tag.id.clone()
        }
        None => {
            let id = new_id();
            tx.execute(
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
    tx.commit()?;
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

struct TagRow {
    id: String,
    name: String,
    slug: Option<String>,
}

fn load_tags(conn: &Connection) -> Result<Vec<TagRow>, CliError> {
    let mut stmt = conn.prepare("SELECT id, name, slug FROM tags ORDER BY created_at, id")?;
    let rows = stmt.query_map([], |row| {
        Ok(TagRow {
            id: row.get(0)?,
            name: row.get(1)?,
            slug: row.get(2)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// Fold a tag name so "Friend CRM", "friend-crm", and "friend_crm" compare equal.
/// Only word separators and punctuation fold away; symbols carry meaning ("C++" is
/// not "C#").
fn spelling_key(name: &str) -> String {
    let lower = name.to_lowercase();
    let key = lower
        .split(|ch: char| ch.is_whitespace() || "-_.,;:!?'\"()[]{}/\\|&@".contains(ch))
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    // A name of punctuation alone matches only itself.
    if key.is_empty() {
        lower
    } else {
        key
    }
}

/// Letters and digits of any script, lowercased and joined by single dashes. Empty
/// when the name has none.
fn slugify(name: &str) -> String {
    name.to_lowercase()
        .split(|ch: char| !ch.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join("-")
}

/// The slug derived from `name`, numbered when another tag already holds it.
fn unused_slug(tags: &[TagRow], name: &str) -> String {
    let base = Some(slugify(name))
        .filter(|slug| !slug.is_empty())
        .unwrap_or_else(|| "tag".to_string());
    let mut slug = base.clone();
    let mut suffix = 2;
    while tags
        .iter()
        .any(|tag| tag.slug.as_deref() == Some(slug.as_str()))
    {
        slug = format!("{base}-{suffix}");
        suffix += 1;
    }
    slug
}

fn resolve_tag_id(conn: &Connection, raw: &str) -> Result<String, CliError> {
    let tag = normalize_optional(Some(raw))
        .ok_or_else(|| CliError::Runtime("--tag cannot be blank".into()))?;
    conn.query_row(
        "SELECT id FROM tags WHERE id = ?1 OR slug = ?1 OR name = ?1
         ORDER BY id = ?1 DESC, name = ?1 DESC
         LIMIT 1",
        params![tag],
        |row| row.get::<_, String>(0),
    )
    .optional()?
    .ok_or_else(|| CliError::NotFound(format!("tag {tag} not found")))
}
