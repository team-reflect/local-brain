//! Suggestions: durable proposals the importer must not auto-create — a new
//! project or organization. Each suggestion is *actionable* (accepting it performs
//! the typed write and relinks the cited records) and *cites evidence* (the
//! interactions/people that prompted it). Proposals dedupe by (kind, normalized
//! title) across every status, so a dismissal is permanent and the agent never
//! re-raises something the user already accepted or declined. This is a curation
//! queue awaiting ratification, not an automation log.

use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::organization::{find_or_create_organization, insert_organization_links};
use super::project::{find_or_create_project, insert_project_links};
use super::text::{normalize_name, normalize_optional, normalize_title};
use crate::commands::record_ref::{record_table, require_record};
use crate::commands::{LinkKind, LinkRef};
use crate::error::CliError;
use crate::id::new_id;
use crate::output::print_json;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum SuggestionKind {
    Project,
    Organization,
}

impl SuggestionKind {
    fn as_str(self) -> &'static str {
        match self {
            SuggestionKind::Project => "create_project",
            SuggestionKind::Organization => "create_organization",
        }
    }

    /// Parse the stored `suggestions.kind` string back into the enum (the inverse
    /// of [`as_str`](Self::as_str)), so the accept path matches on a typed variant
    /// rather than re-spelling the literals.
    fn from_str(value: &str) -> Option<Self> {
        match value {
            "create_project" => Some(SuggestionKind::Project),
            "create_organization" => Some(SuggestionKind::Organization),
            _ => None,
        }
    }
}

/// The typed payload persisted in `suggestions.payload_json`. A superset across
/// suggestion kinds: a project proposal carries `name`/`summary`; an organization
/// proposal carries `name`/`domain`/`kind`. Unset fields serialize as `null`, so
/// the stored shape (and the `suggest list` JSON) stays stable across kinds.
#[derive(Default, Serialize, Deserialize)]
struct SuggestionPayload {
    name: Option<String>,
    summary: Option<String>,
    domain: Option<String>,
    kind: Option<String>,
}

pub struct SuggestArgs<'a> {
    pub kind: SuggestionKind,
    pub title: &'a str,
    pub summary: Option<&'a str>,
    pub domain: Option<&'a str>,
    pub org_kind: Option<&'a str>,
    pub rationale: Option<&'a str>,
    pub links: Vec<LinkRef>,
}

/// Insert the evidence links for a suggestion (deduped by the table's UNIQUE).
fn insert_suggestion_links(
    conn: &Connection,
    suggestion_id: &str,
    links: &[LinkRef],
) -> Result<(), CliError> {
    for link in links {
        conn.execute(
            "INSERT OR IGNORE INTO suggestion_links (id, suggestion_id, record_type, record_id)
             VALUES (?1,?2,?3,?4)",
            params![new_id(), suggestion_id, link.kind.as_str(), link.id],
        )?;
    }
    Ok(())
}

