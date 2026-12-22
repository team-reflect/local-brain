//! Warm-intro pathfinding & friend-graph pairwise tie strength (`brain intro`
//! and MCP `brain_intro_paths`).
//!
//! Uses the exact deterministic pairwise tie strength and path-scoring formula
//! shared with TypeScript `packages/core` so CLI, MCP, and desktop UI rank warm
//! intro paths identically.

use std::collections::{BTreeMap, HashMap, HashSet};

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use super::query::like_prefix_lower;
use crate::commands::add::{default_strength_for_kind, resolve_active_person_id};
use crate::commands::{ordered_pair, to_like_pattern_lower};
use crate::error::CliError;
use crate::output::print_json;

const MAX_GROUP_INTERACTION_PARTICIPANTS: usize = 20;
const MAX_SHARED_GROUP_CLIQUE_SIZE: usize = 100;
const MIN_MULTI_HOP_EDGE_SCORE: i64 = 5;
const DEFAULT_MAX_HOPS: usize = 2;
const MAX_ALLOWED_HOPS: usize = 3;
const DEFAULT_LIMIT: usize = 10;
const MAX_LIMIT: usize = 100;

pub struct IntroArgs<'a> {
    pub target: &'a str,
    pub kind: Option<&'a str>,
    pub max_hops: usize,
    pub limit: usize,
}

#[derive(Debug, Clone)]
struct PersonNode {
    id: String,
    full_name: String,
    headline: Option<String>,
    is_self: bool,
    current_organization_id: Option<String>,
    current_title: Option<String>,
}

#[derive(Debug, Clone)]
struct AffiliationRecord {
    organization_id: String,
    organization_name: String,
    is_current: bool,
    started_on: Option<String>,
    ended_on: Option<String>,
}

struct TieGraph {
    self_id: Option<String>,
    people: HashMap<String, PersonNode>,
    edges: HashMap<(String, String), TieEdge>,
}

#[derive(Debug, Default)]
struct PairSignals {
    active_explicit_max: Option<i64>,
    ended_explicit_max: Option<i64>,
    /// kind -> (is_active, best_effective_strength)
    explicit_kinds: BTreeMap<String, (bool, i64)>,
    weighted_interactions: f64,
    shared_interaction_count: usize,
    small_group_interaction_count: usize,
    latest_interaction_rank: usize,
    latest_interaction_id: Option<String>,
    latest_interaction_title: Option<String>,
    org_points_by_org: HashMap<String, (i64, String, bool)>, // org_id -> (points, name, both_current)
    shared_projects: HashMap<String, String>,                // project_id -> project_name
}

#[derive(Debug, Clone)]
struct TieEdge {
    score: i64,
    strength: i64,
    summary: String,
    explicit_kinds: Vec<String>,
    shared_interaction_count: usize,
    small_group_interaction_count: usize,
    latest_interaction_id: Option<String>,
    latest_interaction_title: Option<String>,
    shared_organizations: Vec<String>,
    shared_projects: Vec<String>,
}

#[derive(Debug, Clone)]
struct TargetAffiliation {
    organization_id: String,
    organization_name: String,
    title: Option<String>,
    role: Option<String>,
    is_current: bool,
}

#[derive(Debug, Clone)]
struct TargetEntry {
    person_id: String,
    weight: f64,
    affiliation: Option<TargetAffiliation>,
}

#[derive(Debug, Clone)]
struct RankedPath {
    node_ids: Vec<String>,
    hop_count: usize,
    overall_score: i64,
    strength: i64,
    target_affiliation: Option<TargetAffiliation>,
}

pub(crate) fn score_to_strength(score: i64) -> i64 {
    if score >= 80 {
        5
    } else if score >= 60 {
        4
    } else if score >= 40 {
        3
    } else if score >= 20 {
        2
    } else if score > 0 {
        1
    } else {
        0
    }
}

fn interaction_size_weight(participant_count: usize) -> f64 {
    match participant_count {
        0..=2 => 1.0,
        3..=4 => 0.65,
        5..=8 => 0.30,
        9..=20 => 0.08,
        _ => 0.0,
    }
}

fn interaction_recency_multiplier(days_ago: Option<f64>) -> f64 {
    match days_ago.map(|d| d.max(0.0).floor() as i64) {
        Some(d) if d <= 30 => 1.0,
        Some(d) if d <= 90 => 0.8,
        Some(d) if d <= 180 => 0.6,
        Some(d) if d <= 365 => 0.4,
        _ => 0.25,
    }
}

fn humanize_kind(kind: &str) -> String {
    let mut chars = kind.chars();
    let Some(first) = chars.next() else {
        return String::new();
    };
    let mut out = String::new();
    out.push(first.to_ascii_uppercase());
    for ch in chars {
        if ch == '_' {
            out.push(' ');
        } else {
            out.push(ch);
        }
    }
    out
}

fn affiliations_overlap_score(a: &AffiliationRecord, b: &AffiliationRecord) -> (i64, bool) {
    if a.is_current && b.is_current {
        return (30, true);
    }
    let a_ended_before_b = !a.is_current
        && a.ended_on
            .as_deref()
            .zip(b.started_on.as_deref())
            .is_some_and(|(ae, bs)| !ae.is_empty() && !bs.is_empty() && ae < bs);
    let b_ended_before_a = !b.is_current
        && b.ended_on
            .as_deref()
            .zip(a.started_on.as_deref())
            .is_some_and(|(be, as_)| !be.is_empty() && !as_.is_empty() && be < as_);
    if a_ended_before_b || b_ended_before_a {
        (10, false)
    } else {
        (18, false)
    }
}

fn finalize_tie_edge(signals: &PairSignals, self_strength_floor: Option<i64>) -> TieEdge {
    let explicit_base = if let Some(active) = signals.active_explicit_max {
        active * 18
    } else if let Some(ended) = signals.ended_explicit_max {
        (ended as f64 * 12.0).round() as i64
    } else {
        0
    };
    let multi_kind_bonus = if signals.explicit_kinds.len() >= 2 {
        5
    } else {
        0
    };
    let explicit_points = explicit_base + multi_kind_bonus;

    let interaction_points = (signals.weighted_interactions * 18.0).round().min(70.0) as i64;

    let org_points: i64 = signals
        .org_points_by_org
        .values()
        .map(|(pts, _, _)| *pts)
        .sum::<i64>()
        .min(40);

    let project_points = ((signals.shared_projects.len() as i64) * 14).min(28);

    let self_floor = self_strength_floor.unwrap_or(0).max(0) * 18;
    let total = (explicit_points + interaction_points + org_points + project_points)
        .max(self_floor)
        .min(100);
    let strength = score_to_strength(total);

    let mut explicit_kind_entries: Vec<(&String, &(bool, i64))> =
        signals.explicit_kinds.iter().collect();
    explicit_kind_entries.sort_by(|(ka, (active_a, eff_a)), (kb, (active_b, eff_b))| {
        active_b
            .cmp(active_a)
            .then_with(|| eff_b.cmp(eff_a))
            .then_with(|| ka.cmp(kb))
    });
    let explicit_kinds: Vec<String> = explicit_kind_entries
        .iter()
        .map(|(k, _)| (*k).clone())
        .collect();
    let mut shared_organizations: Vec<String> = signals
        .org_points_by_org
        .values()
        .map(|(_, name, _)| name.clone())
        .collect();
    shared_organizations.sort();
    shared_organizations.dedup();

    let mut shared_projects: Vec<String> = signals.shared_projects.values().cloned().collect();
    shared_projects.sort();
    shared_projects.dedup();

    let mut reasons: Vec<String> = Vec::new();
    let active_kinds: Vec<String> = explicit_kind_entries
        .iter()
        .filter(|(_, (is_active, _))| *is_active)
        .take(2)
        .map(|(k, _)| humanize_kind(k))
        .collect();
    if !active_kinds.is_empty() {
        reasons.extend(active_kinds);
    } else if let Some((primary_kind, _)) = explicit_kind_entries.first() {
        reasons.push(format!(
            "Former {}",
            humanize_kind(primary_kind).to_lowercase()
        ));
    }
    if signals.small_group_interaction_count > 0 {
        let n = signals.small_group_interaction_count;
        reasons.push(format!(
            "{n} small-group interaction{}",
            if n == 1 { "" } else { "s" }
        ));
    } else if signals.shared_interaction_count > 0 {
        let n = signals.shared_interaction_count;
        reasons.push(format!(
            "{n} shared interaction{}",
            if n == 1 { "" } else { "s" }
        ));
    }
    if let Some((_, org_name, both_current)) = signals
        .org_points_by_org
        .values()
        .max_by(|a, b| a.0.cmp(&b.0).then_with(|| b.1.cmp(&a.1)))
    {
        if *both_current {
            reasons.push(format!("Both at {org_name}"));
        } else {
            reasons.push(format!("Shared org: {org_name}"));
        }
    }
    if let Some(project_name) = shared_projects.first() {
        reasons.push(format!("Shared project: {project_name}"));
    }
    if reasons.is_empty() && self_floor > 0 {
        if let Some(s) = self_strength_floor {
            reasons.push(format!("Active relationship (strength {s}/5)"));
        }
    }

    TieEdge {
        score: total,
        strength,
        summary: reasons.join(" · "),
        explicit_kinds,
        shared_interaction_count: signals.shared_interaction_count,
        small_group_interaction_count: signals.small_group_interaction_count,
        latest_interaction_id: signals.latest_interaction_id.clone(),
        latest_interaction_title: signals.latest_interaction_title.clone(),
        shared_organizations,
        shared_projects,
    }
}

