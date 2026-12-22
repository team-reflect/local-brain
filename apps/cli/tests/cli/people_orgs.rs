use crate::common::*;

#[test]
fn add_person_dedupes_and_returns_contact_fields() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let first = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Maya Chen",
            "--preferred-name",
            "Maya",
            "--email",
            "MAYA@EXAMPLE.COM",
            "--phone",
            "+1 555 0100",
            "--headline",
            "Designer",
            "--location",
            "Austin",
            "--notes",
            "Imported from a contact export.",
        ],
    );
    assert_eq!(first["kind"], "person");
    assert_eq!(first["isDuplicate"], false);

    let second = run_json(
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
    assert_eq!(second["isDuplicate"], true);
    assert_eq!(second["id"], first["id"]);

    let same_name_other_email = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Maya Chen",
            "--email",
            "other-maya@example.com",
        ],
    );
    assert_eq!(same_name_other_email["isDuplicate"], false);
    assert_ne!(same_name_other_email["id"], first["id"]);

    let by_name = run_json(
        &db,
        &["--json", "add", "person", "--full-name", "Maya   Chen"],
    );
    assert_eq!(by_name["isDuplicate"], true);
    assert_eq!(by_name["id"], first["id"]);

    let search = run_json(&db, &["--json", "search", "Maya"]);
    assert!(search["results"]
        .as_array()
        .unwrap()
        .iter()
        .any(|h| h["kind"] == "person" && h["title"] == "Maya Chen"));

    let id = first["id"].as_str().unwrap();
    let shown = run_json(&db, &["--json", "show", "person", id]);
    assert_eq!(shown["title"], "Maya Chen");
    assert_eq!(shown["preferredName"], "Maya");
    assert_eq!(shown["primaryEmail"], "MAYA@EXAMPLE.COM");
    assert_eq!(shown["primaryPhone"], "+1 555 0100");
    assert_eq!(shown["subtitle"], "Designer");
    assert_eq!(shown["location"], "Austin");
    assert_eq!(shown["relationshipStrength"], Value::Null);

    let sparse = run_json(
        &db,
        &["--json", "add", "person", "--full-name", "Jordan Lee"],
    );
    let enriched = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Jordan   Lee",
            "--email",
            "JORDAN@EXAMPLE.COM",
            "--phone",
            "+1 555 0200",
            "--headline",
            "Investor",
            "--location",
            "New York",
            "--summary",
            "Met through a contact export.",
            "--notes",
            "Prefers concise updates.",
        ],
    );
    assert_eq!(enriched["isDuplicate"], true);
    assert_eq!(enriched["id"], sparse["id"]);
    let enriched_id = sparse["id"].as_str().unwrap();
    let enriched_shown = run_json(&db, &["--json", "show", "person", enriched_id]);
    assert_eq!(enriched_shown["primaryEmail"], "JORDAN@EXAMPLE.COM");
    assert_eq!(enriched_shown["primaryPhone"], "+1 555 0200");
    assert_eq!(enriched_shown["subtitle"], "Investor");
    assert_eq!(enriched_shown["location"], "New York");
    assert_eq!(enriched_shown["summary"], "Met through a contact export.");
    assert_eq!(enriched_shown["notes"], "Prefers concise updates.");

    let ascii_name = run_json(
        &db,
        &["--json", "add", "person", "--full-name", "Renee Muller"],
    );
    let accented_name = run_json(
        &db,
        &["--json", "add", "person", "--full-name", "Renée Müller"],
    );
    assert_eq!(accented_name["isDuplicate"], true);
    assert_eq!(accented_name["id"], ascii_name["id"]);
}

#[test]
fn add_project_dedupes_by_source_identity_and_name() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    run_json(
        &db,
        &[
            "--json", "source", "ensure", "--slug", "gmail", "--name", "Gmail",
        ],
    );

    let first = run_json(
        &db,
        &[
            "--json",
            "add",
            "project",
            "--name",
            "Everlywell Integration",
            "--summary",
            "PWN Labs Module go-live context.",
            "--source",
            "gmail",
            "--external-kind",
            "thread-cluster",
            "--external-id",
            "everlywell-integration",
        ],
    );
    assert_eq!(first["kind"], "project");
    assert_eq!(first["isDuplicate"], false);

    let by_identity = run_json(
        &db,
        &[
            "--json",
            "add",
            "project",
            "--name",
            "Different Name",
            "--source",
            "gmail",
            "--external-kind",
            "thread-cluster",
            "--external-id",
            "everlywell-integration",
        ],
    );
    assert_eq!(by_identity["isDuplicate"], true);
    assert_eq!(by_identity["id"], first["id"]);

    let by_name = run_json(
        &db,
        &[
            "--json",
            "add",
            "project",
            "--name",
            " Everlywell   Integration ",
        ],
    );
    assert_eq!(by_name["isDuplicate"], true);
    assert_eq!(by_name["id"], first["id"]);
}

