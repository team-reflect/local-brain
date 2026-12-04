use crate::common::*;

#[test]
fn search_finds_added_records_by_full_text() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "meeting",
            "--title",
            "Kickoff",
            "--text",
            "We discussed the Northwind partnership proposal.",
        ],
    );
    let org = run_json(
        &db,
        &[
            "--json",
            "add",
            "organization",
            "--name",
            "Northwind Partnership",
        ],
    );
    let org_id = org["id"].as_str().unwrap();
    run_json(
        &db,
        &[
            "--json",
            "enrich",
            "organization",
            org_id,
            "--summary",
            "Northwind Partnership is a distribution relationship.",
        ],
    );
    let results = run_json(&db, &["--json", "search", "partnership"]);
    let hits = results["results"].as_array().unwrap();
    assert!(hits
        .iter()
        .any(|h| h["kind"] == "interaction" && h["title"] == "Kickoff"));
    let org_hits = hits
        .iter()
        .filter(|h| h["kind"] == "organization" && h["id"] == org_id)
        .count();
    assert_eq!(org_hits, 1);
}

#[test]
fn retrieve_and_get_records_load_bounded_agent_context() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "meeting",
            "--title",
            "Northwind kickoff archive",
            "--occurred-at",
            "2025-01-10T15:00:00Z",
            "--summary",
            "Archived partnership launch discussion.",
            "--text",
            "The Northwind launch plan remained in archive history.",
        ],
    );
    let interaction = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "meeting",
            "--title",
            "Northwind kickoff",
            "--occurred-at",
            "2026-06-10T15:00:00Z",
            "--summary",
            "Partnership launch discussion.",
            "--text",
            "We discussed the Northwind launch plan and assigned follow-up owners.",
            "--participant",
            "attendee:Maya Chen <maya@example.com>",
        ],
    );
    let interaction_id = interaction["id"].as_str().unwrap();

    let retrieve = run_json(
        &db,
        &["--json", "retrieve", "Northwind launch", "--limit", "10"],
    );
    assert_eq!(retrieve["mode"], "lexical");
    assert_eq!(retrieve["semanticAvailable"], false);
    let scores = retrieve["hits"]
        .as_array()
        .unwrap()
        .iter()
        .map(|hit| hit["score"].as_f64().unwrap())
        .collect::<Vec<_>>();
    assert!(
        scores.windows(2).all(|pair| pair[0] >= pair[1]),
        "default relevance results should be ordered by the reported score"
    );
    let hit = retrieve["hits"]
        .as_array()
        .unwrap()
        .iter()
        .find(|hit| hit["recordType"] == "interaction" && hit["recordId"] == interaction_id)
        .expect("retrieve should return the interaction chunk");
    assert_eq!(hit["recordRef"], format!("interaction:{interaction_id}"));
    let chunk_id = hit["chunkId"].as_str().unwrap();

    let record_ref = format!("interaction:{interaction_id}");
    let context = run_json(
        &db,
        &[
            "--json",
            "get-records",
            &record_ref,
            "--chunk",
            chunk_id,
            "--max-chars",
            "80",
        ],
    );
    let record = &context["records"][0];
    assert_eq!(record["found"], true);
    assert_eq!(record["recordRef"], record_ref);
    assert_eq!(record["title"], "Northwind kickoff");
    assert_eq!(record["metadata"], serde_json::json!({}));
    assert!(record["chunks"][0]["text"]
        .as_str()
        .unwrap()
        .contains("Northwind launch plan"));

    let unicode = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "note",
            "--title",
            "Unicode note",
            "--text",
            "éééééééé",
        ],
    );
    let unicode_ref = format!("interaction:{}", unicode["id"].as_str().unwrap());
    let unicode_context = run_json(
        &db,
        &["--json", "get-records", &unicode_ref, "--max-chars", "5"],
    );
    let unicode_text = unicode_context["records"][0]["chunks"][0]["text"]
        .as_str()
        .unwrap();
    assert_eq!(unicode_text.chars().count(), 5);
}