fn score_1_hop(h1: f64, target_weight: f64) -> i64 {
    (h1 * target_weight).round() as i64
}

fn score_2_hop(h1: f64, h2: f64, target_weight: f64) -> i64 {
    let min_h = h1.min(h2);
    if min_h <= 0.0 {
        return 0;
    }
    let blended = 0.65 * (h1 * h2).sqrt() + 0.35 * min_h;
    (0.85 * blended * target_weight).round() as i64
}

fn score_3_hop(h1: f64, h2: f64, h3: f64, target_weight: f64) -> i64 {
    let min_h = h1.min(h2).min(h3);
    if min_h <= 0.0 {
        return 0;
    }
    let blended = 0.65 * (h1 * h2 * h3).cbrt() + 0.35 * min_h;
    (0.65 * blended * target_weight).round() as i64
}

fn format_ambiguous_candidates(
    kind_label: &str,
    prefix: &str,
    hint: &str,
    raw: &str,
    matches: &[(String, String)],
) -> CliError {
    let summary = matches
        .iter()
        .take(6)
        .map(|(id, name)| format!("{name} ({prefix}:{id})"))
        .collect::<Vec<_>>()
        .join(", ");
    let suffix = if matches.len() > 6 {
        format!(", and {} more", matches.len() - 6)
    } else {
        String::new()
    };
    CliError::Runtime(format!(
        "ambiguous {kind_label} reference '{raw}' matched multiple records: {summary}{suffix}; specify by {hint}"
    ))
}