#[test]
fn add_project_links_task_through_task_project_id() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let task = run_json(
        &db,
        &["--json", "add", "task", "--title", "Draft launch brief"],
    );
    let task_link = format!("task:{}", task["id"].as_str().unwrap());

    let project = run_json(
        &db,
        &[
            "--json", "add", "project", "--name", "Apollo", "--link", &task_link,
        ],
    );

    let conn = Connection::open(&db).unwrap();
    let project_id: String = conn
        .query_row(
            "SELECT project_id FROM tasks WHERE id = ?1",
            [task["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(project_id, project["id"].as_str().unwrap());
}

#[test]
fn add_person_stores_handles_and_external_identity() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let first = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Robin Spencer",
            "--email",
            "Robin@Example.com",
            "--email",
            "r.spencer@example.com",
            "--phone",
            "+1 555 0101",
            "--phone",
            "(555) 0102",
            "--source",
            "google_people",
            "--external-id",
            "people/c123",
            "--original-url",
            "https://contacts.google.com/person/c123",
        ],
    );
    assert_eq!(first["isDuplicate"], false);

    let second = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Robin Spencer",
            "--email",
            "robin@example.com",
            "--source",
            "google_people",
            "--external-id",
            "people/c123",
        ],
    );
    assert_eq!(second["isDuplicate"], true);
    assert_eq!(second["id"], first["id"]);

    let conn = Connection::open(&db).unwrap();
    let email_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM person_emails WHERE person_id = ?1",
            [first["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    let phone_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM person_phones WHERE person_id = ?1",
            [first["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    let external_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM external_identities WHERE entity_type = 'person' AND entity_id = ?1",
            [first["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(email_count, 2);
    assert_eq!(phone_count, 2);
    assert_eq!(external_count, 1);
}

#[test]
fn add_person_external_id_reimport_skips_archived_record() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let first = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Robin Spencer",
            "--email",
            "robin@example.com",
            "--source",
            "google_people",
            "--external-id",
            "people/c9",
        ],
    );
    assert_eq!(first["isDuplicate"], false);

    // Archive the imported person, then re-import with the same source/external
    // id. The archived record must not be revived as an active duplicate.
    let conn = Connection::open(&db).unwrap();
    conn.execute(
        "UPDATE people SET archived_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1",
        [first["id"].as_str().unwrap()],
    )
    .unwrap();
    drop(conn);

    let second = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Robin Spencer",
            "--email",
            "robin@example.com",
            "--source",
            "google_people",
            "--external-id",
            "people/c9",
        ],
    );
    assert_eq!(second["isDuplicate"], false);
    assert_ne!(second["id"], first["id"]);

    let conn = Connection::open(&db).unwrap();
    let active: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM people WHERE full_name = 'Robin Spencer' AND archived_at IS NULL",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let archived: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM people WHERE full_name = 'Robin Spencer' AND archived_at IS NOT NULL",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(active, 1);
    assert_eq!(archived, 1);
}

#[test]
fn add_person_from_email_creates_humans_and_skips_machine_senders() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let created = run_json(
        &db,
        &[
            "--json",
            "add",
            "person-from-email",
            "--full-name",
            "Spencer, Robin",
            "--email",
            "Robin@Example.com",
            "--source",
            "gmail",
            "--external-id",
            "msg-1",
        ],
    );
    assert_eq!(created["created"], true);
    assert_eq!(created["normalizedName"], "Robin Spencer");
    assert!(created["reasonCodes"].as_array().unwrap().is_empty());

    let duplicate = run_json(
        &db,
        &[
            "--json",
            "add",
            "person-from-email",
            "--full-name",
            "Robin Spencer",
            "--email",
            "robin@example.com",
            "--source",
            "gmail",
            "--external-id",
            "msg-1",
        ],
    );
    assert_eq!(duplicate["created"], false);
    assert_eq!(duplicate["isDuplicate"], true);
    assert_eq!(duplicate["id"], created["id"]);

    let skipped = run_json(
        &db,
        &[
            "--json",
            "add",
            "person-from-email",
            "--full-name",
            "GitHub Notifications",
            "--email",
            "notifications@example.com",
            "--source",
            "gmail",
            "--external-id",
            "msg-2",
        ],
    );
    assert_eq!(skipped["created"], false);
    assert_eq!(skipped["id"], Value::Null);
    assert!(skipped["reasonCodes"]
        .as_array()
        .unwrap()
        .iter()
        .any(|code| code == "machine_email"));
}

