//! Loads the friend graph: every active person plus one scored edge per pair
//! linked by relationships, interactions, organizations, or projects.

use std::collections::{BTreeMap, HashMap, HashSet};

use rusqlite::{params, Connection};
use serde_json::{json, Value};

use super::score::{finalize_tie_edge, AffiliationRecord, InteractionMeta, PairSignals, TieEdge};
use crate::commands::add::default_strength_for_kind;
use crate::commands::ordered_pair;
use crate::error::CliError;

const MAX_GROUP_INTERACTION_PARTICIPANTS: usize = 20;
const MAX_SHARED_GROUP_CLIQUE_SIZE: usize = 100;

type People = HashMap<String, PersonNode>;
type SignalsByPair = HashMap<(String, String), PairSignals>;

#[derive(Debug, Clone)]
pub(super) struct PersonNode {
    pub(super) id: String,
    pub(super) full_name: String,
    pub(super) headline: Option<String>,
    pub(super) is_self: bool,
    pub(super) current_organization_id: Option<String>,
    pub(super) current_title: Option<String>,
}

pub(super) struct TieGraph {
    pub(super) self_id: Option<String>,
    pub(super) people: HashMap<String, PersonNode>,
    pub(super) edges: HashMap<(String, String), TieEdge>,
}

impl TieGraph {
    pub(super) fn edge(&self, a: &str, b: &str) -> Option<&TieEdge> {
        self.edges.get(&ordered_pair(a, b))
    }

    /// The person's full name, or the id itself if they are not in the graph.
    pub(super) fn person_name(&self, id: &str) -> String {
        self.people
            .get(id)
            .map(|p| p.full_name.clone())
            .unwrap_or_else(|| id.to_string())
    }

    pub(super) fn person_json(&self, id: &str) -> Value {
        json!({
            "id": id,
            "name": self.person_name(id),
            "headline": self.people.get(id).and_then(|p| p.headline.as_deref()),
        })
    }
}

/// Load the graph as of `as_of`. `focus_person_id` is linked to every member of
/// the large groups they belong to, so paths ending at them are complete.
pub(super) fn load_tie_graph(
    conn: &Connection,
    as_of: &str,
    focus_person_id: Option<&str>,
) -> Result<TieGraph, CliError> {
    let (people, self_id) = load_people(conn)?;
    let self_strengths = load_self_strengths(conn, &people)?;

    let mut signals = SignalsByPair::new();
    add_explicit_signals(conn, &people, &mut signals)?;
    add_interaction_signals(conn, as_of, &people, self_id.as_deref(), &mut signals)?;
    if let Some(self_id) = self_id.as_deref() {
        // Pair self with everyone they share open tasks with before expanding
        // groups, so those neighbors count as seeds for the large ones.
        for (person_id, strength) in &self_strengths {
            if person_id != self_id && strength.strength > 0 && strength.open_tasks > 0 {
                signals.entry(ordered_pair(self_id, person_id)).or_default();
            }
        }
    }
    let organizations = load_organization_members(conn, &people)?;
    let projects = load_project_members(conn, &people)?;
    let groups = organizations
        .iter()
        .map(|(org_id, tenures)| SharedGroup {
            members: tenures.keys().map(String::as_str).collect(),
            record: Box::new(move |pair: &mut PairSignals, a: &str, b: &str| {
                pair.record_organization(org_id, &tenures[a], &tenures[b]);
            }),
        })
        .chain(
            projects
                .iter()
                .map(|(project_id, (name, members))| SharedGroup {
                    members: members.iter().map(String::as_str).collect(),
                    record: Box::new(move |pair: &mut PairSignals, _: &str, _: &str| {
                        pair.record_project(project_id, name);
                    }),
                }),
        )
        .collect();
    add_shared_group_signals(groups, self_id.as_deref(), focus_person_id, &mut signals);

    let edges = finalize_edges(&signals, self_id.as_deref(), &self_strengths);
    Ok(TieGraph {
        self_id,
        people,
        edges,
    })
}

/// Active people by id, plus the self person's id.
fn load_people(conn: &Connection) -> Result<(People, Option<String>), CliError> {
    let mut people = People::new();
    let mut self_id: Option<String> = None;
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
    Ok((people, self_id))
}