fn find_active_org_matches(
    conn: &Connection,
    raw: &str,
    explicit_prefix: bool,
) -> Result<Option<String>, CliError> {
    let key = raw
        .strip_prefix("organization:")
        .or_else(|| raw.strip_prefix("org:"))
        .map(str::trim)
        .unwrap_or_else(|| raw.trim());
    if key.is_empty() {
        return Err(CliError::Runtime(format!(
            "invalid organization reference '{raw}' (empty id)"
        )));
    }
    if let Some(id) = conn
        .query_row(
            "SELECT id FROM organizations WHERE id = ?1 AND archived_at IS NULL LIMIT 1",
            params![key],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    {
        return Ok(Some(id));
    }
    if explicit_prefix {
        return Ok(None);
    }

    let lower = key.to_lowercase();
    let mut exact_stmt = conn.prepare(
        "SELECT id, name
         FROM organizations
         WHERE archived_at IS NULL
           AND (lower(name) = ?1 OR lower(COALESCE(domain, '')) = ?1)
         ORDER BY name ASC, id ASC",
    )?;
    let exact: Vec<(String, String)> = exact_stmt
        .query_map(params![&lower], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    if exact.len() == 1 {
        return Ok(Some(exact[0].0.clone()));
    }
    if exact.len() > 1 {
        return Err(format_ambiguous_candidates(
            "organization",
            "organization",
            "organization:<id> or domain",
            raw,
            &exact,
        ));
    }

    if let Some(prefix) = like_prefix_lower(key) {
        let mut stmt = conn.prepare(
            "SELECT id, name
             FROM organizations
             WHERE archived_at IS NULL AND lower(name) LIKE ?1 ESCAPE '\\'
             ORDER BY name ASC, id ASC",
        )?;
        let rows: Vec<(String, String)> = stmt
            .query_map(params![&prefix], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        if rows.len() == 1 {
            return Ok(Some(rows[0].0.clone()));
        }
        if rows.len() > 1 {
            return Err(format_ambiguous_candidates(
                "organization",
                "organization",
                "organization:<id> or domain",
                raw,
                &rows,
            ));
        }
    }

    if let Some(like) = to_like_pattern_lower(key) {
        let mut stmt = conn.prepare(
            "SELECT id, name
             FROM organizations
             WHERE archived_at IS NULL AND lower(name) LIKE ?1 ESCAPE '\\'
             ORDER BY name ASC, id ASC",
        )?;
        let rows: Vec<(String, String)> = stmt
            .query_map(params![&like], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        if rows.len() == 1 {
            return Ok(Some(rows[0].0.clone()));
        }
        if rows.len() > 1 {
            return Err(format_ambiguous_candidates(
                "organization",
                "organization",
                "organization:<id> or domain",
                raw,
                &rows,
            ));
        }
    }

    Ok(None)
}

fn resolve_active_org_id(conn: &Connection, raw: &str) -> Result<String, CliError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(CliError::Runtime(
            "organization reference cannot be blank".into(),
        ));
    }
    let explicit_prefix = trimmed.starts_with("organization:") || trimmed.starts_with("org:");
    find_active_org_matches(conn, trimmed, explicit_prefix)?
        .ok_or_else(|| CliError::NotFound(format!("organization '{raw}' not found")))
}

fn find_active_person_exact_for_intro(
    conn: &Connection,
    trimmed: &str,
) -> Result<Option<String>, CliError> {
    if let Some(id) = conn
        .query_row(
            "SELECT id FROM people WHERE id = ?1 AND archived_at IS NULL LIMIT 1",
            params![trimmed],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    {
        return Ok(Some(id));
    }
    let lower = trimmed.to_lowercase();
    let mut stmt = conn.prepare(
        "SELECT p.id, p.full_name
         FROM people p
         WHERE p.archived_at IS NULL
           AND p.is_self = 0
           AND (
             lower(p.full_name) = ?1
             OR lower(COALESCE(p.preferred_name, '')) = ?1
             OR lower(COALESCE(p.primary_email, '')) = ?1
             OR EXISTS (
               SELECT 1 FROM person_emails pe
               WHERE pe.person_id = p.id AND pe.normalized_email = ?1
             )
           )
         ORDER BY p.full_name ASC, p.id ASC",
    )?;
    let non_self: Vec<(String, String)> = stmt
        .query_map(params![&lower], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    if non_self.len() == 1 {
        return Ok(Some(non_self[0].0.clone()));
    }
    if non_self.len() > 1 {
        return Err(format_ambiguous_candidates(
            "person",
            "person",
            "person:<id> or email",
            trimmed,
            &non_self,
        ));
    }
    Ok(None)
}

fn find_active_non_self_person_fuzzy(
    conn: &Connection,
    trimmed: &str,
) -> Result<Option<String>, CliError> {
    if let Some(prefix) = like_prefix_lower(trimmed) {
        let mut stmt = conn.prepare(
            "SELECT id, full_name
             FROM people
             WHERE archived_at IS NULL
               AND is_self = 0
               AND (
                 lower(full_name) LIKE ?1 ESCAPE '\\'
                 OR lower(COALESCE(preferred_name, '')) LIKE ?1 ESCAPE '\\'
               )
             ORDER BY full_name ASC, id ASC",
        )?;
        let rows: Vec<(String, String)> = stmt
            .query_map(params![&prefix], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        if rows.len() == 1 {
            return Ok(Some(rows[0].0.clone()));
        }
        if rows.len() > 1 {
            return Err(format_ambiguous_candidates(
                "person",
                "person",
                "person:<id> or email",
                trimmed,
                &rows,
            ));
        }
    }
    if let Some(like) = to_like_pattern_lower(trimmed) {
        let mut stmt = conn.prepare(
            "SELECT id, full_name
             FROM people
             WHERE archived_at IS NULL
               AND is_self = 0
               AND (
                 lower(full_name) LIKE ?1 ESCAPE '\\'
                 OR lower(COALESCE(preferred_name, '')) LIKE ?1 ESCAPE '\\'
               )
             ORDER BY full_name ASC, id ASC",
        )?;
        let rows: Vec<(String, String)> = stmt
            .query_map(params![&like], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        if rows.len() == 1 {
            return Ok(Some(rows[0].0.clone()));
        }
        if rows.len() > 1 {
            return Err(format_ambiguous_candidates(
                "person",
                "person",
                "person:<id> or email",
                trimmed,
                &rows,
            ));
        }
    }
    Ok(None)
}

fn resolve_target(
    conn: &Connection,
    raw_target: &str,
    explicit_kind: Option<&str>,
) -> Result<(String, String, String), CliError> {
    let trimmed = raw_target.trim();
    if trimmed.is_empty() {
        return Err(CliError::Runtime("target cannot be blank".into()));
    }

    let normalized_kind = match explicit_kind.map(str::trim).filter(|s| !s.is_empty()) {
        Some("person") => Some("person"),
        Some("organization") | Some("org") => Some("organization"),
        Some(other) => {
            return Err(CliError::Runtime(format!(
                "invalid --kind '{other}' (expected 'person' or 'organization')"
            )));
        }
        None => None,
    };

    if trimmed.eq_ignore_ascii_case("self") && normalized_kind != Some("organization") {
        return Err(CliError::Runtime(
            "cannot find intro paths to self; specify another person or organization".into(),
        ));
    }

    let (kind, id) = if let Some(kind) = normalized_kind {
        match kind {
            "person" => (
                "person".to_string(),
                resolve_active_person_id(conn, trimmed)?,
            ),
            _ => (
                "organization".to_string(),
                resolve_active_org_id(conn, trimmed)?,
            ),
        }
    } else if trimmed.starts_with("person:") {
        (
            "person".to_string(),
            resolve_active_person_id(conn, trimmed)?,
        )
    } else if trimmed.starts_with("organization:") || trimmed.starts_with("org:") {
        (
            "organization".to_string(),
            resolve_active_org_id(conn, trimmed)?,
        )
    } else if let Some(pid) = find_active_person_exact_for_intro(conn, trimmed)? {
        ("person".to_string(), pid)
    } else if let Some(oid) = find_active_org_matches(conn, trimmed, false)? {
        ("organization".to_string(), oid)
    } else if let Some(pid) = find_active_non_self_person_fuzzy(conn, trimmed)? {
        ("person".to_string(), pid)
    } else {
        let lower = trimmed.to_lowercase();
        let matched_self: bool = conn.query_row(
            "SELECT EXISTS(
               SELECT 1 FROM people p
               WHERE p.archived_at IS NULL
                 AND p.is_self = 1
                 AND (
                   lower(p.full_name) = ?1
                   OR lower(COALESCE(p.preferred_name, '')) = ?1
                   OR lower(COALESCE(p.primary_email, '')) = ?1
                 )
             )",
            params![&lower],
            |row| row.get(0),
        )?;
        if matched_self {
            return Err(CliError::Runtime(
                "cannot find intro paths to self; specify another person or organization".into(),
            ));
        }
        return Err(CliError::NotFound(format!(
            "could not find a person or organization matching '{trimmed}'"
        )));
    };

    let name: String = if kind == "person" {
        conn.query_row(
            "SELECT full_name FROM people WHERE id = ?1",
            params![&id],
            |row| row.get(0),
        )?
    } else {
        conn.query_row(
            "SELECT name FROM organizations WHERE id = ?1",
            params![&id],
            |row| row.get(0),
        )?
    };

    Ok((kind, id, name))
}

fn record_org_into_entry(
    entry: &mut PairSignals,
    org_id: &str,
    affs_a: &[AffiliationRecord],
    affs_b: &[AffiliationRecord],
) {
    let mut best_pts = 0i64;
    let mut best_both_current = false;
    let org_name = affs_a[0].organization_name.clone();
    for a in affs_a {
        for b in affs_b {
            let (pts, both_current) = affiliations_overlap_score(a, b);
            if pts > best_pts || (pts == best_pts && both_current && !best_both_current) {
                best_pts = pts;
                best_both_current = both_current;
            }
        }
    }
    if best_pts > 0 {
        entry
            .org_points_by_org
            .insert(org_id.to_string(), (best_pts, org_name, best_both_current));
    }
}

fn load_tie_graph(
    conn: &Connection,
    as_of: &str,
    focus_person_id: Option<&str>,
) -> Result<TieGraph, CliError> {
    // 1. Load active people.
    let mut people: HashMap<String, PersonNode> = HashMap::new();
    let mut self_id: Option<String> = None;
    {
        let mut stmt = conn.prepare(
            "SELECT id, full_name, headline, is_self, current_organization_id, current_title
             FROM people
             WHERE archived_at IS NULL",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(PersonNode {
                id: row.get(0)?,
                full_name: row.get(1)?,
                headline: row.get(2)?,
                is_self: row.get::<_, i64>(3)? == 1,
                current_organization_id: row.get(4)?,
                current_title: row.get(5)?,
            })
        })?;
        for row in rows {
            let person = row?;
            if person.is_self && self_id.is_none() {
                self_id = Some(person.id.clone());
            }
            people.insert(person.id.clone(), person);
        }
    }

    // 2. Load `relationship_strengths` for self-floor (plus `open_tasks` so we
    // only apply the self floor when a genuine direct signal exists — avoiding
    // fake 1-hop edges leaked from >20-participant broadcast meetings).
    let mut self_strengths: HashMap<String, (i64, i64)> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT person_id, relationship_strength, open_tasks
             FROM relationship_strengths
             WHERE relationship_strength IS NOT NULL",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })?;
        for row in rows {
            let (pid, strength, open_tasks) = row?;
            if people.contains_key(&pid) {
                self_strengths.insert(pid, (strength, open_tasks));
            }
        }
    }

    let mut signals_by_pair: HashMap<(String, String), PairSignals> = HashMap::new();

    // 3. Explicit person_relationships.
    {
        let mut stmt = conn.prepare(
            "SELECT from_person_id, to_person_id, kind, strength, ended_on
             FROM person_relationships",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<i64>>(3)?,
                row.get::<_, Option<String>>(4)?,
            ))
        })?;
        for row in rows {
            let (from_id, to_id, kind, strength, ended_on) = row?;
            if from_id == to_id || !people.contains_key(&from_id) || !people.contains_key(&to_id) {
                continue;
            }
            let effective = strength.unwrap_or_else(|| default_strength_for_kind(&kind));
            let is_ended = ended_on
                .as_deref()
                .map(str::trim)
                .is_some_and(|s| !s.is_empty());
            let pair = ordered_pair(&from_id, &to_id);
            let entry = signals_by_pair.entry(pair).or_default();
            let is_active = !is_ended;
            entry
                .explicit_kinds
                .entry(kind)
                .and_modify(|(prev_active, prev_eff)| {
                    if (is_active && !*prev_active)
                        || (is_active == *prev_active && effective > *prev_eff)
                    {
                        *prev_active = is_active;
                        *prev_eff = effective;
                    }
                })
                .or_insert((is_active, effective));
            if is_ended {
                entry.ended_explicit_max = Some(
                    entry
                        .ended_explicit_max
                        .map_or(effective, |cur| cur.max(effective)),
                );
            } else {
                entry.active_explicit_max = Some(
                    entry
                        .active_explicit_max
                        .map_or(effective, |cur| cur.max(effective)),
                );
            }
        }
    }

    // 4. Shared past interactions (archived_at IS NULL, occurred_at IS NULL OR <= as_of).
    struct InteractionMeta {
        title: Option<String>,
        days_ago: Option<f64>,
        rank: usize,
    }
    let mut interactions: HashMap<String, InteractionMeta> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT id,
                    title,
                    CASE
                      WHEN occurred_at IS NULL THEN NULL
                      ELSE julianday(?1) - julianday(occurred_at)
                    END AS days_ago
             FROM interactions
             WHERE archived_at IS NULL
               AND (occurred_at IS NULL OR julianday(occurred_at) <= julianday(?1))
             ORDER BY julianday(COALESCE(occurred_at, created_at)) DESC, id DESC",
        )?;
        let rows = stmt.query_map(params![as_of], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<f64>>(2)?,
            ))
        })?;
        for (rank, row) in rows.enumerate() {
            let (id, title, days_ago) = row?;
            interactions.insert(
                id,
                InteractionMeta {
                    title,
                    days_ago,
                    rank,
                },
            );
        }
    }

    // Count ALL distinct participant rows (including unlinked and archived
    // attendees) before applying the >20 broadcast cutoff, size weighting, and
    // single-participant implicit-self rule.
    let mut total_participants_by_interaction: HashMap<String, HashSet<String>> = HashMap::new();
    let mut active_participants_by_interaction: HashMap<String, HashSet<String>> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT id, interaction_id, person_id
             FROM interaction_participants",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })?;
        for row in rows {
            let (row_id, iid, pid_opt) = row?;
            if !interactions.contains_key(&iid) {
                continue;
            }
            let total_key = match &pid_opt {
                Some(pid) => format!("p:{pid}"),
                None => format!("u:{row_id}"),
            };
            total_participants_by_interaction
                .entry(iid.clone())
                .or_default()
                .insert(total_key);
            if let Some(pid) = pid_opt {
                if people.contains_key(&pid) {
                    active_participants_by_interaction
                        .entry(iid)
                        .or_default()
                        .insert(pid);
                }
            }
        }
    }

    for (iid, total_participants) in &total_participants_by_interaction {
        let Some(meta) = interactions.get(iid) else {
            continue;
        };
        let total_n = total_participants.len();
        let active_participants = active_participants_by_interaction.get(iid);
        let recency = interaction_recency_multiplier(meta.days_ago);

        if total_n == 1 {
            if let (Some(sid), Some(only_pid)) = (
                self_id.as_deref(),
                active_participants.and_then(|set| set.iter().next()),
            ) {
                if only_pid != sid {
                    let pair = ordered_pair(sid, only_pid);
                    let entry = signals_by_pair.entry(pair).or_default();
                    entry.weighted_interactions += interaction_size_weight(2) * recency;
                    entry.shared_interaction_count += 1;
                    entry.small_group_interaction_count += 1;
                    if entry.latest_interaction_id.is_none()
                        || meta.rank < entry.latest_interaction_rank
                    {
                        entry.latest_interaction_rank = meta.rank;
                        entry.latest_interaction_id = Some(iid.clone());
                        entry.latest_interaction_title = meta.title.clone();
                    }
                }
            }
            continue;
        }

        if total_n > MAX_GROUP_INTERACTION_PARTICIPANTS {
            continue;
        }
        let Some(active_set) = active_participants else {
            continue;
        };
        if active_set.len() < 2 {
            continue;
        }
        let weight = interaction_size_weight(total_n) * recency;
        let is_small_group = total_n <= 4;
        let pids: Vec<&String> = active_set.iter().collect();
        for i in 0..pids.len() {
            for j in (i + 1)..pids.len() {
                let pair = ordered_pair(pids[i], pids[j]);
                let entry = signals_by_pair.entry(pair).or_default();
                entry.weighted_interactions += weight;
                entry.shared_interaction_count += 1;
                if is_small_group {
                    entry.small_group_interaction_count += 1;
                }
                if entry.latest_interaction_id.is_none()
                    || meta.rank < entry.latest_interaction_rank
                {
                    entry.latest_interaction_rank = meta.rank;
                    entry.latest_interaction_id = Some(iid.clone());
                    entry.latest_interaction_title = meta.title.clone();
                }
            }
        }
    }

    // Ensure every active person with open tasks and a positive
    // `relationship_strength` has an edge with `self_id` before shared-group
    // expansion so direct self neighbors from open tasks are included in the
    // large-group seed set.
    if let Some(sid) = self_id.as_deref() {
        for (pid, &(strength, open_tasks)) in &self_strengths {
            if pid != sid && strength > 0 && open_tasks > 0 {
                signals_by_pair.entry(ordered_pair(sid, pid)).or_default();
            }
        }
    }

    // 5. Shared organizations (`affiliations` + `people.current_organization_id`
    // fallback joined with active `organizations`).
    let mut active_org_names: HashMap<String, String> = HashMap::new();
    {
        let mut stmt =
            conn.prepare("SELECT id, name FROM organizations WHERE archived_at IS NULL")?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (oid, name) = row?;
            active_org_names.insert(oid, name);
        }
    }

    let mut affiliations_by_org: HashMap<String, HashMap<String, Vec<AffiliationRecord>>> =
        HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT a.person_id, a.organization_id, o.name,
                    a.is_current, a.started_on, a.ended_on
             FROM affiliations a
             JOIN organizations o ON o.id = a.organization_id
             WHERE o.archived_at IS NULL",
        )?;
        let rows = stmt.query_map([], |row| {
            let ended_on: Option<String> = row.get(5)?;
            let is_current = row.get::<_, i64>(3)? == 1 && ended_on.is_none();
            Ok((
                row.get::<_, String>(0)?,
                AffiliationRecord {
                    organization_id: row.get(1)?,
                    organization_name: row.get(2)?,
                    is_current,
                    started_on: row.get(4)?,
                    ended_on,
                },
            ))
        })?;
        for row in rows {
            let (pid, aff) = row?;
            if !people.contains_key(&pid) {
                continue;
            }
            affiliations_by_org
                .entry(aff.organization_id.clone())
                .or_default()
                .entry(pid)
                .or_default()
                .push(aff);
        }
    }

    // Synthesize a current tenure from `people.current_organization_id` when
    // no explicit `affiliations` row exists for that (person, org) pair,
    // matching TypeScript `buildFriendGraph`.
    for person in people.values() {
        let Some(org_id) = person.current_organization_id.as_deref() else {
            continue;
        };
        let Some(org_name) = active_org_names.get(org_id) else {
            continue;
        };
        let by_person = affiliations_by_org.entry(org_id.to_string()).or_default();
        if !by_person.contains_key(&person.id) {
            by_person
                .entry(person.id.clone())
                .or_default()
                .push(AffiliationRecord {
                    organization_id: org_id.to_string(),
                    organization_name: org_name.clone(),
                    is_current: true,
                    started_on: None,
                    ended_on: None,
                });
        }
    }

    // 6. Shared active projects (`project_people`).
    let mut people_by_project: HashMap<String, (String, HashSet<String>)> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT pp.project_id, pr.name, pp.person_id
             FROM project_people pp
             JOIN projects pr ON pr.id = pp.project_id
             WHERE pr.archived_at IS NULL",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        for row in rows {
            let (project_id, project_name, pid) = row?;
            if !people.contains_key(&pid) {
                continue;
            }
            people_by_project
                .entry(project_id)
                .or_insert_with(|| (project_name, HashSet::new()))
                .1
                .insert(pid);
        }
    }

    // Expand small groups (<= 100 members) with a full pairwise clique first so
    // direct self neighbors from small orgs/projects join the seed set before
    // expanding larger groups in O(|seeds| * |group| + |existingPairs|).
    let mut large_orgs: Vec<(&String, &HashMap<String, Vec<AffiliationRecord>>)> = Vec::new();
    for (org_id, by_person) in &affiliations_by_org {
        if by_person.len() > MAX_SHARED_GROUP_CLIQUE_SIZE {
            large_orgs.push((org_id, by_person));
            continue;
        }
        let pids: Vec<&String> = by_person.keys().collect();
        for i in 0..pids.len() {
            for j in (i + 1)..pids.len() {
                let entry = signals_by_pair
                    .entry(ordered_pair(pids[i], pids[j]))
                    .or_default();
                record_org_into_entry(entry, org_id, &by_person[pids[i]], &by_person[pids[j]]);
            }
        }
    }

    let mut large_projects: Vec<(&String, &String, &HashSet<String>)> = Vec::new();
    for (project_id, (project_name, members)) in &people_by_project {
        if members.len() > MAX_SHARED_GROUP_CLIQUE_SIZE {
            large_projects.push((project_id, project_name, members));
            continue;
        }
        let pids: Vec<&String> = members.iter().collect();
        for i in 0..pids.len() {
            for j in (i + 1)..pids.len() {
                let entry = signals_by_pair
                    .entry(ordered_pair(pids[i], pids[j]))
                    .or_default();
                entry
                    .shared_projects
                    .insert(project_id.clone(), project_name.clone());
            }
        }
    }

    if !large_orgs.is_empty() || !large_projects.is_empty() {
        let mut relevant_seeds: HashSet<String> = HashSet::new();
        if let Some(sid) = self_id.as_deref() {
            relevant_seeds.insert(sid.to_string());
            for (a, b) in signals_by_pair.keys() {
                if a == sid {
                    relevant_seeds.insert(b.clone());
                } else if b == sid {
                    relevant_seeds.insert(a.clone());
                }
            }
        }
        if let Some(focus) = focus_person_id {
            relevant_seeds.insert(focus.to_string());
        }

        for (org_id, by_person) in large_orgs {
            let seeds_in_group: HashSet<&str> = relevant_seeds
                .iter()
                .map(String::as_str)
                .filter(|seed| by_person.contains_key(*seed))
                .collect();
            for &seed in &seeds_in_group {
                let affs_seed = &by_person[seed];
                for (other, affs_other) in by_person {
                    let other_str = other.as_str();
                    if other_str == seed || (seeds_in_group.contains(other_str) && other_str < seed)
                    {
                        continue;
                    }
                    let entry = signals_by_pair
                        .entry(ordered_pair(seed, other_str))
                        .or_default();
                    record_org_into_entry(entry, org_id, affs_seed, affs_other);
                }
            }
            for ((a, b), entry) in &mut signals_by_pair {
                if seeds_in_group.contains(a.as_str()) || seeds_in_group.contains(b.as_str()) {
                    continue;
                }
                if let (Some(affs_a), Some(affs_b)) = (by_person.get(a), by_person.get(b)) {
                    record_org_into_entry(entry, org_id, affs_a, affs_b);
                }
            }
        }

        for (project_id, project_name, members) in large_projects {
            let seeds_in_group: HashSet<&str> = relevant_seeds
                .iter()
                .map(String::as_str)
                .filter(|seed| members.contains(*seed))
                .collect();
            for &seed in &seeds_in_group {
                for other in members {
                    let other_str = other.as_str();
                    if other_str == seed || (seeds_in_group.contains(other_str) && other_str < seed)
                    {
                        continue;
                    }
                    let entry = signals_by_pair
                        .entry(ordered_pair(seed, other_str))
                        .or_default();
                    entry
                        .shared_projects
                        .insert(project_id.clone(), project_name.clone());
                }
            }
            for ((a, b), entry) in &mut signals_by_pair {
                if seeds_in_group.contains(a.as_str()) || seeds_in_group.contains(b.as_str()) {
                    continue;
                }
                if members.contains(a) && members.contains(b) {
                    entry
                        .shared_projects
                        .insert(project_id.clone(), project_name.clone());
                }
            }
        }
    }

    // Finalize all edges.
    let mut edges: HashMap<(String, String), TieEdge> =
        HashMap::with_capacity(signals_by_pair.len());
    for (pair, signals) in &signals_by_pair {
        let self_floor = if let Some(sid) = self_id.as_deref() {
            let other_id = if pair.0 == sid {
                Some(pair.1.as_str())
            } else if pair.1 == sid {
                Some(pair.0.as_str())
            } else {
                None
            };
            other_id.and_then(|oid| {
                let &(strength, open_tasks) = self_strengths.get(oid)?;
                let has_direct_signal = signals.active_explicit_max.is_some()
                    || signals.ended_explicit_max.is_some()
                    || signals.shared_interaction_count > 0
                    || open_tasks > 0;
                if has_direct_signal {
                    Some(strength)
                } else {
                    None
                }
            })
        } else {
            None
        };
        let edge = finalize_tie_edge(signals, self_floor);
        if edge.score > 0 {
            edges.insert(pair.clone(), edge);
        }
    }

    Ok(TieGraph {
        self_id,
        people,
        edges,
    })
}