#[test]
fn retrieve_browses_recent_filtered_records_without_query() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let old_email = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Old email",
            "--occurred-at",
            "2026-05-01T10:00:00Z",
            "--text",
            "Old filtered email body.",
        ],
    );
    let new_email = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "New email",
            "--occurred-at",
            "2026-06-20T10:00:00Z",
            "--text",
            "New filtered email body.",
        ],
    );
    run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "meeting",
            "--title",
            "New meeting",
            "--occurred-at",
            "2026-06-21T10:00:00Z",
            "--text",
            "Meeting body.",
        ],
    );

    let retrieve = run_json(
        &db,
        &[
            "--json",
            "retrieve",
            "--record-type",
            "interaction",
            "--kind",
            "email",
            "--after",
            "2026-06-01",
            "--sort",
            "recency",
        ],
    );
    assert_eq!(retrieve["mode"], "browse");
    let hits = retrieve["hits"].as_array().unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["recordId"], new_email["id"]);
    assert_ne!(hits[0]["recordId"], old_email["id"]);
}

#[test]
fn search_finds_tagged_records_by_hash_filter_and_plain_tag_name() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let tagged = run_json(
        &db,
        &[
            "--json",
            "add",
            "document",
            "--title",
            "Travel receipt",
            "--text",
            "Hotel receipt and budget details.",
        ],
    );
    let untagged = run_json(
        &db,
        &[
            "--json",
            "add",
            "document",
            "--title",
            "Office receipt",
            "--text",
            "Office receipt and budget details.",
        ],
    );
    let tagged_no_text_match = run_json(
        &db,
        &[
            "--json",
            "add",
            "document",
            "--title",
            "Travel itinerary",
            "--text",
            "Packing list and flight details.",
        ],
    );
    let tagged_ref = format!("document:{}", tagged["id"].as_str().unwrap());
    let tagged_no_text_ref = format!("document:{}", tagged_no_text_match["id"].as_str().unwrap());
    run_json(
        &db,
        &[
            "--json",
            "tag",
            "ensure",
            "--name",
            "Project Alpha",
            "--slug",
            "project-alpha",
        ],
    );
    run_json(
        &db,
        &[
            "--json",
            "tag",
            "attach",
            "--tag",
            "project-alpha",
            "--record",
            &tagged_ref,
        ],
    );
    run_json(
        &db,
        &[
            "--json",
            "tag",
            "attach",
            "--tag",
            "project-alpha",
            "--record",
            &tagged_no_text_ref,
        ],
    );

    let by_hash = run_json(&db, &["--json", "search", "#project-alpha"]);
    let by_hash_hits = by_hash["results"].as_array().unwrap();
    assert!(by_hash_hits.iter().any(|h| h["kind"] == "document"
        && h["id"] == tagged["id"]
        && h["snippet"] == "Tagged #project-alpha"));
    let tagged_hash_hit = by_hash_hits
        .iter()
        .find(|h| h["id"] == tagged["id"])
        .expect("tagged document should be returned");
    assert!(
        tagged_hash_hit["score"].as_f64().unwrap() > 0.58,
        "tag hits should blend recency instead of using the old flat score"
    );
    assert!(!by_hash_hits.iter().any(|h| h["id"] == untagged["id"]));

    let by_name = run_json(&db, &["--json", "search", "Project Alpha"]);
    assert!(by_name["results"]
        .as_array()
        .unwrap()
        .iter()
        .any(|h| h["id"] == tagged["id"]));

    let constrained = run_json(&db, &["--json", "search", "receipt #project-alpha"]);
    let constrained_hits = constrained["results"].as_array().unwrap();
    assert!(constrained_hits.iter().any(|h| h["id"] == tagged["id"]));
    assert!(!constrained_hits.iter().any(|h| h["id"] == untagged["id"]));
    assert!(!constrained_hits
        .iter()
        .any(|h| h["id"] == tagged_no_text_match["id"]));
}