/// The self person's recorded closeness to someone. It only becomes a floor for
/// their edge when a direct signal exists, so that a broadcast meeting cannot
/// fake a one-hop tie.
struct SelfStrength {
    strength: i64,
    open_tasks: i64,
}

fn load_self_strengths(
    conn: &Connection,
    people: &People,
) -> Result<HashMap<String, SelfStrength>, CliError> {
    let mut self_strengths = HashMap::new();
    let mut stmt = conn.prepare(
        "SELECT person_id, relationship_strength, open_tasks
         FROM relationship_strengths
         WHERE relationship_strength IS NOT NULL",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            SelfStrength {
                strength: row.get(1)?,
                open_tasks: row.get(2)?,
            },
        ))
    })?;
    for row in rows {
        let (person_id, strength) = row?;
        if people.contains_key(&person_id) {
            self_strengths.insert(person_id, strength);
        }
    }
    Ok(self_strengths)
}

/// Explicit `person_relationships` rows between two active people.
fn add_explicit_signals(
    conn: &Connection,
    people: &People,
    signals: &mut SignalsByPair,
) -> Result<(), CliError> {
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
        signals
            .entry(ordered_pair(&from_id, &to_id))
            .or_default()
            .record_explicit(kind, effective, !is_ended);
    }
    Ok(())
}

/// Interactions that happened by `as_of` (undated ones included), by id.
fn load_past_interactions(
    conn: &Connection,
    as_of: &str,
) -> Result<HashMap<String, InteractionMeta>, CliError> {
    let mut interactions = HashMap::new();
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
    Ok(interactions)
}

#[derive(Default)]
struct InteractionParticipants {
    /// Everyone who took part, unlinked and archived attendees included. The
    /// broadcast cutoff and size weight use this count.
    all: HashSet<String>,
    /// Active people only.
    active: HashSet<String>,
}

/// Shared past interactions. A sole participant is taken to have met with self.
fn add_interaction_signals(
    conn: &Connection,
    as_of: &str,
    people: &People,
    self_id: Option<&str>,
    signals: &mut SignalsByPair,
) -> Result<(), CliError> {
    let interactions = load_past_interactions(conn, as_of)?;
    // Ordered by interaction id: the float weights are summed and rounded, so a
    // varying order would change scores between runs.
    let mut participants: BTreeMap<String, InteractionParticipants> = BTreeMap::new();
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
        let (row_id, interaction_id, person_id) = row?;
        if !interactions.contains_key(&interaction_id) {
            continue;
        }
        let entry = participants.entry(interaction_id).or_default();
        entry.all.insert(match &person_id {
            Some(person_id) => format!("p:{person_id}"),
            None => format!("u:{row_id}"),
        });
        if let Some(person_id) = person_id.filter(|id| people.contains_key(id)) {
            entry.active.insert(person_id);
        }
    }

    for (interaction_id, InteractionParticipants { all, active }) in &participants {
        let meta = &interactions[interaction_id];
        if all.len() == 1 {
            if let (Some(self_id), Some(person_id)) = (self_id, active.iter().next()) {
                if person_id != self_id {
                    signals
                        .entry(ordered_pair(self_id, person_id))
                        .or_default()
                        .record_interaction(interaction_id, meta, 2);
                }
            }
            continue;
        }
        if all.len() > MAX_GROUP_INTERACTION_PARTICIPANTS {
            continue;
        }
        let active: Vec<&str> = active.iter().map(String::as_str).collect();
        for_each_pair(&active, |a, b| {
            signals
                .entry(ordered_pair(a, b))
                .or_default()
                .record_interaction(interaction_id, meta, all.len());
        });
    }
    Ok(())
}

/// Call `visit` once for every unordered pair of `ids`.
fn for_each_pair(ids: &[&str], mut visit: impl FnMut(&str, &str)) {
    for (index, a) in ids.iter().enumerate() {
        for b in &ids[index + 1..] {
            visit(a, b);
        }
    }
}

/// Each person's tenures at an organization, by person id.
type Tenures = HashMap<String, Vec<AffiliationRecord>>;