fn load_org_targets(
    conn: &Connection,
    org_id: &str,
    org_name: &str,
    people: &HashMap<String, PersonNode>,
    self_id: Option<&str>,
) -> Result<Vec<TargetEntry>, CliError> {
    let mut stmt = conn.prepare(
        "SELECT person_id, title, role, is_current, ended_on
         FROM affiliations
         WHERE organization_id = ?1
         ORDER BY CASE WHEN is_current = 1 AND ended_on IS NULL THEN 1 ELSE 0 END DESC,
                  is_primary DESC,
                  COALESCE(started_on, '') DESC,
                  id ASC",
    )?;
    let rows = stmt.query_map(params![org_id], |row| {
        let ended_on: Option<String> = row.get(4)?;
        let is_current = row.get::<_, i64>(3)? == 1 && ended_on.is_none();
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, Option<String>>(2)?,
            is_current,
        ))
    })?;
    let mut seen: HashSet<String> = HashSet::new();
    let mut targets = Vec::new();
    for row in rows {
        let (pid, title, role, is_current) = row?;
        if self_id == Some(pid.as_str()) || !people.contains_key(&pid) || !seen.insert(pid.clone())
        {
            continue;
        }
        targets.push(TargetEntry {
            person_id: pid,
            weight: if is_current { 1.0 } else { 0.6 },
            affiliation: Some(TargetAffiliation {
                organization_id: org_id.to_string(),
                organization_name: org_name.to_string(),
                title,
                role,
                is_current,
            }),
        });
    }

    // Fallback: include active non-self people linked only via
    // `people.current_organization_id` (matching TypeScript `findIntroPaths`).
    let mut fallback_people: Vec<&PersonNode> = people
        .values()
        .filter(|person| {
            self_id != Some(person.id.as_str())
                && person.current_organization_id.as_deref() == Some(org_id)
                && !seen.contains(&person.id)
        })
        .collect();
    fallback_people.sort_by(|a, b| a.id.cmp(&b.id));
    for person in fallback_people {
        seen.insert(person.id.clone());
        targets.push(TargetEntry {
            person_id: person.id.clone(),
            weight: 1.0,
            affiliation: Some(TargetAffiliation {
                organization_id: org_id.to_string(),
                organization_name: org_name.to_string(),
                title: person.current_title.clone(),
                role: None,
                is_current: true,
            }),
        });
    }

    Ok(targets)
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

    let (target_kind, target_id, target_name) = resolve_target(conn, args.target, args.kind)?;
    let focus_person_id = (target_kind == "person").then_some(target_id.as_str());
    let TieGraph {
        self_id,
        people,
        edges,
    } = load_tie_graph(conn, as_of, focus_person_id)?;

    let Some(sid) = self_id.clone() else {
        return Ok(json!({
            "selfId": Value::Null,
            "target": {
                "kind": target_kind,
                "id": target_id,
                "name": target_name,
            },
            "maxHops": args.max_hops,
            "count": 0,
            "paths": [],
        }));
    };

    let targets: Vec<TargetEntry> = if target_kind == "person" {
        if target_id == sid {
            Vec::new()
        } else {
            vec![TargetEntry {
                person_id: target_id.clone(),
                weight: 1.0,
                affiliation: None,
            }]
        }
    } else {
        load_org_targets(conn, &target_id, &target_name, &people, Some(&sid))?
    };

    // Build adjacency list sorted by edge score descending, then neighbor id ascending.
    let mut adj: HashMap<&str, Vec<(&str, i64)>> = HashMap::new();
    for ((a, b), edge) in &edges {
        adj.entry(a.as_str())
            .or_default()
            .push((b.as_str(), edge.score));
        adj.entry(b.as_str())
            .or_default()
            .push((a.as_str(), edge.score));
    }
    for neighbors in adj.values_mut() {
        neighbors.sort_by(|x, y| y.1.cmp(&x.1).then_with(|| x.0.cmp(y.0)));
    }

    let edge_score =
        |a: &str, b: &str| -> Option<i64> { edges.get(&ordered_pair(a, b)).map(|e| e.score) };

    struct BoundedRankedPaths {
        items: Vec<RankedPath>,
        limit: usize,
    }
    impl BoundedRankedPaths {
        fn min_score_for_three_hop(&self) -> i64 {
            if self.items.len() < self.limit {
                return 1;
            }
            let worst = &self.items[self.items.len() - 1];
            if worst.hop_count < 3 {
                worst.overall_score + 1
            } else {
                worst.overall_score
            }
        }
        fn consider(
            &mut self,
            overall: i64,
            hops: &[&str],
            affiliation: &Option<TargetAffiliation>,
        ) {
            if overall <= 0 {
                return;
            }
            let hop_count = hops.len() - 1;
            if self.items.len() >= self.limit {
                let worst = &self.items[self.items.len() - 1];
                match overall.cmp(&worst.overall_score) {
                    std::cmp::Ordering::Less => return,
                    std::cmp::Ordering::Equal => match hop_count.cmp(&worst.hop_count) {
                        std::cmp::Ordering::Greater => return,
                        std::cmp::Ordering::Equal => {
                            let cmp_nodes = hops
                                .iter()
                                .copied()
                                .cmp(worst.node_ids.iter().map(String::as_str));
                            if cmp_nodes != std::cmp::Ordering::Less {
                                return;
                            }
                        }
                        std::cmp::Ordering::Less => {}
                    },
                    std::cmp::Ordering::Greater => {}
                }
            }
            let candidate = RankedPath {
                node_ids: hops.iter().map(|s| (*s).to_string()).collect(),
                hop_count,
                overall_score: overall,
                strength: score_to_strength(overall),
                target_affiliation: affiliation.clone(),
            };
            let pos = self
                .items
                .binary_search_by(|existing| {
                    existing
                        .overall_score
                        .cmp(&candidate.overall_score)
                        .reverse()
                        .then_with(|| existing.hop_count.cmp(&candidate.hop_count))
                        .then_with(|| existing.node_ids.cmp(&candidate.node_ids))
                })
                .unwrap_or_else(|idx| idx);
            self.items.insert(pos, candidate);
            if self.items.len() > self.limit {
                self.items.pop();
            }
        }
    }

    let mut collector = BoundedRankedPaths {
        items: Vec::with_capacity(limit + 1),
        limit,
    };

    let self_neighbors = adj.get(sid.as_str()).map(Vec::as_slice).unwrap_or(&[]);
    let dedupe_per_target = target_kind == "organization";

    for target_entry in &targets {
        let tid = target_entry.person_id.as_str();
        let w = target_entry.weight;
        let mut per_person_collector = BoundedRankedPaths {
            items: Vec::with_capacity(2),
            limit: 1,
        };
        let active_collector = if dedupe_per_target {
            &mut per_person_collector
        } else {
            &mut collector
        };

        // 1-hop (direct).
        if let Some(h1) = edge_score(&sid, tid) {
            let overall = score_1_hop(h1 as f64, w);
            active_collector.consider(overall, &[sid.as_str(), tid], &target_entry.affiliation);
        }

        // 2-hop (one connector).
        if args.max_hops >= 2 {
            for &(mid, h1) in self_neighbors {
                if h1 < MIN_MULTI_HOP_EDGE_SCORE {
                    break;
                }
                if mid == tid {
                    continue;
                }
                if let Some(h2) = edge_score(mid, tid) {
                    if h2 < MIN_MULTI_HOP_EDGE_SCORE {
                        continue;
                    }
                    let overall = score_2_hop(h1 as f64, h2 as f64, w);
                    active_collector.consider(
                        overall,
                        &[sid.as_str(), mid, tid],
                        &target_entry.affiliation,
                    );
                }
            }
        }

        // 3-hop (two connectors): exact branch-and-bound pruning using sorted
        // neighbor scores and monotonic `score_3_hop` so no optimal path is dropped.
        if args.max_hops >= 3 {
            let mut target_neighbors: HashMap<&str, i64> = HashMap::new();
            let mut max_h3: i64 = 0;
            if let Some(list) = adj.get(tid) {
                for &(n, s) in list {
                    if s < MIN_MULTI_HOP_EDGE_SCORE {
                        break;
                    }
                    if n != sid.as_str() {
                        target_neighbors.insert(n, s);
                        if s > max_h3 {
                            max_h3 = s;
                        }
                    }
                }
            }
            if max_h3 > 0 {
                for &(m1, h1) in self_neighbors {
                    if h1 < MIN_MULTI_HOP_EDGE_SCORE {
                        break;
                    }
                    if m1 == tid {
                        continue;
                    }
                    if score_3_hop(h1 as f64, 100.0, max_h3 as f64, w)
                        < active_collector.min_score_for_three_hop()
                    {
                        break;
                    }
                    let m1_neighbors = adj.get(m1).map(Vec::as_slice).unwrap_or(&[]);
                    for &(m2, h2) in m1_neighbors {
                        if h2 < MIN_MULTI_HOP_EDGE_SCORE {
                            break;
                        }
                        if m2 == sid || m2 == m1 || m2 == tid {
                            continue;
                        }
                        if score_3_hop(h1 as f64, h2 as f64, max_h3 as f64, w)
                            < active_collector.min_score_for_three_hop()
                        {
                            break;
                        }
                        let Some(&h3) = target_neighbors.get(m2) else {
                            continue;
                        };
                        let overall = score_3_hop(h1 as f64, h2 as f64, h3 as f64, w);
                        active_collector.consider(
                            overall,
                            &[sid.as_str(), m1, m2, tid],
                            &target_entry.affiliation,
                        );
                    }
                }
            }
        }

        if dedupe_per_target {
            if let Some(best) = per_person_collector.items.into_iter().next() {
                let hop_refs: Vec<&str> = best.node_ids.iter().map(String::as_str).collect();
                collector.consider(best.overall_score, &hop_refs, &best.target_affiliation);
            }
        }
    }

    let ranked = collector.items;

    let person_summary = |pid: &str| -> Value {
        match people.get(pid) {
            Some(p) => json!({
                "id": p.id,
                "name": p.full_name,
                "headline": p.headline,
            }),
            None => json!({
                "id": pid,
                "name": pid,
                "headline": Value::Null,
            }),
        }
    };

    let person_name = |pid: &str| -> String {
        people
            .get(pid)
            .map(|p| p.full_name.clone())
            .unwrap_or_else(|| pid.to_string())
    };

    let paths_json: Vec<Value> = ranked
        .into_iter()
        .map(|path| {
            let mut hops_json = Vec::with_capacity(path.hop_count);
            for window in path.node_ids.windows(2) {
                let from_id = &window[0];
                let to_id = &window[1];
                let edge = &edges[&ordered_pair(from_id, to_id)];
                hops_json.push(json!({
                    "fromPersonId": from_id,
                    "toPersonId": to_id,
                    "fromName": person_name(from_id),
                    "toName": person_name(to_id),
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
                }));
            }

            let connectors: Vec<Value> = if path.node_ids.len() > 2 {
                path.node_ids[1..path.node_ids.len() - 1]
                    .iter()
                    .map(|pid| person_summary(pid))
                    .collect()
            } else {
                Vec::new()
            };
            let target_pid = path.node_ids.last().map(String::as_str).unwrap_or("");
            let chain_names: Vec<String> = path.node_ids.iter().map(|id| person_name(id)).collect();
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
            let target_affiliation = path.target_affiliation.map(|aff| {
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
                "targetPerson": person_summary(target_pid),
                "targetAffiliation": target_affiliation,
                "connectors": connectors,
                "hops": hops_json,
            })
        })
        .collect();

    Ok(json!({
        "selfId": sid,
        "target": {
            "kind": target_kind,
            "id": target_id,
            "name": target_name,
        },
        "maxHops": args.max_hops,
        "count": paths_json.len(),
        "paths": paths_json,
    }))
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
        .unwrap_or(DEFAULT_MAX_HOPS as u64);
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