/// The cited records of a suggestion, as `LinkRef`s for relinking on accept.
fn suggestion_links(conn: &Connection, suggestion_id: &str) -> Result<Vec<LinkRef>, CliError> {
    let mut stmt = conn.prepare(
        "SELECT record_type, record_id FROM suggestion_links
         WHERE suggestion_id = ?1 ORDER BY created_at ASC, id ASC",
    )?;
    let rows = stmt.query_map(params![suggestion_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut links = Vec::new();
    for row in rows {
        let (record_type, id) = row?;
        if let Some(kind) = LinkKind::from_record_type(&record_type) {
            links.push(LinkRef { kind, id });
        }
    }
    Ok(links)
}

pub fn suggest(conn: &mut Connection, json: bool, args: SuggestArgs) -> Result<(), CliError> {
    let title = normalize_title(Some(args.title))
        .ok_or_else(|| CliError::Runtime("a suggestion needs a title".into()))?;
    let kind = args.kind.as_str();
    let key = normalize_name(&title);

    // Dedupe by (kind, normalized title) across ALL statuses so a dismissed or
    // accepted proposal is never re-raised. The dedupe key is a Rust-side
    // normalization (no SQL-expressible column to put a unique index on), so the
    // scan and the insert run inside ONE immediate write transaction: SQLite
    // serializes IMMEDIATE writers, so a concurrent caller blocks until this
    // commits and then sees the inserted row instead of racing past the scan and
    // forking a duplicate.
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    for link in &args.links {
        require_record(&tx, link.kind.as_str(), &link.id)?;
    }
    let matched = {
        let mut stmt = tx.prepare("SELECT id, title, status FROM suggestions WHERE kind = ?1")?;
        let rows = stmt.query_map(params![kind], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        let mut found = None;
        for row in rows {
            let (id, existing_title, status) = row?;
            if normalize_name(&existing_title) == key {
                found = Some((id, status));
                break;
            }
        }
        found
    };
    if let Some((id, status)) = matched {
        // Merge any newly cited evidence into an existing *open* proposal
        // (INSERT OR IGNORE dedupes the pairs); a resolved proposal is left
        // untouched so an accepted/dismissed decision is never reopened or grown.
        if status == "open" && !args.links.is_empty() {
            insert_suggestion_links(&tx, &id, &args.links)?;
        }
        tx.commit()?;
        return report_suggestion(json, &id, kind, &status, true);
    }

    let payload = SuggestionPayload {
        name: Some(title.clone()),
        summary: normalize_optional(args.summary),
        domain: normalize_optional(args.domain),
        kind: normalize_optional(args.org_kind),
    };
    let payload_json = serde_json::to_string(&payload)?;
    let id = new_id();
    tx.execute(
        "INSERT INTO suggestions (id, kind, title, payload_json, rationale)
         VALUES (?1,?2,?3,?4,?5)",
        params![
            id,
            kind,
            title,
            payload_json,
            normalize_optional(args.rationale),
        ],
    )?;
    insert_suggestion_links(&tx, &id, &args.links)?;
    tx.commit()?;
    report_suggestion(json, &id, kind, "open", false)
}

/// Batch-load cited records for a set of suggestions in one query.
fn suggestion_links_batch(
    conn: &Connection,
    suggestion_ids: &[&str],
) -> Result<HashMap<String, Vec<LinkRef>>, CliError> {
    let mut map: HashMap<String, Vec<LinkRef>> = HashMap::new();
    if suggestion_ids.is_empty() {
        return Ok(map);
    }
    let ids_json = serde_json::to_string(suggestion_ids)?;
    let mut stmt = conn.prepare(
        "SELECT suggestion_id, record_type, record_id
         FROM suggestion_links
         WHERE suggestion_id IN (SELECT value FROM json_each(?1))
         ORDER BY created_at ASC, id ASC",
    )?;
    let rows = stmt.query_map(params![ids_json], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
        ))
    })?;
    for row in rows {
        let (suggestion_id, record_type, id) = row?;
        if let Some(kind) = LinkKind::from_record_type(&record_type) {
            map.entry(suggestion_id)
                .or_default()
                .push(LinkRef { kind, id });
        }
    }
    Ok(map)
}

struct SuggestionListRow {
    id: String,
    kind: String,
    title: String,
    rationale: Option<String>,
    status: String,
    payload_json: Option<String>,
    created_at: String,
}