/// Active organizations' members, from `affiliations` and from
/// `people.current_organization_id` where no affiliation row exists.
fn load_organization_members(
    conn: &Connection,
    people: &People,
) -> Result<HashMap<String, Tenures>, CliError> {
    let mut active_org_names: HashMap<String, String> = HashMap::new();
    let mut stmt = conn.prepare("SELECT id, name FROM organizations WHERE archived_at IS NULL")?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    for row in rows {
        let (oid, name) = row?;
        active_org_names.insert(oid, name);
    }

    let mut tenures_by_org: HashMap<String, Tenures> = HashMap::new();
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
        tenures_by_org
            .entry(aff.organization_id.clone())
            .or_default()
            .entry(pid)
            .or_default()
            .push(aff);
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
        let by_person = tenures_by_org.entry(org_id.to_string()).or_default();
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
    Ok(tenures_by_org)
}

/// Active projects' names and members, by project id.
fn load_project_members(
    conn: &Connection,
    people: &People,
) -> Result<HashMap<String, (String, HashSet<String>)>, CliError> {
    let mut people_by_project: HashMap<String, (String, HashSet<String>)> = HashMap::new();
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
    Ok(people_by_project)
}

/// Records a shared membership on the signals between two members.
type RecordMembership<'a> = dyn Fn(&mut PairSignals, &str, &str) + 'a;

/// An organization or project whose members are tied by belonging to it.
struct SharedGroup<'a> {
    members: HashSet<&'a str>,
    record: Box<RecordMembership<'a>>,
}

/// Link the members of each group. Groups up to the clique size link every pair.
/// Larger ones link only seeds (self, self's neighbors, and the focus person) to
/// each member, and otherwise annotate pairs that already exist, which keeps the
/// cost at O(|seeds| * |group| + |pairs|).
fn add_shared_group_signals(
    groups: Vec<SharedGroup<'_>>,
    self_id: Option<&str>,
    focus_person_id: Option<&str>,
    signals: &mut SignalsByPair,
) {
    let (small, large): (Vec<_>, Vec<_>) = groups
        .into_iter()
        .partition(|group| group.members.len() <= MAX_SHARED_GROUP_CLIQUE_SIZE);
    for group in small {
        let members: Vec<&str> = group.members.iter().copied().collect();
        for_each_pair(&members, |a, b| {
            (group.record)(signals.entry(ordered_pair(a, b)).or_default(), a, b);
        });
    }
    if large.is_empty() {
        return;
    }

    // Collected only now, so that neighbors found through small groups count.
    let mut seeds: HashSet<String> = focus_person_id.map(str::to_string).into_iter().collect();
    if let Some(self_id) = self_id {
        seeds.insert(self_id.to_string());
        for (a, b) in signals.keys() {
            if a == self_id {
                seeds.insert(b.clone());
            } else if b == self_id {
                seeds.insert(a.clone());
            }
        }
    }

    for SharedGroup { members, record } in large {
        let group_seeds: HashSet<&str> = seeds
            .iter()
            .map(String::as_str)
            .filter(|seed| members.contains(seed))
            .collect();
        for &seed in &group_seeds {
            for &other in &members {
                // Visit a pair of seeds once, from its smaller id.
                if other == seed || (group_seeds.contains(other) && other < seed) {
                    continue;
                }
                let pair = signals.entry(ordered_pair(seed, other)).or_default();
                record(pair, seed, other);
            }
        }
        for ((a, b), pair) in signals.iter_mut() {
            let (a, b) = (a.as_str(), b.as_str());
            if group_seeds.contains(a) || group_seeds.contains(b) {
                continue;
            }
            if members.contains(a) && members.contains(b) {
                record(pair, a, b);
            }
        }
    }
}

/// Score every pair, dropping those with no positive tie.
fn finalize_edges(
    signals: &SignalsByPair,
    self_id: Option<&str>,
    self_strengths: &HashMap<String, SelfStrength>,
) -> HashMap<(String, String), TieEdge> {
    let mut edges = HashMap::with_capacity(signals.len());
    for (pair, pair_signals) in signals {
        let other_id = match self_id {
            Some(self_id) if pair.0 == self_id => Some(&pair.1),
            Some(self_id) if pair.1 == self_id => Some(&pair.0),
            _ => None,
        };
        let self_floor = other_id
            .and_then(|id| self_strengths.get(id))
            .filter(|known| pair_signals.has_direct_contact() || known.open_tasks > 0)
            .map(|known| known.strength);
        let edge = finalize_tie_edge(pair_signals, self_floor);
        if edge.score > 0 {
            edges.insert(pair.clone(), edge);
        }
    }
    edges
}