/// Default limits re-exported for MCP adapters.
pub(crate) const INTRO_DEFAULT_MAX_HOPS: usize = DEFAULT_MAX_HOPS;
pub(crate) const INTRO_DEFAULT_LIMIT: usize = DEFAULT_LIMIT;

#[cfg(test)]
mod tests {
    use super::*;

    fn seed_basic_people(conn: &Connection) {
        conn.execute_batch(
            "INSERT INTO people (id, full_name, is_self) VALUES
               ('p-self', 'Alex', 1),
               ('p-maya', 'Maya Chen', 0),
               ('p-sarah', 'Sarah Lin', 0),
               ('p-dan', 'Dan Park', 0),
               ('p-zoe', 'Zoe Kim', 0);",
        )
        .unwrap();
    }

    #[test]
    fn pairwise_tie_strength_combines_explicit_interactions_orgs_and_projects() {
        let conn = brain_schema::open_in_memory().unwrap();
        seed_basic_people(&conn);

        // Explicit close_friend (5*18 = 90) + second kind colleague (+5) -> 95
        conn.execute_batch(
            "INSERT INTO person_relationships (id, from_person_id, to_person_id, kind, direction)
             VALUES ('r1', 'p-maya', 'p-self', 'close_friend', 'undirected'),
                    ('r2', 'p-maya', 'p-self', 'colleague', 'undirected');",
        )
        .unwrap();

        // Shared 1:1 interaction within 30d between Maya and Sarah -> 1.0 * 1.0 * 18 = 18
        // Plus both currently at Acme (+30) + shared project (+14) -> 62
        conn.execute_batch(
            "INSERT INTO organizations (id, name) VALUES ('org-acme', 'Acme');
             INSERT INTO affiliations (id, person_id, organization_id, is_current)
               VALUES ('aff-1', 'p-maya', 'org-acme', 1),
                      ('aff-2', 'p-sarah', 'org-acme', 1);
             INSERT INTO projects (id, name) VALUES ('proj-1', 'Apollo');
             INSERT INTO project_people (id, project_id, person_id)
               VALUES ('pp-1', 'proj-1', 'p-maya'),
                      ('pp-2', 'proj-1', 'p-sarah');
             INSERT INTO interactions (id, kind, title, occurred_at)
               VALUES ('int-1', 'meeting', 'Design sync', '2026-06-15T10:00:00Z');
             INSERT INTO interaction_participants (id, interaction_id, person_id)
               VALUES ('ip-1', 'int-1', 'p-maya'),
                      ('ip-2', 'int-1', 'p-sarah');",
        )
        .unwrap();

        let TieGraph { edges, .. } = load_tie_graph(&conn, "2026-06-20T00:00:00Z", None).unwrap();
        let self_maya = &edges[&ordered_pair("p-self", "p-maya")];
        assert_eq!(self_maya.score, 95);
        assert_eq!(self_maya.strength, 5);

        let maya_sarah = &edges[&ordered_pair("p-maya", "p-sarah")];
        assert_eq!(maya_sarah.score, 62);
        assert_eq!(maya_sarah.strength, 4);
        assert_eq!(maya_sarah.shared_organizations, vec!["Acme"]);
        assert_eq!(maya_sarah.shared_projects, vec!["Apollo"]);
        assert_eq!(maya_sarah.latest_interaction_id.as_deref(), Some("int-1"));
    }