#[test]
fn graph_is_centered_and_typed() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    run_json(&db, &["--json", "add", "task", "--title", "T"]);
    Connection::open(&db)
        .unwrap()
        .execute(
            "INSERT INTO people (id, full_name, is_self) VALUES ('self', 'You', 1)",
            [],
        )
        .unwrap();
    let person = run_json(&db, &["--json", "add", "person", "--full-name", "Ada"]);
    let interaction = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "meeting",
            "--title",
            "Catchup",
            "--link",
            &format!("person:{}", person["id"].as_str().unwrap()),
        ],
    );
    let raw_interaction = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Raw sender",
            "--participant",
            "from:Raw Sender <raw@example.com>",
        ],
    );
    Connection::open(&db)
        .unwrap()
        .execute_batch(&format!(
            "INSERT INTO memories (id, claim) VALUES ('mem-from-interaction', 'Ada likes graphs');
             INSERT INTO memory_links (id, memory_id, record_type, record_id)
             VALUES ('ml-from-interaction', 'mem-from-interaction', 'interaction', '{}');
             INSERT INTO memories (id, claim) VALUES ('mem-from-raw-interaction', 'Raw sender likes graphs');
             INSERT INTO memory_links (id, memory_id, record_type, record_id)
             VALUES ('ml-from-raw-interaction', 'mem-from-raw-interaction', 'interaction', '{}');
             INSERT INTO memories (id, claim) VALUES ('mem-from-missing-interaction', 'Missing interaction');
             INSERT INTO memory_links (id, memory_id, record_type, record_id)
             VALUES ('ml-from-missing-interaction', 'mem-from-missing-interaction', 'interaction', 'missing-interaction');",
            interaction["id"].as_str().unwrap(),
            raw_interaction["id"].as_str().unwrap()
        ))
        .unwrap();
    let graph = run_json(&db, &["--json", "graph", "--center", "self"]);
    assert!(graph["nodes"].is_array());
    assert!(graph["edges"].is_array());
    assert!(graph.get("truncatedKinds").is_none());
    assert!(!graph["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .any(|node| node["kind"] == "interaction"));
    assert!(graph["edges"].as_array().unwrap().iter().any(|edge| {
        edge["kind"] == "interaction"
            && edge["weight"] == 1
            && edge["interactionId"] == interaction["id"]
    }));
    assert!(graph["edges"].as_array().unwrap().iter().any(|edge| {
        edge["kind"] == "memory"
            && edge["source"] == "mem-from-interaction"
            && edge["target"] == person["id"]
    }));
    assert!(graph["edges"].as_array().unwrap().iter().any(|edge| {
        edge["kind"] == "memory"
            && edge["source"] == "mem-from-raw-interaction"
            && edge["target"] == "self"
    }));
    assert!(!graph["edges"].as_array().unwrap().iter().any(|edge| {
        edge["kind"] == "memory"
            && edge["source"] == "mem-from-missing-interaction"
            && edge["target"] == "self"
    }));
}

#[test]
fn graph_does_not_cap_dense_node_kinds() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let mut ids = Vec::new();

    for index in 0..75 {
        let person = run_json(
            &db,
            &[
                "--json",
                "add",
                "person",
                "--full-name",
                &format!("Graph Person {index:02}"),
            ],
        );
        ids.push(person["id"].as_str().unwrap().to_string());
    }

    let graph = run_json(&db, &["--json", "graph", "--center", "self"]);
    let nodes = graph["nodes"].as_array().unwrap();
    let node_ids: std::collections::HashSet<&str> = nodes
        .iter()
        .filter_map(|node| node["id"].as_str())
        .collect();

    for id in &ids {
        assert!(node_ids.contains(id.as_str()), "graph omitted {id}");
    }
}

