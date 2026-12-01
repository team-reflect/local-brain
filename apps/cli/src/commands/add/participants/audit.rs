//! Audit unresolved interaction participants (`brain import participants audit`).

use std::collections::{BTreeMap, BTreeSet};

use rusqlite::{params, Connection};
use serde_json::{json, Value};

use crate::commands::add::identity::source_id;
use crate::commands::add::text::normalize_name;
use crate::error::CliError;
use crate::output::print_json;

pub struct ParticipantAuditArgs<'a> {
    pub source_slug: Option<&'a str>,
    pub min_count: usize,
    pub limit: usize,
    pub fail_on_promote_candidates: bool,
}

#[derive(Default)]
pub(super) struct AuditGroup {
    pub(super) key: String,
    pub(super) handle: Option<String>,
    pub(super) display_name: Option<String>,
    pub(super) count: usize,
    pub(super) sources: BTreeSet<String>,
    pub(super) first_interaction_at: Option<String>,
    pub(super) latest_interaction_at: Option<String>,
    pub(super) sample_titles: Vec<String>,
}

const AUTOMATED_DOMAINS: &[&str] = &[
    "docusign.net",
    "stripe.com",
    "getskimmer.com",
    "joinascend.com",
];

const AUTOMATED_EXACT_LOCALS: &[&str] = &[
    "hello",
    "info",
    "alerts",
    "alert",
    "security",
    "concierge",
    "reservations",
    "statements",
    "news",
    "updates",
    "orders",
    "shipping",
    "notification",
    "notifications",
    "receipt",
    "receipts",
    "calendar",
    "calendar-notification",
    "mailer-daemon",
    "support",
    "billing",
    "noreply",
    "no-reply",
    "donotreply",
    "do-not-reply",
];

const AUTOMATED_LOCAL_SUBSTRINGS: &[&str] = &[
    "invoice",
    "do-not-reply",
    "donotreply",
    "noreply",
    "no-reply",
    "bounce",
    "daemon",
    "notifications",
    "newsletter",
    "confirm",
    "fraud",
    "servicing",
    "support",
    "billing",
    "receipt",
    "calendar",
    "automated",
    "mailer",
];

pub(super) fn recommendation(group: &AuditGroup) -> &'static str {
    let Some(handle) = group.handle.as_deref() else {
        return "review";
    };
    let lower = handle.trim().to_lowercase();
    let Some((local, domain)) = lower.split_once('@') else {
        return "review";
    };
    if matches!(domain, "g.us" | "broadcast") {
        return "skip";
    }
    if matches!(domain, "lid" | "s.whatsapp.net") {
        return "review";
    }
    if AUTOMATED_DOMAINS
        .iter()
        .any(|d| domain == *d || domain.ends_with(&format!(".{d}")))
    {
        return "skip";
    }
    let base_local = local.split('+').next().unwrap_or(local);
    let machine_local = AUTOMATED_EXACT_LOCALS.contains(&base_local)
        || AUTOMATED_LOCAL_SUBSTRINGS
            .iter()
            .any(|needle| local.contains(needle));
    if machine_local {
        "skip"
    } else {
        "promote"
    }
}

fn audit_group_json(group: &AuditGroup) -> Value {
    json!({
        "identity": group.key,
        "handle": group.handle,
        "displayName": group.display_name,
        "count": group.count,
        "sources": group.sources.iter().cloned().collect::<Vec<_>>(),
        "firstInteractionAt": group.first_interaction_at,
        "latestInteractionAt": group.latest_interaction_at,
        "sampleTitles": group.sample_titles,
        "recommendation": recommendation(group),
    })
}

pub fn audit_participants(
    conn: &Connection,
    json_output: bool,
    args: ParticipantAuditArgs,
) -> Result<(), CliError> {
    let source_id = source_id(conn, args.source_slug)?;
    let min_count = args.min_count.max(1);
    let mut stmt = conn.prepare(
        "SELECT ip.normalized_handle,
                ip.handle,
                ip.display_name,
                s.slug,
                i.title,
                COALESCE(i.occurred_at, i.created_at) AS interaction_at
         FROM interaction_participants ip
         JOIN interactions i ON i.id = ip.interaction_id
         LEFT JOIN sources s ON s.id = ip.source_id
         WHERE ip.person_id IS NULL
           AND i.archived_at IS NULL
           AND (?1 IS NULL OR ip.source_id = ?1)
         ORDER BY ip.normalized_handle, ip.display_name, interaction_at",
    )?;
    let rows = stmt.query_map(params![source_id.as_deref()], |row| {
        Ok((
            row.get::<_, Option<String>>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, Option<String>>(4)?,
            row.get::<_, Option<String>>(5)?,
        ))
    })?;

    let mut groups: BTreeMap<String, AuditGroup> = BTreeMap::new();
    for row in rows {
        let (normalized_handle, handle, display_name, source_slug, title, interaction_at) = row?;
        let key = match normalized_handle.as_deref() {
            Some(handle) if !handle.trim().is_empty() => format!("handle:{handle}"),
            _ => {
                let Some(name) = display_name
                    .as_deref()
                    .map(normalize_name)
                    .filter(|name| !name.is_empty())
                else {
                    continue;
                };
                format!("name:{name}")
            }
        };
        let group = groups.entry(key.clone()).or_insert_with(|| AuditGroup {
            key,
            handle: normalized_handle.clone().or(handle),
            display_name: display_name.clone(),
            ..AuditGroup::default()
        });
        group.count += 1;
        if group.display_name.is_none() {
            group.display_name = display_name;
        }
        if let Some(source_slug) = source_slug {
            group.sources.insert(source_slug);
        }
        if let Some(interaction_at) = interaction_at {
            if group
                .first_interaction_at
                .as_deref()
                .is_none_or(|first| interaction_at.as_str() < first)
            {
                group.first_interaction_at = Some(interaction_at.clone());
            }
            if group
                .latest_interaction_at
                .as_deref()
                .is_none_or(|latest| interaction_at.as_str() > latest)
            {
                group.latest_interaction_at = Some(interaction_at);
            }
        }
        if let Some(title) = title.filter(|title| !title.trim().is_empty()) {
            if group.sample_titles.len() < 3 && !group.sample_titles.contains(&title) {
                group.sample_titles.push(title);
            }
        }
    }

    let mut groups: Vec<AuditGroup> = groups
        .into_values()
        .filter(|group| group.count >= min_count)
        .collect();
    groups.sort_by(|a, b| {
        b.count
            .cmp(&a.count)
            .then_with(|| b.latest_interaction_at.cmp(&a.latest_interaction_at))
            .then_with(|| a.key.cmp(&b.key))
    });
    let promote_candidates = groups
        .iter()
        .filter(|group| recommendation(group) == "promote")
        .count();
    if args.fail_on_promote_candidates && promote_candidates > 0 {
        return Err(CliError::Runtime(format!(
            "{promote_candidates} participant promotion candidate(s) remain"
        )));
    }

    groups.truncate(args.limit);

    if json_output {
        print_json(&json!({
            "kind": "participant_audit",
            "source": args.source_slug,
            "minCount": min_count,
            "limit": args.limit,
            "promoteCandidates": promote_candidates,
            "participants": groups.iter().map(audit_group_json).collect::<Vec<_>>(),
        }))
    } else {
        for group in groups {
            let label = group
                .handle
                .as_deref()
                .or(group.display_name.as_deref())
                .unwrap_or(group.key.as_str());
            println!("{}\t{}\t{}", group.count, recommendation(&group), label);
        }
        Ok(())
    }
}