    #[test]
    fn intro_ranks_2_hop_bottleneck_and_3_hop_paths_accurately() {
        let conn = brain_schema::open_in_memory().unwrap();
        seed_basic_people(&conn);

        // Two 2-hop paths from Alex to Sarah:
        // Path A via Maya: Alex<->Maya = 80 (strength 4 -> 72, plus 1:1 -> wait use explicit strength)
        // Use explicit strengths directly:
        // Alex<->Maya: strength 4 (72), Maya<->Sarah: strength 4 (72) -> balanced!
        //   0.85 * sqrt(72 * 72) * (0.5 + 0.5 * 1.0) = 0.85 * 72 = 61.2 -> 61
        // Alex<->Dan: strength 5 (90), Dan<->Sarah: strength 2 (36) -> weak-link bottleneck!
        //   0.85 * sqrt(90 * 36) * (0.5 + 0.5 * (36/90)) = 0.85 * 56.921 * 0.7 = 33.868 -> 34
        // Plus Sarah<->Zoe: strength 5 (90) for 3-hop test Alex -> Maya -> Sarah -> Zoe.
        conn.execute_batch(
            "INSERT INTO person_relationships (id, from_person_id, to_person_id, kind, direction, strength) VALUES
               ('r-sm', 'p-maya', 'p-self', 'friend', 'undirected', 4),
               ('r-ms', 'p-maya', 'p-sarah', 'friend', 'undirected', 4),
               ('r-sd', 'p-dan', 'p-self', 'close_friend', 'undirected', 5),
               ('r-ds', 'p-dan', 'p-sarah', 'knows', 'undirected', 2),
               ('r-sz', 'p-sarah', 'p-zoe', 'close_friend', 'undirected', 5);",
        )
        .unwrap();

        let res = intro_paths_as_of(
            &conn,
            IntroArgs {
                target: "Sarah Lin",
                kind: None,
                max_hops: 2,
                limit: 10,
            },
            "2026-06-20T00:00:00Z",
        )
        .unwrap();

        let paths = res["paths"].as_array().unwrap();
        assert_eq!(paths.len(), 2);
        // Balanced path via Maya (61) must outrank bottlenecked path via Dan (42).
        assert_eq!(paths[0]["connectors"][0]["id"], "p-maya");
        assert_eq!(paths[0]["overallScore"], 61);
        assert_eq!(paths[1]["connectors"][0]["id"], "p-dan");
        assert_eq!(paths[1]["overallScore"], 42);

        // 3-hop path to Zoe via Maya -> Sarah.
        let res3 = intro_paths_as_of(
            &conn,
            IntroArgs {
                target: "person:p-zoe",
                kind: None,
                max_hops: 3,
                limit: 5,
            },
            "2026-06-20T00:00:00Z",
        )
        .unwrap();
        let paths3 = res3["paths"].as_array().unwrap();
        assert!(!paths3.is_empty());
        assert_eq!(paths3[0]["hopCount"], 3);
        assert_eq!(
            paths3[0]["nodeIds"],
            json!(["p-self", "p-maya", "p-sarah", "p-zoe"])
        );
        // 0.65 * (0.65 * cbrt(72 * 72 * 90) + 0.35 * 72) = 49.15 -> 49 (monotonic >= 47 for 72/72/72).
        assert_eq!(paths3[0]["overallScore"], 49);
        assert!(score_3_hop(72.0, 72.0, 90.0, 1.0) >= score_3_hop(72.0, 72.0, 72.0, 1.0));
    }