#[test]
fn person_from_email_external_identity_conflict_is_machine_readable() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let first = run_json(
        &db,
        &[
            "--json",
            "add",
            "person-from-email",
            "--full-name",
            "Alana Owner",
            "--email",
            "alana@example.com",
            "--source",
            "gmail",
            "--external-id",
            "thread-1",
        ],
    );

    let out = run(
        &db,
        &[
            "--json",
            "add",
            "person-from-email",
            "--full-name",
            "Scott Shreeve",
            "--email",
            "scott@example.com",
            "--source",
            "gmail",
            "--external-id",
            "thread-1",
        ],
    );
    assert!(!out.status.success());
    assert!(out.stdout.is_empty(), "errors must not write to stdout");
    let error: Value = serde_json::from_slice(&out.stderr).unwrap();
    assert_eq!(error["error"]["kind"], "external_identity_conflict");
    assert_eq!(error["error"]["existingRecordId"], first["id"]);
    let fields = error["error"]["conflictingFields"].as_array().unwrap();
    assert!(fields.iter().any(|field| field == "email"));
    assert!(fields.iter().any(|field| field == "full_name"));
}

#[test]
fn person_from_email_external_identity_can_fill_blank_email() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let seeded = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Robin Spencer",
            "--source",
            "google_people",
            "--external-kind",
            "contact",
            "--external-id",
            "people/robin",
        ],
    );

    let enriched = run_json(
        &db,
        &[
            "--json",
            "add",
            "person-from-email",
            "--full-name",
            "Robin Spencer",
            "--email",
            "robin@example.com",
            "--source",
            "google_people",
            "--external-id",
            "people/robin",
        ],
    );
    assert_eq!(enriched["created"], false);
    assert_eq!(enriched["isDuplicate"], true);
    assert_eq!(enriched["id"], seeded["id"]);

    let conn = Connection::open(&db).unwrap();
    let email_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM person_emails
             WHERE person_id = ?1 AND normalized_email = 'robin@example.com'",
            [seeded["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(email_count, 1);
}

#[test]
fn add_person_from_email_skips_org_comma_labels() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    // "Acme, Sales" / "Amazon, Customer Service" must not be inverted into fake
    // people.
    for name in ["Acme, Sales", "Amazon, Customer Service"] {
        let skipped = run_json(
            &db,
            &[
                "--json",
                "add",
                "person-from-email",
                "--full-name",
                name,
                "--email",
                "team@example.com",
            ],
        );
        assert_eq!(skipped["id"], Value::Null, "{name} should be skipped");
        let codes = skipped["reasonCodes"].as_array().unwrap();
        assert!(
            codes.iter().any(|c| c == "not_capitalized_first_last"),
            "{name} reasonCodes: {codes:?}"
        );
    }

    // A genuine "Last, First" directory entry is still inverted and created.
    let created = run_json(
        &db,
        &[
            "--json",
            "add",
            "person-from-email",
            "--full-name",
            "Rivera, Sam",
            "--email",
            "sam@example.com",
        ],
    );
    assert_eq!(created["normalizedName"], "Sam Rivera");
    assert!(created["id"].is_string());
}