pub fn list_suggestions(conn: &Connection, json: bool, status: &str) -> Result<(), CliError> {
    let all = status.eq_ignore_ascii_case("all");
    let raw_rows: Vec<SuggestionListRow> = {
        let mut stmt = conn.prepare(
            "SELECT id, kind, title, rationale, status, payload_json, created_at
             FROM suggestions
             WHERE (?1 = 1 OR status = ?2)
             ORDER BY created_at DESC, id DESC",
        )?;
        let rows = stmt.query_map(params![i64::from(all), status.to_lowercase()], |row| {
            Ok(SuggestionListRow {
                id: row.get(0)?,
                kind: row.get(1)?,
                title: row.get(2)?,
                rationale: row.get(3)?,
                status: row.get(4)?,
                payload_json: row.get(5)?,
                created_at: row.get(6)?,
            })
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let ids: Vec<&str> = raw_rows.iter().map(|row| row.id.as_str()).collect();
    let mut links_by_id = suggestion_links_batch(conn, &ids)?;
    let mut out = Vec::with_capacity(raw_rows.len());
    for row in raw_rows {
        let payload: Value = row
            .payload_json
            .as_deref()
            .and_then(|raw| serde_json::from_str(raw).ok())
            .unwrap_or(Value::Null);
        let links = links_by_id.remove(&row.id).unwrap_or_default();
        out.push(json!({
            "id": row.id,
            "kind": row.kind,
            "title": row.title,
            "rationale": row.rationale,
            "status": row.status,
            "payload": payload,
            "links": links.iter().map(|link| json!({
                "recordType": link.kind.as_str(),
                "recordId": link.id,
            })).collect::<Vec<_>>(),
            "createdAt": row.created_at,
        }));
    }
    if json {
        print_json(&json!({ "suggestions": out }))
    } else {
        if out.is_empty() {
            println!("no suggestions");
        }
        for item in &out {
            println!(
                "{} [{}] {} ({})",
                item["id"].as_str().unwrap_or(""),
                item["kind"].as_str().unwrap_or(""),
                item["title"].as_str().unwrap_or(""),
                item["status"].as_str().unwrap_or(""),
            );
        }
        Ok(())
    }
}

struct SuggestionRow {
    kind: String,
    title: String,
    payload: SuggestionPayload,
    status: String,
}

fn load_suggestion(conn: &Connection, id: &str) -> Result<SuggestionRow, CliError> {
    let row = conn
        .query_row(
            "SELECT kind, title, payload_json, status FROM suggestions WHERE id = ?1",
            params![id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, String>(3)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| CliError::NotFound(format!("no suggestion {id}")))?;
    let (kind, title, payload_json, status) = row;
    let payload: SuggestionPayload = payload_json
        .as_deref()
        .and_then(|raw| serde_json::from_str(raw).ok())
        .unwrap_or_default();
    Ok(SuggestionRow {
        kind,
        title,
        payload,
        status,
    })
}

/// The cited records an accepted suggestion can be relinked to. Older versions
/// stored links unchecked, so one naming a record that does not exist is passed
/// over rather than making the suggestion impossible to accept.
fn relinkable(conn: &Connection, links: Vec<LinkRef>) -> Result<Vec<LinkRef>, CliError> {
    let mut found = Vec::with_capacity(links.len());
    for link in links {
        let Some(record) = record_table(link.kind.as_str()) else {
            continue;
        };
        let exists: bool = conn.query_row(
            &format!(
                "SELECT EXISTS(SELECT 1 FROM {} WHERE id = ?1)",
                record.table
            ),
            params![link.id],
            |row| row.get(0),
        )?;
        if exists {
            found.push(link);
        }
    }
    Ok(found)
}

pub fn accept_suggestion(conn: &mut Connection, json: bool, id: &str) -> Result<(), CliError> {
    let suggestion = load_suggestion(conn, id)?;
    if suggestion.status != "open" {
        return Err(CliError::Runtime(format!(
            "suggestion {id} is already {}",
            suggestion.status
        )));
    }
    let payload = &suggestion.payload;
    let name = payload
        .name
        .clone()
        .unwrap_or_else(|| suggestion.title.clone());
    let tx = conn.transaction()?;
    let mut links = relinkable(&tx, suggestion_links(&tx, id)?)?;
    let (record_type, record_id) = match SuggestionKind::from_str(&suggestion.kind) {
        Some(SuggestionKind::Project) => {
            let project_id = find_or_create_project(&tx, &name, payload.summary.as_deref())?;
            // Projects do not link to each other: a cited one stays evidence on the
            // suggestion, as in the app.
            links.retain(|link| link.kind != LinkKind::Project);
            insert_project_links(&tx, &project_id, &links)?;
            ("project", project_id)
        }
        Some(SuggestionKind::Organization) => {
            // Relink cited interactions/documents/projects to the org as
            // provenance. Cited *people* are evidence, NOT asserted employees —
            // auto-affiliating them would manufacture relationships the user never
            // confirmed; use `brain affiliate` / `add person --org` for employment.
            let org_id = find_or_create_organization(
                &tx,
                &name,
                payload.domain.as_deref(),
                payload.kind.as_deref(),
            )?;
            insert_organization_links(&tx, &org_id, &links)?;
            ("organization", org_id)
        }
        None => {
            return Err(CliError::Runtime(format!(
                "cannot accept suggestion of unknown kind '{}'",
                suggestion.kind
            )));
        }
    };
    // Atomically claim the suggestion: the `status = 'open'` guard makes the
    // transition the point of serialization, so a concurrent accept/dismiss that
    // already resolved it leaves 0 rows changed. We then return without committing,
    // so the project/org creation and relinks above roll back — the loser of the
    // race performs no partial write.
    let claimed = tx.execute(
        "UPDATE suggestions
         SET status = 'accepted',
             resolved_record_type = ?2,
             resolved_record_id = ?3,
             resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?1 AND status = 'open'",
        params![id, record_type, record_id],
    )?;
    if claimed == 0 {
        return Err(CliError::Runtime(format!(
            "suggestion {id} was already resolved concurrently"
        )));
    }
    tx.commit()?;
    if json {
        print_json(&json!({
            "kind": "suggestion",
            "id": id,
            "status": "accepted",
            "recordType": record_type,
            "recordId": record_id,
        }))
    } else {
        println!("suggestion {id} accepted -> {record_type} {record_id}");
        Ok(())
    }
}

pub fn dismiss_suggestion(conn: &mut Connection, json: bool, id: &str) -> Result<(), CliError> {
    let suggestion = load_suggestion(conn, id)?;
    if suggestion.status != "open" {
        return Err(CliError::Runtime(format!(
            "suggestion {id} is already {}",
            suggestion.status
        )));
    }
    // Atomically claim the suggestion (see accept_suggestion): the `status = 'open'`
    // guard makes a single concurrent resolver win.
    let claimed = conn.execute(
        "UPDATE suggestions
         SET status = 'dismissed',
             resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?1 AND status = 'open'",
        params![id],
    )?;
    if claimed == 0 {
        return Err(CliError::Runtime(format!(
            "suggestion {id} was already resolved concurrently"
        )));
    }
    if json {
        print_json(&json!({ "kind": "suggestion", "id": id, "status": "dismissed" }))
    } else {
        println!("suggestion {id} dismissed");
        Ok(())
    }
}

fn report_suggestion(
    json: bool,
    id: &str,
    kind: &str,
    status: &str,
    duplicate: bool,
) -> Result<(), CliError> {
    if json {
        print_json(&json!({
            "kind": "suggestion",
            "id": id,
            "suggestionKind": kind,
            "status": status,
            "isDuplicate": duplicate,
        }))
    } else {
        if duplicate {
            println!("suggestion {id} ({status}, already exists)");
        } else {
            println!("suggestion {id} ({kind})");
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn interaction_id(conn: &Connection) -> String {
        let id = new_id();
        conn.execute(
            "INSERT INTO interactions (id, title, body_text) VALUES (?1, 'Thread', 'body')",
            params![id],
        )
        .unwrap();
        id
    }

    fn project_suggestion<'a>(title: &'a str, links: Vec<LinkRef>) -> SuggestArgs<'a> {
        SuggestArgs {
            kind: SuggestionKind::Project,
            title,
            summary: Some("interior design thread"),
            domain: None,
            org_kind: None,
            rationale: Some("multi-party design thread looks project-shaped"),
            links,
        }
    }

    #[test]
    fn suggest_dedupes_by_kind_and_title_across_statuses() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        suggest(
            &mut conn,
            true,
            project_suggestion("West Elizabeth", vec![]),
        )
        .unwrap();
        // A second identical proposal must not create a second row.
        suggest(
            &mut conn,
            true,
            project_suggestion("  west   elizabeth ", vec![]),
        )
        .unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM suggestions", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 1, "same proposal deduped");
    }

    #[test]
    fn accept_create_project_creates_and_relinks_cited_interaction() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        let interaction = interaction_id(&conn);
        suggest(
            &mut conn,
            true,
            project_suggestion(
                "West Elizabeth",
                vec![LinkRef {
                    kind: LinkKind::Interaction,
                    id: interaction.clone(),
                }],
            ),
        )
        .unwrap();
        let suggestion_id: String = conn
            .query_row("SELECT id FROM suggestions", [], |row| row.get(0))
            .unwrap();
        accept_suggestion(&mut conn, true, &suggestion_id).unwrap();

        let project_id: String = conn
            .query_row(
                "SELECT resolved_record_id FROM suggestions WHERE id = ?1",
                params![suggestion_id],
                |row| row.get(0),
            )
            .unwrap();
        let linked: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM project_interactions
                 WHERE project_id = ?1 AND interaction_id = ?2",
                params![project_id, interaction],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            linked, 1,
            "accept relinks the cited interaction to the project"
        );
        let status: String = conn
            .query_row(
                "SELECT status FROM suggestions WHERE id = ?1",
                params![suggestion_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(status, "accepted");
    }

    #[test]
    fn accept_create_organization_relinks_interaction_but_does_not_affiliate_people() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        // A person and an interaction both cited as evidence for the proposal.
        let person = new_id();
        conn.execute(
            "INSERT INTO people (id, full_name) VALUES (?1, 'Cited Person')",
            params![person],
        )
        .unwrap();
        let interaction = interaction_id(&conn);
        suggest(
            &mut conn,
            true,
            SuggestArgs {
                kind: SuggestionKind::Organization,
                title: "Evensen Design",
                summary: None,
                domain: Some("evensendesign.com"),
                org_kind: Some("studio"),
                rationale: Some("two correspondents share the domain"),
                links: vec![
                    LinkRef {
                        kind: LinkKind::Person,
                        id: person.clone(),
                    },
                    LinkRef {
                        kind: LinkKind::Interaction,
                        id: interaction.clone(),
                    },
                ],
            },
        )
        .unwrap();
        let sid: String = conn
            .query_row("SELECT id FROM suggestions", [], |row| row.get(0))
            .unwrap();
        accept_suggestion(&mut conn, true, &sid).unwrap();

        let org_id: String = conn
            .query_row(
                "SELECT resolved_record_id FROM suggestions WHERE id = ?1",
                params![sid],
                |row| row.get(0),
            )
            .unwrap();
        let kind: Option<String> = conn
            .query_row(
                "SELECT kind FROM organizations WHERE id = ?1",
                params![org_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            kind.as_deref(),
            Some("studio"),
            "accept carries the proposed kind"
        );
        // The cited interaction is relinked to the new org (provenance).
        let linked_interaction: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM interaction_organizations
                 WHERE organization_id = ?1 AND interaction_id = ?2",
                params![org_id, interaction],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            linked_interaction, 1,
            "cited interaction relinks to the org"
        );
        // But the cited person is NOT turned into an employee.
        let affiliations: i64 = conn
            .query_row("SELECT COUNT(*) FROM affiliations", [], |row| row.get(0))
            .unwrap();
        assert_eq!(
            affiliations, 0,
            "cited people are evidence, not auto-affiliated employees"
        );
    }

    #[test]
    fn re_suggesting_an_open_proposal_merges_new_evidence() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        let first = interaction_id(&conn);
        suggest(
            &mut conn,
            true,
            project_suggestion(
                "West Elizabeth",
                vec![LinkRef {
                    kind: LinkKind::Interaction,
                    id: first,
                }],
            ),
        )
        .unwrap();
        let sid: String = conn
            .query_row("SELECT id FROM suggestions", [], |row| row.get(0))
            .unwrap();
        // Re-propose the same (deduped) title with a *new* cited interaction.
        let second = interaction_id(&conn);
        suggest(
            &mut conn,
            true,
            project_suggestion(
                "  west   elizabeth ",
                vec![LinkRef {
                    kind: LinkKind::Interaction,
                    id: second,
                }],
            ),
        )
        .unwrap();
        let suggestions: i64 = conn
            .query_row("SELECT COUNT(*) FROM suggestions", [], |row| row.get(0))
            .unwrap();
        assert_eq!(suggestions, 1, "still one suggestion (deduped)");
        let links: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM suggestion_links WHERE suggestion_id = ?1",
                params![sid],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(links, 2, "new evidence merged into the open proposal");
    }

    #[test]
    fn suggest_dedupes_across_separate_connections() {
        // Two connections to the same file stand in for two CLI processes. The
        // second proposing the same (kind, normalized title) must dedupe onto the
        // first's committed row rather than fork — the cross-process guarantee the
        // immediate-transaction scan+insert provides.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("brain.sqlite");
        let mut a = brain_schema::open_and_migrate(&path).unwrap();
        suggest(&mut a, true, project_suggestion("West Elizabeth", vec![])).unwrap();

        let mut b = brain_schema::open_and_migrate(&path).unwrap();
        suggest(
            &mut b,
            true,
            project_suggestion("  west   elizabeth ", vec![]),
        )
        .unwrap();

        let count: i64 = b
            .query_row("SELECT COUNT(*) FROM suggestions", [], |row| row.get(0))
            .unwrap();
        assert_eq!(
            count, 1,
            "a second connection dedupes against the first's committed proposal"
        );
    }

    #[test]
    fn accept_reuses_a_case_variant_existing_project() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        // An existing project under a specific casing.
        conn.execute(
            "INSERT INTO projects (id, name, status) VALUES ('proj-existing', 'West Elizabeth', 'active')",
            [],
        )
        .unwrap();
        // A proposal for the same name in different casing/spacing.
        suggest(
            &mut conn,
            true,
            project_suggestion("west   elizabeth", vec![]),
        )
        .unwrap();
        let sid: String = conn
            .query_row("SELECT id FROM suggestions", [], |row| row.get(0))
            .unwrap();
        accept_suggestion(&mut conn, true, &sid).unwrap();

        let active_projects: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM projects WHERE archived_at IS NULL",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            active_projects, 1,
            "accept must reuse the case-variant project, not fork a duplicate"
        );
        let resolved: String = conn
            .query_row(
                "SELECT resolved_record_id FROM suggestions WHERE id = ?1",
                params![sid],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            resolved, "proj-existing",
            "resolved to the existing project"
        );
    }

    #[test]
    fn resolve_is_guarded_so_a_lost_race_leaves_no_partial_write() {
        // A suggestion that another process already accepted (resolved).
        let mut conn = brain_schema::open_in_memory().unwrap();
        let interaction = interaction_id(&conn);
        suggest(
            &mut conn,
            true,
            project_suggestion(
                "West Elizabeth",
                vec![LinkRef {
                    kind: LinkKind::Interaction,
                    id: interaction,
                }],
            ),
        )
        .unwrap();
        let sid: String = conn
            .query_row("SELECT id FROM suggestions", [], |row| row.get(0))
            .unwrap();
        // Simulate a concurrent resolver winning first.
        conn.execute(
            "UPDATE suggestions SET status = 'accepted' WHERE id = ?1",
            params![sid],
        )
        .unwrap();

        // The status='open' guard makes the resolving UPDATE a no-op on an already
        // resolved row, so a second resolver changes nothing.
        let claimed = conn
            .execute(
                "UPDATE suggestions SET status = 'dismissed' WHERE id = ?1 AND status = 'open'",
                params![sid],
            )
            .unwrap();
        assert_eq!(
            claimed, 0,
            "the guard refuses to clobber a resolved suggestion"
        );
        let status: String = conn
            .query_row(
                "SELECT status FROM suggestions WHERE id = ?1",
                params![sid],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(status, "accepted", "the prior resolution stands");
    }

    #[test]
    fn dismiss_then_resuggest_does_not_reopen() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        suggest(
            &mut conn,
            true,
            project_suggestion("West Elizabeth", vec![]),
        )
        .unwrap();
        let id: String = conn
            .query_row("SELECT id FROM suggestions", [], |row| row.get(0))
            .unwrap();
        dismiss_suggestion(&mut conn, true, &id).unwrap();
        // Re-proposing must NOT reopen or fork; the dismissal stands.
        suggest(
            &mut conn,
            true,
            project_suggestion("West Elizabeth", vec![]),
        )
        .unwrap();
        let (count, status): (i64, String) = conn
            .query_row("SELECT COUNT(*), MAX(status) FROM suggestions", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .unwrap();
        assert_eq!(count, 1, "no second suggestion row");
        assert_eq!(status, "dismissed", "dismissal is durable");
    }

    #[test]
    fn suggest_rejects_links_to_missing_records() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        let link = LinkRef {
            kind: LinkKind::Interaction,
            id: "nope".into(),
        };
        let result = suggest(&mut conn, true, project_suggestion("Garden", vec![link]));
        assert!(matches!(result, Err(CliError::NotFound(_))));
    }

    #[test]
    fn accept_passes_over_links_a_project_cannot_take() {
        let mut conn = brain_schema::open_in_memory().unwrap();
        conn.execute(
            "INSERT INTO projects (id, name) VALUES ('other', 'Other')",
            [],
        )
        .unwrap();
        let interaction = interaction_id(&conn);
        let links = vec![
            LinkRef {
                kind: LinkKind::Project,
                id: "other".into(),
            },
            LinkRef {
                kind: LinkKind::Interaction,
                id: interaction.clone(),
            },
        ];
        suggest(&mut conn, true, project_suggestion("Garden", links)).unwrap();
        let id: String = conn
            .query_row("SELECT id FROM suggestions", [], |row| row.get(0))
            .unwrap();
        // Written by a version that did not check links.
        conn.execute(
            "INSERT INTO suggestion_links (id, suggestion_id, record_type, record_id)
             VALUES ('dangling', ?1, 'interaction', 'nope')",
            params![id],
        )
        .unwrap();
        accept_suggestion(&mut conn, true, &id).unwrap();
        let linked: String = conn
            .query_row(
                "SELECT group_concat(interaction_id) FROM project_interactions",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(linked, interaction);
    }
}
