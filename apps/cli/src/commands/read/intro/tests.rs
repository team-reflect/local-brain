use std::collections::HashSet;

use rusqlite::{params, Connection};
use serde_json::json;

use super::graph::{load_tie_graph, TieGraph};
use super::score::{interaction_recency_multiplier, score_3_hop};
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
fn interaction_points_do_not_depend_on_map_order() {
    let conn = brain_schema::open_in_memory().unwrap();
    seed_basic_people(&conn);
    // Weights 0.6 + 0.075 + 0.075 sum to either side of 0.75 depending on the
    // order, and 0.75 * 18 = 13.5 then rounds to 13 or 14.
    conn.execute_batch(
        "INSERT INTO interactions (id, kind, occurred_at) VALUES
           ('int-1', 'meeting', '2026-02-01T10:00:00Z'),
           ('int-2', 'meeting', '2024-02-01T10:00:00Z'),
           ('int-3', 'meeting', '2024-02-02T10:00:00Z');
         INSERT INTO interaction_participants (id, interaction_id, person_id)
           SELECT i.id || p.id, i.id, p.id FROM interactions i, people p
           WHERE p.id IN ('p-maya', 'p-sarah');
         INSERT INTO interaction_participants (id, interaction_id, display_name)
           SELECT i.id || g.value, i.id, g.value FROM interactions i, json_each('[1,2,3]') g
           WHERE i.id <> 'int-1';",
    )
    .unwrap();
    let scores: HashSet<i64> = (0..60)
        .map(|_| {
            let TieGraph { edges, .. } =
                load_tie_graph(&conn, "2026-06-20T00:00:00Z", None).unwrap();
            edges[&ordered_pair("p-maya", "p-sarah")].score
        })
        .collect();
    assert_eq!(scores.len(), 1, "{scores:?}");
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
