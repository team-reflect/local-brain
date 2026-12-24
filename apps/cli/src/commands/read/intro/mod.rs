//! Warm-intro pathfinding & friend-graph pairwise tie strength (`brain intro`
//! and MCP `brain_intro_paths`).
//!
//! Uses the exact deterministic pairwise tie strength and path-scoring formula
//! shared with TypeScript `packages/core` so CLI, MCP, and desktop UI rank warm
//! intro paths identically.

mod graph;
mod paths;
mod resolve;
mod score;
#[cfg(test)]
mod tests;

use rusqlite::Connection;
use serde_json::{json, Value};

use crate::commands::ordered_pair;
use crate::error::CliError;
use crate::output::print_json;

use graph::{load_tie_graph, TieGraph};
use paths::{load_org_targets, rank_paths, RankedPath, TargetEntry};
use resolve::{resolve_target, TargetKind};

/// Defaults shared with the MCP adapter.
pub(crate) const INTRO_DEFAULT_MAX_HOPS: usize = 2;
pub(crate) const INTRO_DEFAULT_LIMIT: usize = 10;
const MAX_ALLOWED_HOPS: usize = 3;
const MAX_LIMIT: usize = 100;

pub struct IntroArgs<'a> {
    pub target: &'a str,
    pub kind: Option<&'a str>,
    pub max_hops: usize,
    pub limit: usize,
}

fn intro_paths_as_of(
    conn: &Connection,
    args: IntroArgs<'_>,
    as_of: &str,
) -> Result<Value, CliError> {
    if args.max_hops == 0 || args.max_hops > MAX_ALLOWED_HOPS {
        return Err(CliError::Runtime(format!(
            "--max-hops must be between 1 and {MAX_ALLOWED_HOPS} (got {})",
            args.max_hops
        )));
    }
    if args.limit == 0 {
        return Err(CliError::Runtime(
            "--limit must be at least 1 (got 0)".into(),
        ));
    }
    let limit = args.limit.min(MAX_LIMIT);

    let target = resolve_target(conn, args.target, args.kind)?;
    let focus_person_id = (target.kind == TargetKind::Person).then_some(target.id.as_str());
    let graph = load_tie_graph(conn, as_of, focus_person_id)?;

    let paths: Vec<Value> = match graph.self_id.as_deref() {
        Some(self_id) => {
            let targets = match target.kind {
                TargetKind::Person if target.id == self_id => Vec::new(),
                TargetKind::Person => vec![TargetEntry {
                    person_id: target.id.clone(),
                    weight: 1.0,
                    affiliation: None,
                }],
                TargetKind::Organization => {
                    load_org_targets(conn, &target.id, &target.name, &graph.people, self_id)?
                }
            };
            let best_per_target = target.kind == TargetKind::Organization;
            rank_paths(
                &graph,
                self_id,
                &targets,
                best_per_target,
                args.max_hops,
                limit,
            )
            .iter()
            .map(|path| path_json(&graph, path))
            .collect()
        }
        None => Vec::new(),
    };

    Ok(json!({
        "selfId": graph.self_id,
        "target": {
            "kind": target.kind.label(),
            "id": target.id,
            "name": target.name,
        },
        "maxHops": args.max_hops,
        "count": paths.len(),
        "paths": paths,
    }))
}