#[test]
fn relationships_graph_show_unlink_and_intro_end_to_end() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);

    run_json(
        &db,
        &[
            "--json",
            "self",
            "set",
            "--full-name",
            "Alex Self",
            "--email",
            "alex@example.com",
        ],
    );
    let maya = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Maya Chen",
            "--email",
            "maya@example.com",
        ],
    );
    let sarah = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Sarah Lin",
            "--email",
            "sarah@example.com",
        ],
    );
    let org = run_json(&db, &["--json", "add", "organization", "--name", "Stripe"]);
    let maya_id = maya["id"].as_str().unwrap();
    let sarah_id = sarah["id"].as_str().unwrap();
    let org_id = org["id"].as_str().unwrap();

    run_json(
        &db,
        &[
            "--json",
            "affiliate",
            "--person",
            sarah_id,
            "--org",
            org_id,
            "--title",
            "VP Engineering",
            "--current",
        ],
    );

    // Add explicit relationships via CLI.
    let rel1 = run_json(
        &db,
        &[
            "--json",
            "add",
            "relationship",
            "--from",
            "self",
            "--to",
            "Maya Chen",
            "--kind",
            "close_friend",
            "--notes",
            "Trusted friend",
        ],
    );
    assert_eq!(rel1["created"], true);
    assert_eq!(rel1["effectiveStrength"], 5);

    let rel2 = run_json(
        &db,
        &[
            "--json",
            "add",
            "relationship",
            "--from",
            "Maya Chen",
            "--to",
            "Sarah Lin",
            "--kind",
            "cofounder",
            "--strength",
            "5",
            "--notes",
            "Built previous startup together",
        ],
    );
    assert_eq!(rel2["created"], true);

    // `show person` includes relationships array and explicit strength boost.
    let shown_maya = run_json(&db, &["--json", "show", "person", "Maya Chen"]);
    assert_eq!(shown_maya["relationshipStrength"], 5);
    let maya_rels = shown_maya["relationships"].as_array().unwrap();
    assert_eq!(maya_rels.len(), 2);
    assert!(maya_rels
        .iter()
        .any(|r| r["otherPersonId"] == sarah_id && r["kind"] == "cofounder" && r["strength"] == 5));

    // Seed a 21-person broadcast meeting so we verify `brain graph` skips broadcast interaction edges.
    {
        let conn = Connection::open(&db).unwrap();
        conn.execute(
            "INSERT INTO interactions (id, kind, title, occurred_at)
             VALUES ('int-broadcast', 'meeting', 'Company All Hands', '2026-06-15T10:00:00Z')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO interaction_participants (id, interaction_id, person_id)
             VALUES ('ip-bc-1', 'int-broadcast', ?1), ('ip-bc-2', 'int-broadcast', ?2)",
            rusqlite::params![maya_id, sarah_id],
        )
        .unwrap();
        for idx in 0..19 {
            let pid = format!("p-bc-{idx:02}");
            conn.execute("INSERT INTO people (id, full_name) VALUES (?1, ?1)", [&pid])
                .unwrap();
            conn.execute(
                "INSERT INTO interaction_participants (id, interaction_id, person_id)
                 VALUES (?1, 'int-broadcast', ?2)",
                rusqlite::params![format!("ip-bc-extra-{idx:02}"), &pid],
            )
            .unwrap();
        }
    }

    // `brain graph` includes `relationshipStrength` on person nodes, explicit `relationship` edges,
    // and omits the >20-participant broadcast interaction edge.
    let graph = run_json(&db, &["--json", "graph", "--center", "self"]);
    let maya_node = graph["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["id"] == maya_id)
        .unwrap();
    assert_eq!(maya_node["relationshipStrength"], 5);
    let edges = graph["edges"].as_array().unwrap();
    assert!(edges.iter().any(|e| {
        e["kind"] == "relationship"
            && e["relationshipKind"] == "cofounder"
            && e["strength"] == 5
            && e["notes"] == "Built previous startup together"
    }));
    assert!(
        !edges
            .iter()
            .any(|e| e["kind"] == "interaction" && e["interactionId"] == "int-broadcast"),
        "broadcast interaction (>20 participants) must be excluded from graph interaction edges"
    );

    // `brain intro` finds 2-hop warm intro to Sarah and to Stripe.
    let intro_person = run_json(&db, &["--json", "intro", "Sarah Lin", "--max-hops", "2"]);
    assert_eq!(intro_person["target"]["kind"], "person");
    assert_eq!(intro_person["count"], 1);
    assert_eq!(intro_person["paths"][0]["connectors"][0]["id"], maya_id);
    assert_eq!(intro_person["paths"][0]["overallScore"], 77); // round(0.85 * 90) = 77

    let intro_org = run_json(&db, &["--json", "intro", "Stripe", "--max-hops", "2"]);
    assert_eq!(intro_org["target"]["kind"], "organization");
    assert_eq!(intro_org["count"], 1);
    assert_eq!(intro_org["paths"][0]["targetPerson"]["id"], sarah_id);
    assert_eq!(
        intro_org["paths"][0]["targetAffiliation"]["title"],
        "VP Engineering"
    );

    // Human-readable output succeeds cleanly.
    let human = run(&db, &["intro", "Sarah Lin"]);
    assert!(human.status.success());
    let stdout = String::from_utf8_lossy(&human.stdout);
    assert!(stdout.contains("Maya Chen -> Sarah Lin"));

    // `brain unlink person:A person:B` deletes the explicit relationship and writes provenance.
    let unlinked = run_json(
        &db,
        &[
            "--json",
            "unlink",
            &format!("person:{maya_id}"),
            &format!("person:{sarah_id}"),
            "--reason",
            "no longer cofounders",
        ],
    );
    assert_eq!(unlinked["rowsRemoved"], 1);

    let after_unlink = run_json(&db, &["--json", "intro", "Sarah Lin", "--max-hops", "2"]);
    assert_eq!(after_unlink["count"], 0);
}