#[test]
fn add_person_from_email_strips_route_phrase_and_creates_person() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    // "Robin Spencer via LinkedIn" normalizes to a usable person name once the
    // routing marker is stripped, so a person is created and not flagged.
    let created = run_json(
        &db,
        &[
            "--json",
            "add",
            "person-from-email",
            "--full-name",
            "Robin Spencer via LinkedIn",
            "--email",
            "robin@example.com",
        ],
    );
    assert_eq!(created["created"], true);
    assert_eq!(created["normalizedName"], "Robin Spencer");
    let codes = created["reasonCodes"].as_array().unwrap();
    assert!(codes.is_empty(), "reasonCodes: {codes:?}");

    // A routing marker that strips down to non-name noise is still skipped.
    let skipped = run_json(
        &db,
        &[
            "--json",
            "add",
            "person-from-email",
            "--full-name",
            "noreply via Mailchimp",
            "--email",
            "sender@example.com",
        ],
    );
    assert_eq!(skipped["id"], Value::Null);
    let codes = skipped["reasonCodes"].as_array().unwrap();
    assert!(
        codes.iter().any(|c| c == "route_phrase"),
        "reasonCodes: {codes:?}"
    );
}

#[test]
fn self_set_and_show_json_contract() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let set = run_json(
        &db,
        &[
            "--json",
            "self",
            "set",
            "--full-name",
            "Alex MacCaw",
            "--email",
            "alex@maccaw.org",
            "--email",
            "me@work.com",
        ],
    );
    assert_eq!(set["isSelf"], true);
    assert_eq!(set["fullName"], "Alex MacCaw");
    assert_eq!(set["emails"].as_array().unwrap().len(), 2);

    let show = run_json(&db, &["--json", "self", "show"]);
    assert_eq!(show["primaryEmail"], "alex@maccaw.org");
    assert_eq!(show["isSelf"], true);
}

#[test]
fn add_organization_json_contract_and_dedupe() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let first = run_json(
        &db,
        &[
            "--json",
            "add",
            "organization",
            "--name",
            "Evensen Design",
            "--domain",
            "evensendesign.com",
        ],
    );
    assert_eq!(first["kind"], "organization");
    assert_eq!(first["isDuplicate"], false);

    // Same name (different spacing/casing) dedupes; same domain too.
    let by_name = run_json(
        &db,
        &[
            "--json",
            "add",
            "organization",
            "--name",
            "  evensen   design ",
        ],
    );
    assert_eq!(by_name["isDuplicate"], true);
    assert_eq!(by_name["id"], first["id"]);
    let by_domain = run_json(
        &db,
        &[
            "--json",
            "add",
            "organization",
            "--name",
            "Evensen Studio",
            "--domain",
            "www.evensendesign.com",
        ],
    );
    assert_eq!(by_domain["id"], first["id"]);
}

#[test]
fn add_organization_external_identity_can_fill_blank_domain() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let seeded = run_json(
        &db,
        &[
            "--json",
            "add",
            "organization",
            "--name",
            "Quest Diagnostics",
            "--source",
            "agent",
            "--external-kind",
            "organization",
            "--external-id",
            "org/quest",
        ],
    );

    let enriched = run_json(
        &db,
        &[
            "--json",
            "add",
            "organization",
            "--name",
            "Quest Diagnostics",
            "--domain",
            "questdiagnostics.com",
            "--source",
            "agent",
            "--external-kind",
            "organization",
            "--external-id",
            "org/quest",
        ],
    );
    assert_eq!(enriched["isDuplicate"], true);
    assert_eq!(enriched["id"], seeded["id"]);

    let conn = Connection::open(&db).unwrap();
    let domain: Option<String> = conn
        .query_row(
            "SELECT domain FROM organizations WHERE id = ?1",
            [seeded["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(domain.as_deref(), Some("questdiagnostics.com"));
}

#[test]
fn affiliate_json_contract_and_missing_person_is_not_found() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let person = run_json(
        &db,
        &["--json", "add", "person", "--full-name", "Lisa Freeman"],
    );
    let org = run_json(
        &db,
        &["--json", "add", "organization", "--name", "Evensen Design"],
    );
    let pid = person["id"].as_str().unwrap();
    let oid = org["id"].as_str().unwrap();

    let aff = run_json(
        &db,
        &[
            "--json",
            "affiliate",
            "--person",
            pid,
            "--org",
            oid,
            "--title",
            "Lead Designer",
            "--current",
        ],
    );
    assert_eq!(aff["kind"], "affiliation");
    assert_eq!(aff["isCurrent"], true);

    let out = run(
        &db,
        &["--json", "affiliate", "--person", "nope", "--org", oid],
    );
    assert_eq!(out.status.code(), Some(3), "missing person is not_found");
}

#[test]
fn suggest_project_accept_and_dedupe_json_contract() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let interaction = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Thread",
            "--text",
            "design body",
        ],
    );
    let iid = interaction["id"].as_str().unwrap();
    let link = format!("interaction:{iid}");

    let suggestion = run_json(
        &db,
        &[
            "--json",
            "suggest",
            "project",
            "--title",
            "West Elizabeth",
            "--link",
            &link,
        ],
    );
    assert_eq!(suggestion["status"], "open");
    let sid = suggestion["id"].as_str().unwrap().to_string();

    let list = run_json(&db, &["--json", "suggest", "list"]);
    assert_eq!(list["suggestions"].as_array().unwrap().len(), 1);

    let accepted = run_json(&db, &["--json", "suggest", "accept", &sid]);
    assert_eq!(accepted["status"], "accepted");
    assert_eq!(accepted["recordType"], "project");

    // Re-proposing an already-accepted title dedupes rather than forking.
    let again = run_json(
        &db,
        &[
            "--json",
            "suggest",
            "project",
            "--title",
            "west   elizabeth",
        ],
    );
    assert_eq!(again["isDuplicate"], true);
    // Accepting/dismissing a non-open suggestion errors.
    let out = run(&db, &["--json", "suggest", "dismiss", &sid]);
    assert!(!out.status.success());
}