    #[test]
    fn org_target_weights_current_employees_above_alumni_and_skips_broadcasts() {
        let conn = brain_schema::open_in_memory().unwrap();
        seed_basic_people(&conn);

        conn.execute_batch(
            "INSERT INTO organizations (id, name) VALUES ('org-stripe', 'Stripe');
             INSERT INTO affiliations (id, person_id, organization_id, title, is_current) VALUES
               ('aff-cur', 'p-maya', 'org-stripe', 'Staff Engineer', 1),
               ('aff-past', 'p-dan', 'org-stripe', 'Former PM', 0);
             INSERT INTO person_relationships (id, from_person_id, to_person_id, kind, direction, strength) VALUES
               ('r-maya', 'p-maya', 'p-self', 'friend', 'undirected', 4),
               ('r-dan', 'p-dan', 'p-self', 'friend', 'undirected', 4);",
        )
        .unwrap();

        // Seed a 21-participant broadcast meeting including Sarah and Zoe — must be ignored!
        conn.execute(
            "INSERT INTO interactions (id, kind, title, occurred_at)
             VALUES ('int-allhands', 'meeting', 'All Hands', '2026-06-19T10:00:00Z')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO interaction_participants (id, interaction_id, person_id)
             VALUES ('ip-b-self', 'int-allhands', 'p-self'),
                    ('ip-b-zoe', 'int-allhands', 'p-zoe')",
            [],
        )
        .unwrap();
        for idx in 0..19 {
            let pid = format!("p-extra-{idx:02}");
            conn.execute(
                "INSERT INTO people (id, full_name) VALUES (?1, ?1)",
                params![&pid],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO interaction_participants (id, interaction_id, person_id)
                 VALUES (?1, 'int-allhands', ?2)",
                params![format!("ip-b-{idx:02}"), &pid],
            )
            .unwrap();
        }

        let org_res = intro_paths_as_of(
            &conn,
            IntroArgs {
                target: "Stripe",
                kind: None,
                max_hops: 2,
                limit: 10,
            },
            "2026-06-20T00:00:00Z",
        )
        .unwrap();
        assert_eq!(org_res["target"]["kind"], "organization");
        let paths = org_res["paths"].as_array().unwrap();
        // Direct to Maya (current, 72 * 1.0 = 72) outranks Direct to Dan (alumni, 72 * 0.6 = 43).
        assert_eq!(paths[0]["targetPerson"]["id"], "p-maya");
        assert_eq!(paths[0]["overallScore"], 72);
        assert_eq!(paths[0]["targetAffiliation"]["isCurrent"], true);
        let dan_direct = paths
            .iter()
            .find(|p| p["targetPerson"]["id"] == "p-dan" && p["isDirect"] == true)
            .unwrap();
        assert_eq!(dan_direct["overallScore"], 43);
        assert_eq!(dan_direct["targetAffiliation"]["isCurrent"], false);

        // Broadcast (>20 people) must NOT connect Alex -> Zoe.
        let zoe_res = intro_paths_as_of(
            &conn,
            IntroArgs {
                target: "Zoe Kim",
                kind: None,
                max_hops: 2,
                limit: 10,
            },
            "2026-06-20T00:00:00Z",
        )
        .unwrap();
        assert_eq!(zoe_res["count"], 0);
    }

    #[test]
    fn org_fallback_ended_on_current_and_whole_day_recency_match_ts() {
        let conn = brain_schema::open_in_memory().unwrap();
        seed_basic_people(&conn);

        // Link Maya via current_organization_id only (no affiliations row),
        // and Dan via stale is_current=1 + ended_on IS NOT NULL (must be alumni).
        conn.execute_batch(
            "INSERT INTO organizations (id, name) VALUES ('org-linear', 'Linear');
             UPDATE people
               SET current_organization_id = 'org-linear', current_title = 'Engineer'
             WHERE id = 'p-maya';
             INSERT INTO affiliations (id, person_id, organization_id, title, is_current, ended_on)
               VALUES ('aff-stale', 'p-dan', 'org-linear', 'Old Role', 1, '2025-01-01');
             INSERT INTO person_relationships (id, from_person_id, to_person_id, kind, direction, strength) VALUES
               ('r-maya', 'p-maya', 'p-self', 'friend', 'undirected', 4),
               ('r-dan', 'p-dan', 'p-self', 'friend', 'undirected', 4);",
        )
        .unwrap();

        let org_res = intro_paths_as_of(
            &conn,
            IntroArgs {
                target: "Linear",
                kind: Some("organization"),
                max_hops: 2,
                limit: 10,
            },
            "2026-06-20T00:00:00Z",
        )
        .unwrap();
        let paths = org_res["paths"].as_array().unwrap();
        assert_eq!(paths[0]["targetPerson"]["id"], "p-maya");
        assert_eq!(paths[0]["overallScore"], 72);
        assert_eq!(paths[0]["targetAffiliation"]["isCurrent"], true);
        assert_eq!(paths[0]["targetAffiliation"]["title"], "Engineer");

        let dan_direct = paths
            .iter()
            .find(|p| p["targetPerson"]["id"] == "p-dan" && p["isDirect"] == true)
            .unwrap();
        assert_eq!(dan_direct["overallScore"], 43);
        assert_eq!(dan_direct["targetAffiliation"]["isCurrent"], false);

        // Fractional 30.5 days ago floors to 30 whole days -> 1.0 recency multiplier.
        assert_eq!(interaction_recency_multiplier(Some(30.5)), 1.0);
        assert_eq!(interaction_recency_multiplier(Some(31.0)), 0.8);
    }

    #[test]
    fn large_org_over_100_members_preserves_intro_paths_and_existing_edges() {
        let conn = brain_schema::open_in_memory().unwrap();
        seed_basic_people(&conn);

        conn.execute_batch(
            "INSERT INTO organizations (id, name) VALUES ('org-mega', 'MegaCorp');
             INSERT INTO person_relationships (id, from_person_id, to_person_id, kind, direction, strength)
               VALUES ('r-maya', 'p-maya', 'p-self', 'friend', 'undirected', 4);
             INSERT INTO affiliations (id, person_id, organization_id, is_current)
               VALUES ('aff-maya', 'p-maya', 'org-mega', 1),
                      ('aff-sarah', 'p-sarah', 'org-mega', 1);",
        )
        .unwrap();

        for i in 0..103 {
            let pid = format!("p-emp-{i}");
            let aid = format!("aff-emp-{i}");
            let name = format!("Employee {i}");
            conn.execute(
                "INSERT INTO people (id, full_name, is_self) VALUES (?1, ?2, 0)",
                params![&pid, &name],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO affiliations (id, person_id, organization_id, is_current)
                 VALUES (?1, ?2, 'org-mega', 1)",
                params![&aid, &pid],
            )
            .unwrap();
        }

        let res = intro_paths_as_of(
            &conn,
            IntroArgs {
                target: "p-sarah",
                kind: Some("person"),
                max_hops: 2,
                limit: 5,
            },
            "2026-06-20T00:00:00Z",
        )
        .unwrap();
        let paths = res["paths"].as_array().unwrap();
        assert_eq!(paths.len(), 1);
        assert_eq!(paths[0]["hopCount"], 2);
        assert_eq!(paths[0]["connectors"][0]["id"], "p-maya");
        assert_eq!(
            paths[0]["hops"][1]["sharedOrganizations"],
            json!(["MegaCorp"])
        );
    }