fn path_json(graph: &TieGraph, path: &RankedPath) -> Value {
    let hops: Vec<Value> = path
        .node_ids
        .windows(2)
        .map(|pair| {
            let (from_id, to_id) = (&pair[0], &pair[1]);
            let edge = &graph.edges[&ordered_pair(from_id, to_id)];
            json!({
                "fromPersonId": from_id,
                "toPersonId": to_id,
                "fromName": graph.person_name(from_id),
                "toName": graph.person_name(to_id),
                "score": edge.score,
                "strength": edge.strength,
                "summary": edge.summary,
                "explicitKinds": edge.explicit_kinds,
                "sharedInteractionCount": edge.shared_interaction_count,
                "smallGroupInteractionCount": edge.small_group_interaction_count,
                "latestInteractionId": edge.latest_interaction_id,
                "latestInteractionTitle": edge.latest_interaction_title,
                "sharedOrganizations": edge.shared_organizations,
                "sharedProjects": edge.shared_projects,
            })
        })
        .collect();

    // A path always runs from self to the target, with any connectors between.
    let target_id = &path.node_ids[path.node_ids.len() - 1];
    let connectors: Vec<Value> = path.node_ids[1..path.node_ids.len() - 1]
        .iter()
        .map(|id| graph.person_json(id))
        .collect();
    let chain_names: Vec<String> = path
        .node_ids
        .iter()
        .map(|id| graph.person_name(id))
        .collect();
    let hop_label = if path.hop_count == 1 {
        "direct".to_string()
    } else {
        format!("{} hops", path.hop_count)
    };
    let summary = format!(
        "{} ({hop_label}, score {}/100)",
        chain_names.join(" -> "),
        path.overall_score
    );
    let target_affiliation = path.target_affiliation.as_ref().map(|aff| {
        json!({
            "organizationId": aff.organization_id,
            "organizationName": aff.organization_name,
            "title": aff.title,
            "role": aff.role,
            "isCurrent": aff.is_current,
        })
    });

    json!({
        "nodeIds": path.node_ids,
        "hopCount": path.hop_count,
        "isDirect": path.hop_count == 1,
        "overallScore": path.overall_score,
        "strength": path.strength,
        "summary": summary,
        "targetPerson": graph.person_json(target_id),
        "targetAffiliation": target_affiliation,
        "connectors": connectors,
        "hops": hops,
    })
}

/// Find ranked warm-intro paths from `self` to a person or organization.
/// Shared by `brain intro` and MCP `brain_intro_paths`.
pub fn intro_paths_value(conn: &Connection, args: IntroArgs<'_>) -> Result<Value, CliError> {
    intro_paths_as_of(conn, args, "now")
}

/// `brain intro <target> [--kind person|organization] [--max-hops 2] [--limit 10]`
pub fn intro(conn: &Connection, json_output: bool, args: IntroArgs<'_>) -> Result<(), CliError> {
    let result = intro_paths_value(conn, args)?;
    if json_output {
        return print_json(&result);
    }

    let target_name = result["target"]["name"].as_str().unwrap_or("target");
    let target_kind = result["target"]["kind"].as_str().unwrap_or("person");
    let max_hops = result["maxHops"]
        .as_u64()
        .unwrap_or(INTRO_DEFAULT_MAX_HOPS as u64);
    println!("Intro paths to {target_name} ({target_kind}) [max {max_hops} hops]:");

    let paths = result["paths"].as_array().map(Vec::as_slice).unwrap_or(&[]);
    if paths.is_empty() {
        println!("No intro paths found.");
        return Ok(());
    }

    for (idx, path) in paths.iter().enumerate() {
        let score = path["overallScore"].as_i64().unwrap_or(0);
        let strength = path["strength"].as_i64().unwrap_or(0);
        let summary = path["summary"].as_str().unwrap_or("");
        let affiliation_suffix = path
            .get("targetAffiliation")
            .and_then(Value::as_object)
            .map(|aff| {
                let status = if aff
                    .get("isCurrent")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                {
                    "current"
                } else {
                    "alumni"
                };
                match aff.get("title").and_then(Value::as_str) {
                    Some(title) if !title.trim().is_empty() => format!(" [{title}, {status}]"),
                    _ => format!(" [{status}]"),
                }
            })
            .unwrap_or_default();
        println!(
            "{}. [score {score}/100 | {strength}/5] {summary}{affiliation_suffix}",
            idx + 1
        );
        if let Some(hops) = path["hops"].as_array() {
            for hop in hops {
                let from = hop["fromName"].as_str().unwrap_or("");
                let to = hop["toName"].as_str().unwrap_or("");
                let hop_score = hop["score"].as_i64().unwrap_or(0);
                let hop_summary = hop["summary"].as_str().unwrap_or("");
                println!("   - {from} <-> {to} ({hop_score}/100): {hop_summary}");
            }
        }
    }

    Ok(())
}
