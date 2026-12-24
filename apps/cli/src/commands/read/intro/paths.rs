//! Ranks one- to three-hop paths from self to the target people.

use std::collections::{HashMap, HashSet};

use rusqlite::{params, Connection};

use super::graph::{PersonNode, TieGraph};
use super::score::{score_1_hop, score_2_hop, score_3_hop, score_to_strength};
use crate::error::CliError;

const MIN_MULTI_HOP_EDGE_SCORE: i64 = 5;

#[derive(Debug, Clone)]
pub(super) struct TargetAffiliation {
    pub(super) organization_id: String,
    pub(super) organization_name: String,
    pub(super) title: Option<String>,
    pub(super) role: Option<String>,
    pub(super) is_current: bool,
}

#[derive(Debug, Clone)]
pub(super) struct TargetEntry {
    pub(super) person_id: String,
    pub(super) weight: f64,
    pub(super) affiliation: Option<TargetAffiliation>,
}

#[derive(Debug, Clone)]
pub(super) struct RankedPath {
    pub(super) node_ids: Vec<String>,
    pub(super) hop_count: usize,
    pub(super) overall_score: i64,
    pub(super) strength: i64,
    pub(super) target_affiliation: Option<TargetAffiliation>,
}

/// The people to reach at an organization: current members at full weight, then
/// alumni at a discount.
pub(super) fn load_org_targets(
    conn: &Connection,
    org_id: &str,
    org_name: &str,
    people: &HashMap<String, PersonNode>,
    self_id: &str,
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
        if pid == self_id || !people.contains_key(&pid) || !seen.insert(pid.clone()) {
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
            person.id != self_id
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

/// The best `limit` paths seen so far: score descending, then fewer hops, then ids.
struct BoundedRankedPaths {
    items: Vec<RankedPath>,
    limit: usize,
}

impl BoundedRankedPaths {
    fn new(limit: usize) -> Self {
        Self {
            items: Vec::with_capacity(limit + 1),
            limit,
        }
    }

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

    fn consider(&mut self, overall: i64, hops: &[&str], affiliation: &Option<TargetAffiliation>) {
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

/// Rank the best paths from self to `targets`, keeping at most `limit`. With
/// `best_per_target`, each target contributes only its single best path.
pub(super) fn rank_paths(
    graph: &TieGraph,
    self_id: &str,
    targets: &[TargetEntry],
    best_per_target: bool,
    max_hops: usize,
    limit: usize,
) -> Vec<RankedPath> {
    let neighbors = neighbors_by_score(graph);
    let mut ranked = BoundedRankedPaths::new(limit);
    for target in targets {
        if best_per_target {
            let mut best = BoundedRankedPaths::new(1);
            consider_target(graph, &neighbors, self_id, target, max_hops, &mut best);
            for path in best.items {
                let hops: Vec<&str> = path.node_ids.iter().map(String::as_str).collect();
                ranked.consider(path.overall_score, &hops, &path.target_affiliation);
            }
        } else {
            consider_target(graph, &neighbors, self_id, target, max_hops, &mut ranked);
        }
    }
    ranked.items
}

type Neighbors<'a> = HashMap<&'a str, Vec<(&'a str, i64)>>;

/// Each person's ties, strongest first, then by neighbor id.
fn neighbors_by_score(graph: &TieGraph) -> Neighbors<'_> {
    let mut neighbors = Neighbors::new();
    for ((a, b), edge) in &graph.edges {
        neighbors.entry(a).or_default().push((b, edge.score));
        neighbors.entry(b).or_default().push((a, edge.score));
    }
    for ties in neighbors.values_mut() {
        ties.sort_by(|x, y| y.1.cmp(&x.1).then_with(|| x.0.cmp(y.0)));
    }
    neighbors
}

/// Offer every path from self to one target to `ranked`.
fn consider_target(
    graph: &TieGraph,
    neighbors: &Neighbors<'_>,
    self_id: &str,
    target: &TargetEntry,
    max_hops: usize,
    ranked: &mut BoundedRankedPaths,
) {
    let ties_of = |id: &str| neighbors.get(id).map(Vec::as_slice).unwrap_or(&[]);
    let edge_score = |a: &str, b: &str| graph.edge(a, b).map(|edge| edge.score);
    let self_neighbors = ties_of(self_id);
    let tid = target.person_id.as_str();
    let w = target.weight;

    // 1-hop (direct).
    if let Some(h1) = edge_score(self_id, tid) {
        let overall = score_1_hop(h1 as f64, w);
        ranked.consider(overall, &[self_id, tid], &target.affiliation);
    }

    // 2-hop (one connector).
    if max_hops >= 2 {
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
                ranked.consider(overall, &[self_id, mid, tid], &target.affiliation);
            }
        }
    }

    // 3-hop (two connectors): exact branch-and-bound pruning using sorted
    // neighbor scores and monotonic `score_3_hop` so no optimal path is dropped.
    if max_hops >= 3 {
        let mut target_neighbors: HashMap<&str, i64> = HashMap::new();
        let mut max_h3: i64 = 0;
        for &(n, s) in ties_of(tid) {
            if s < MIN_MULTI_HOP_EDGE_SCORE {
                break;
            }
            if n != self_id {
                target_neighbors.insert(n, s);
                max_h3 = max_h3.max(s);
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
                    < ranked.min_score_for_three_hop()
                {
                    break;
                }
                let m1_neighbors = ties_of(m1);
                for &(m2, h2) in m1_neighbors {
                    if h2 < MIN_MULTI_HOP_EDGE_SCORE {
                        break;
                    }
                    if m2 == self_id || m2 == m1 || m2 == tid {
                        continue;
                    }
                    if score_3_hop(h1 as f64, h2 as f64, max_h3 as f64, w)
                        < ranked.min_score_for_three_hop()
                    {
                        break;
                    }
                    let Some(&h3) = target_neighbors.get(m2) else {
                        continue;
                    };
                    let overall = score_3_hop(h1 as f64, h2 as f64, h3 as f64, w);
                    ranked.consider(overall, &[self_id, m1, m2, tid], &target.affiliation);
                }
            }
        }
    }
}