    #[test]
    fn intro_rejects_ambiguous_targets_self_and_zero_limit_and_dedupes_org_targets() {
        let conn = brain_schema::open_in_memory().unwrap();
        seed_basic_people(&conn);
        conn.execute_batch(
            "INSERT INTO people (id, full_name, is_self) VALUES
               ('p-alex-2', 'Alex Baldwin', 0),
               ('p-alex-3', 'Alex Gold', 0);
             INSERT INTO organizations (id, name) VALUES ('org-goodwin', 'Goodwin');
             INSERT INTO affiliations (id, person_id, organization_id, is_current) VALUES
               ('a1', 'p-maya', 'org-goodwin', 1),
               ('a2', 'p-sarah', 'org-goodwin', 1);
             INSERT INTO person_relationships (id, from_person_id, to_person_id, kind, direction, strength) VALUES
               ('r1', 'p-maya', 'p-self', 'close_friend', 'undirected', 5),
               ('r2', 'p-maya', 'p-self', 'cofounder', 'undirected', 4),
               ('r3', 'p-maya', 'p-sarah', 'friend', 'undirected', 4),
               ('r4', 'p-dan', 'p-self', 'friend', 'undirected', 4),
               ('r5', 'p-dan', 'p-maya', 'friend', 'undirected', 4);",
        )
        .unwrap();

        // Ambiguous fuzzy name must fail with candidate IDs rather than resolving to self.
        let ambig = intro_paths_as_of(
            &conn,
            IntroArgs {
                target: "Alex",
                kind: None,
                max_hops: 2,
                limit: 5,
            },
            "2026-06-20T00:00:00Z",
        )
        .unwrap_err();
        assert!(ambig.to_string().contains("ambiguous"));
        assert!(ambig.to_string().contains("p-alex-2"));

        // `self` is explicitly rejected.
        let self_err = intro_paths_as_of(
            &conn,
            IntroArgs {
                target: "self",
                kind: None,
                max_hops: 2,
                limit: 5,
            },
            "2026-06-20T00:00:00Z",
        )
        .unwrap_err();
        assert!(self_err.to_string().contains("self"));

        // `--limit 0` is rejected.
        let limit_err = intro_paths_as_of(
            &conn,
            IntroArgs {
                target: "p-sarah",
                kind: Some("person"),
                max_hops: 2,
                limit: 0,
            },
            "2026-06-20T00:00:00Z",
        )
        .unwrap_err();
        assert!(limit_err.to_string().contains("--limit"));

        // Org intro deduplicates per distinct target person (no redundant 2-hop to Maya when direct exists)
        // and includes up to 2 explicit kinds in hop summary.
        let org_res = intro_paths_as_of(
            &conn,
            IntroArgs {
                target: "Goodwin",
                kind: Some("organization"),
                max_hops: 2,
                limit: 5,
            },
            "2026-06-20T00:00:00Z",
        )
        .unwrap();
        let paths = org_res["paths"].as_array().unwrap();
        assert_eq!(paths.len(), 2);
        assert_eq!(paths[0]["targetPerson"]["id"], "p-maya");
        assert_eq!(paths[0]["isDirect"], true);
        let summary = paths[0]["hops"][0]["summary"].as_str().unwrap();
        assert!(summary.contains("Close friend") && summary.contains("Cofounder"));
        assert_eq!(paths[1]["targetPerson"]["id"], "p-sarah");
    }

    #[test]
    fn large_projects_link_seeds_and_existing_pairs_but_not_every_member() {
        let conn = brain_schema::open_in_memory().unwrap();
        seed_basic_people(&conn);
        // Maya reaches self only through a small shared org, and Employee 5 only
        // through an open task, so both must be seeds before the large project is
        // expanded. Dan and Zoe are linked to each other but not to self.
        conn.execute_batch(
            "INSERT INTO organizations (id, name) VALUES ('org-small', 'Small');
             INSERT INTO affiliations (id, person_id, organization_id, is_current) VALUES
               ('aff-self', 'p-self', 'org-small', 1),
               ('aff-maya', 'p-maya', 'org-small', 1);
             INSERT INTO person_relationships (id, from_person_id, to_person_id, kind, direction, strength)
               VALUES ('r-dz', 'p-dan', 'p-zoe', 'friend', 'undirected', 4);
             INSERT INTO projects (id, name) VALUES ('proj-mega', 'Mega');
             INSERT INTO project_people (id, project_id, person_id) VALUES
               ('pp-maya', 'proj-mega', 'p-maya'),
               ('pp-sarah', 'proj-mega', 'p-sarah'),
               ('pp-dan', 'proj-mega', 'p-dan'),
               ('pp-zoe', 'proj-mega', 'p-zoe');",
        )
        .unwrap();
        for i in 0..100 {
            conn.execute(
                "INSERT INTO people (id, full_name) VALUES (?1, ?1)",
                params![format!("p-emp-{i}")],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO project_people (id, project_id, person_id)
                 VALUES (?1, 'proj-mega', ?2)",
                params![format!("pp-emp-{i}"), format!("p-emp-{i}")],
            )
            .unwrap();
        }
        conn.execute_batch(
            "INSERT INTO tasks (id, title, status) VALUES ('t-1', 'Call', 'open');
             INSERT INTO task_people (id, task_id, person_id) VALUES ('tp-1', 't-1', 'p-emp-5');",
        )
        .unwrap();

        let as_of = "2026-06-20T00:00:00Z";
        let projects_between = |focus: Option<&str>, a: &str, b: &str| {
            load_tie_graph(&conn, as_of, focus)
                .unwrap()
                .edges
                .get(&ordered_pair(a, b))
                .map(|edge| edge.shared_projects.clone())
        };
        let mega = Some(vec!["Mega".to_string()]);
        assert_eq!(projects_between(None, "p-maya", "p-sarah"), mega);
        assert_eq!(projects_between(None, "p-emp-5", "p-emp-0"), mega);
        assert_eq!(projects_between(None, "p-dan", "p-zoe"), mega);
        assert_eq!(projects_between(None, "p-emp-0", "p-emp-1"), None);
        assert_eq!(
            projects_between(Some("p-emp-1"), "p-emp-0", "p-emp-1"),
            mega
        );
    }

    #[test]
    fn single_participant_interactions_count_as_one_to_one_with_self() {
        let conn = brain_schema::open_in_memory().unwrap();
        seed_basic_people(&conn);
        conn.execute_batch(
            "INSERT INTO interactions (id, kind, title, occurred_at) VALUES
               ('i-old', 'call', 'Older', '2026-06-01T10:00:00Z'),
               ('i-new', 'call', 'Newer', '2026-06-10T10:00:00Z'),
               ('i-raw', 'call', 'Unlinked', '2026-06-11T10:00:00Z');
             INSERT INTO interaction_participants (id, interaction_id, person_id) VALUES
               ('ip-1', 'i-old', 'p-dan'),
               ('ip-2', 'i-new', 'p-dan');
             INSERT INTO interaction_participants (id, interaction_id, display_name)
               VALUES ('ip-3', 'i-raw', 'Somebody');",
        )
        .unwrap();

        let graph = load_tie_graph(&conn, "2026-06-20T00:00:00Z", None).unwrap();
        assert_eq!(graph.edges.len(), 1);
        let edge = &graph.edges[&ordered_pair("p-self", "p-dan")];
        // Two calls within 30 days at full one-to-one weight: 2 * 1.0 * 18.
        assert_eq!(edge.score, 36);
        assert_eq!(edge.shared_interaction_count, 2);
        assert_eq!(edge.small_group_interaction_count, 2);
        assert_eq!(edge.latest_interaction_title.as_deref(), Some("Newer"));
    }

    #[test]
    fn ambiguous_targets_list_candidates_at_each_match_stage() {
        let conn = brain_schema::open_in_memory().unwrap();
        conn.execute_batch(
            "INSERT INTO people (id, full_name) VALUES
               ('p1', 'Sam Lee'), ('p2', 'Sam Lee'), ('p3', 'Pat Moss'), ('p4', 'Pat Voss');
             INSERT INTO organizations (id, name) VALUES
               ('o1', 'Acme'), ('o2', 'Acme'), ('o3', 'Beta One'), ('o4', 'Beta Two');",
        )
        .unwrap();
        for i in 0..8 {
            conn.execute(
                "INSERT INTO organizations (id, name) VALUES (?1, ?2)",
                params![format!("x{i}"), format!("Unit {i} Group")],
            )
            .unwrap();
        }
        for (target, expected) in [
            ("Sam Lee", "ambiguous person reference 'Sam Lee' matched multiple records: Sam Lee (person:p1), Sam Lee (person:p2); specify by person:<id> or email"),
            ("pat", "ambiguous person reference 'pat' matched multiple records: Pat Moss (person:p3), Pat Voss (person:p4); specify by person:<id> or email"),
            ("oss", "ambiguous person reference 'oss' matched multiple records: Pat Moss (person:p3), Pat Voss (person:p4); specify by person:<id> or email"),
            ("acme", "ambiguous organization reference 'acme' matched multiple records: Acme (organization:o1), Acme (organization:o2); specify by organization:<id> or domain"),
            ("beta", "ambiguous organization reference 'beta' matched multiple records: Beta One (organization:o3), Beta Two (organization:o4); specify by organization:<id> or domain"),
            ("group", "ambiguous organization reference 'group' matched multiple records: Unit 0 Group (organization:x0), Unit 1 Group (organization:x1), Unit 2 Group (organization:x2), Unit 3 Group (organization:x3), Unit 4 Group (organization:x4), Unit 5 Group (organization:x5), and 2 more; specify by organization:<id> or domain"),
            ("organization:zz", "organization 'organization:zz' not found"),
            ("org:", "invalid organization reference 'org:' (empty id)"),
            ("nobody", "could not find a person or organization matching 'nobody'"),
        ] {
            let args = IntroArgs {
                target,
                kind: None,
                max_hops: 2,
                limit: 5,
            };
            let err = intro_paths_value(&conn, args).unwrap_err();
            assert_eq!(err.to_string(), expected);
        }
    }
}
