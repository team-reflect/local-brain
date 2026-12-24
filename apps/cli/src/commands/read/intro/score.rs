//! Deterministic pairwise tie strength and path scoring, kept in step with
//! `packages/core/src/domains/relationships/strength.ts`.

use std::collections::{BTreeMap, HashMap};

#[derive(Debug, Clone)]
pub(super) struct AffiliationRecord {
    pub(super) organization_id: String,
    pub(super) organization_name: String,
    pub(super) is_current: bool,
    pub(super) started_on: Option<String>,
    pub(super) ended_on: Option<String>,
}

/// A past interaction, ranked by recency (0 is the newest).
pub(super) struct InteractionMeta {
    pub(super) title: Option<String>,
    pub(super) days_ago: Option<f64>,
    pub(super) rank: usize,
}

/// Everything known to connect one pair of people, before scoring.
#[derive(Debug, Default)]
pub(super) struct PairSignals {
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

impl PairSignals {
    /// True when an explicit relationship or a counted interaction links the pair.
    pub(super) fn has_direct_contact(&self) -> bool {
        self.active_explicit_max.is_some()
            || self.ended_explicit_max.is_some()
            || self.shared_interaction_count > 0
    }

    /// Record an explicit relationship, keeping the best strength per kind and
    /// preferring an active one over an ended one.
    pub(super) fn record_explicit(&mut self, kind: String, effective: i64, is_active: bool) {
        self.explicit_kinds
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
        let max = if is_active {
            &mut self.active_explicit_max
        } else {
            &mut self.ended_explicit_max
        };
        *max = Some(max.map_or(effective, |cur| cur.max(effective)));
    }

    /// Count one shared interaction that `size` people took part in.
    pub(super) fn record_interaction(&mut self, id: &str, meta: &InteractionMeta, size: usize) {
        self.weighted_interactions +=
            interaction_size_weight(size) * interaction_recency_multiplier(meta.days_ago);
        self.shared_interaction_count += 1;
        if size <= 4 {
            self.small_group_interaction_count += 1;
        }
        if self.latest_interaction_id.is_none() || meta.rank < self.latest_interaction_rank {
            self.latest_interaction_rank = meta.rank;
            self.latest_interaction_id = Some(id.to_string());
            self.latest_interaction_title = meta.title.clone();
        }
    }

    /// Record a shared organization at the strongest overlap between any two of
    /// the pair's tenures there.
    pub(super) fn record_organization(
        &mut self,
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
            self.org_points_by_org
                .insert(org_id.to_string(), (best_pts, org_name, best_both_current));
        }
    }

    pub(super) fn record_project(&mut self, project_id: &str, project_name: &str) {
        self.shared_projects
            .insert(project_id.to_string(), project_name.to_string());
    }
}

/// The scored tie between two people, with the evidence shown for a hop.
#[derive(Debug, Clone)]
pub(super) struct TieEdge {
    pub(super) score: i64,
    pub(super) strength: i64,
    pub(super) summary: String,
    pub(super) explicit_kinds: Vec<String>,
    pub(super) shared_interaction_count: usize,
    pub(super) small_group_interaction_count: usize,
    pub(super) latest_interaction_id: Option<String>,
    pub(super) latest_interaction_title: Option<String>,
    pub(super) shared_organizations: Vec<String>,
    pub(super) shared_projects: Vec<String>,
}

pub(super) fn score_to_strength(score: i64) -> i64 {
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

pub(super) fn interaction_recency_multiplier(days_ago: Option<f64>) -> f64 {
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

pub(super) fn finalize_tie_edge(
    signals: &PairSignals,
    self_strength_floor: Option<i64>,
) -> TieEdge {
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

pub(super) fn score_1_hop(h1: f64, target_weight: f64) -> i64 {
    (h1 * target_weight).round() as i64
}

pub(super) fn score_2_hop(h1: f64, h2: f64, target_weight: f64) -> i64 {
    let min_h = h1.min(h2);
    if min_h <= 0.0 {
        return 0;
    }
    let blended = 0.65 * (h1 * h2).sqrt() + 0.35 * min_h;
    (0.85 * blended * target_weight).round() as i64
}

pub(super) fn score_3_hop(h1: f64, h2: f64, h3: f64, target_weight: f64) -> i64 {
    let min_h = h1.min(h2).min(h3);
    if min_h <= 0.0 {
        return 0;
    }
    let blended = 0.65 * (h1 * h2 * h3).cbrt() + 0.35 * min_h;
    (0.65 * blended * target_weight).round() as i64
}