#[test]
fn names_with_uppercase_accented_letters_are_found() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let add = |args: &[&str]| -> String {
        let mut full = vec!["--json", "add"];
        full.extend(args);
        run_json(&db, &full)["id"].as_str().unwrap().to_string()
    };
    let elodie = add(&["person", "--full-name", "Élodie Durand"]);
    let ivan = add(&["person", "--full-name", "Иван Петров"]);
    let org = add(&["organization", "--name", "Électricité de France"]);
    let project = add(&["project", "--name", "Été 2026"]);
    let task = add(&["task", "--title", "Écrire à Zoé"]);
    let link = format!("person:{elodie}");
    let interaction = add(&[
        "interaction",
        "--kind",
        "note",
        "--title",
        "Budget",
        "--text",
        "Élodie agreed to the budget.",
        "--link",
        &link,
    ]);

    for (kind, name, id) in [
        ("person", "Élodie Durand", &elodie),
        ("person", "élodie", &elodie),
        ("person", "ÉLODIE DUR", &elodie),
        ("person", "иван петров", &ivan),
        ("organization", "Électricité de France", &org),
        ("project", "Été", &project),
    ] {
        let shown = run_json(&db, &["--json", "show", kind, name]);
        assert_eq!(shown["id"], **id, "show {kind} {name}");
    }
    for (query, id) in [
        ("élodie durand", &elodie),
        ("ИВАН", &ivan),
        ("électricité", &org),
        ("été", &project),
        ("écrire", &task),
    ] {
        let found = run_json(&db, &["--json", "search", query]);
        assert!(
            found["results"]
                .as_array()
                .unwrap()
                .iter()
                .any(|hit| hit["id"] == **id),
            "search {query}: {found}"
        );
    }
    let retrieved = run_json(
        &db,
        &["--json", "retrieve", "budget", "--person", "Élodie Durand"],
    );
    assert_eq!(retrieved["hits"][0]["recordId"], interaction);
    let evidence = format!("interaction:{interaction}~Élodie agreed");
    add(&["task", "--title", "Follow up", "--evidence", &evidence]);
}

#[test]
fn a_person_is_found_by_any_of_their_emails() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let person = |name: &str, email: &str| -> String {
        run_json(
            &db,
            &[
                "--json",
                "add",
                "person",
                "--full-name",
                name,
                "--email",
                email,
            ],
        )["id"]
            .as_str()
            .unwrap()
            .to_string()
    };
    let maya = person("Maya Chen", "maya@work.com");
    run_json(
        &db,
        &[
            "--json",
            "person",
            "email",
            "add",
            &maya,
            "--email",
            "Maya@Home.com",
        ],
    );
    let shown = run_json(&db, &["--json", "show", "person", "maya@home.com"]);
    assert_eq!(shown["id"], maya);
    for query in ["maya@home.com", "HOME.com"] {
        let found = run_json(&db, &["--json", "search", query]);
        assert_eq!(found["results"][0]["id"], maya, "{query}");
    }
}
