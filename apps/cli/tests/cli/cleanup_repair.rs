use crate::common::*;

#[test]
fn import_participants_audit_promote_and_fail_gate() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    for (id, title) in [
        ("gmail-msg-ada-1", "Intro"),
        ("gmail-msg-ada-2", "Follow-up"),
    ] {
        run_json(
            &db,
            &[
                "--json",
                "add",
                "interaction",
                "--kind",
                "email",
                "--title",
                title,
                "--text",
                "Readable source body.",
                "--source",
                "gmail",
                "--external-id",
                id,
                "--participant",
                "from:Ada Lovelace <ada@example.com>",
            ],
        );
    }
    run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Notification",
            "--text",
            "Readable source body.",
            "--source",
            "gmail",
            "--external-id",
            "gmail-msg-machine",
            "--participant",
            "from:Notifications <notifications@example.com>",
        ],
    );

    let audit = run_json(
        &db,
        &[
            "--json",
            "import",
            "participants",
            "audit",
            "--source",
            "gmail",
            "--min-count",
            "1",
        ],
    );
    let participants = audit["participants"].as_array().unwrap();
    let ada = participants
        .iter()
        .find(|row| row["handle"] == "ada@example.com")
        .unwrap();
    assert_eq!(ada["count"], 2);
    assert_eq!(ada["recommendation"], "promote");
    let machine = participants
        .iter()
        .find(|row| row["handle"] == "notifications@example.com")
        .unwrap();
    assert_eq!(machine["recommendation"], "skip");

    let blocked = run(
        &db,
        &[
            "--json",
            "import",
            "participants",
            "audit",
            "--source",
            "gmail",
            "--fail-on-promote-candidates",
        ],
    );
    assert!(!blocked.status.success());
    assert!(String::from_utf8_lossy(&blocked.stderr).contains("participant promotion candidate"));

    let promoted = run_json(
        &db,
        &[
            "--json",
            "import",
            "participants",
            "promote",
            "--handle",
            "ada@example.com",
            "--full-name",
            "Ada Lovelace",
        ],
    );
    assert_eq!(promoted["createdPerson"], true);
    assert_eq!(promoted["participantsRelinked"], 2);

    let clean = run(
        &db,
        &[
            "--json",
            "import",
            "participants",
            "audit",
            "--source",
            "gmail",
            "--fail-on-promote-candidates",
        ],
    );
    assert!(
        clean.status.success(),
        "skip-only unresolved participants should not fail the promote gate: {}",
        String::from_utf8_lossy(&clean.stderr)
    );
}

#[test]
fn import_participants_fail_gate_counts_candidates_beyond_limit() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    for id in ["gmail-msg-machine-1", "gmail-msg-machine-2"] {
        run_json(
            &db,
            &[
                "--json",
                "add",
                "interaction",
                "--kind",
                "email",
                "--title",
                "Notification",
                "--text",
                "Readable source body.",
                "--source",
                "gmail",
                "--external-id",
                id,
                "--participant",
                "from:Notifications <notifications@example.com>",
            ],
        );
    }
    run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Intro",
            "--text",
            "Readable source body.",
            "--source",
            "gmail",
            "--external-id",
            "gmail-msg-ada",
            "--participant",
            "from:Ada Lovelace <ada@example.com>",
        ],
    );

    let blocked = run(
        &db,
        &[
            "--json",
            "import",
            "participants",
            "audit",
            "--source",
            "gmail",
            "--min-count",
            "1",
            "--limit",
            "1",
            "--fail-on-promote-candidates",
        ],
    );
    assert!(
        !blocked.status.success(),
        "hidden promote candidates beyond the output limit must fail the gate"
    );
    assert!(String::from_utf8_lossy(&blocked.stderr).contains("participant promotion candidate"));
}

#[test]
fn repair_person_email_move_and_participant_relink() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let wrong = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Wrong Owner",
            "--email",
            "wrong@example.com",
        ],
    );
    let right = run_json(
        &db,
        &["--json", "add", "person", "--full-name", "Right Owner"],
    );
    run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Wrongly linked",
            "--text",
            "Readable source body.",
            "--participant",
            "from:Wrong Owner <wrong@example.com>",
        ],
    );

    let moved = run_json(
        &db,
        &[
            "--json",
            "repair",
            "person-email",
            "move",
            "--email",
            "wrong@example.com",
            "--from",
            wrong["id"].as_str().unwrap(),
            "--to",
            right["id"].as_str().unwrap(),
            "--relink-participants",
        ],
    );
    assert_eq!(moved["participantsRelinked"], 1);

    let conn = Connection::open(&db).unwrap();
    let owner: String = conn
        .query_row(
            "SELECT person_id FROM person_emails WHERE normalized_email = 'wrong@example.com'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(owner, right["id"].as_str().unwrap());
    let linked: String = conn
        .query_row(
            "SELECT person_id FROM interaction_participants WHERE normalized_handle = 'wrong@example.com'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(linked, right["id"].as_str().unwrap());

    let grace = run_json(
        &db,
        &["--json", "add", "person", "--full-name", "Grace Hopper"],
    );
    run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Unresolved participant",
            "--text",
            "Readable source body.",
            "--participant",
            "from:Grace Hopper <grace@example.com>",
        ],
    );
    let relink = run_json(
        &db,
        &[
            "--json",
            "repair",
            "participants",
            "relink",
            "--handle",
            "grace@example.com",
            "--person",
            grace["id"].as_str().unwrap(),
        ],
    );
    assert_eq!(relink["participantsRelinked"], 1);
}

#[test]
fn merge_person_dry_run_then_apply_moves_links_and_archives_source() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let target = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Canonical Person",
            "--email",
            "canonical@example.com",
        ],
    );
    let source = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Duplicate Person",
            "--email",
            "duplicate@example.com",
            "--phone",
            "+1 555 0100",
            "--notes",
            "Imported duplicate shell.",
        ],
    );
    let target_id = target["id"].as_str().unwrap();
    let source_id = source["id"].as_str().unwrap();
    let source_link = format!("person:{source_id}");
    run_json(
        &db,
        &[
            "--json",
            "add",
            "document",
            "--title",
            "Source-linked doc",
            "--text",
            "Readable source body.",
            "--link",
            &source_link,
        ],
    );
    run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Source participant",
            "--occurred-at",
            "2026-06-20T12:00:00Z",
            "--text",
            "Readable source body.",
            "--participant",
            "from:Duplicate Person <duplicate@example.com>",
        ],
    );

    let dry = run_json(
        &db,
        &[
            "--json",
            "merge",
            "person",
            "--from",
            source_id,
            "--to",
            target_id,
            "--dry-run",
        ],
    );
    assert_eq!(dry["dryRun"], true);
    assert_eq!(dry["sourceArchived"], false);
    assert_eq!(dry["emailsMoved"], 1);
    assert_eq!(dry["documentLinksMoved"], 1);
    assert_eq!(dry["participantsRelinked"], 1);

    let merged = run_json(
        &db,
        &[
            "--json",
            "merge",
            "person",
            "--from",
            source_id,
            "--to",
            target_id,
            "--reason",
            "duplicate contact shell",
        ],
    );
    assert_eq!(merged["sourceArchived"], true);
    assert_eq!(merged["emailsMoved"], 1);
    assert_eq!(merged["phonesMoved"], 1);

    let conn = Connection::open(&db).unwrap();
    let archived_at: Option<String> = conn
        .query_row(
            "SELECT archived_at FROM people WHERE id = ?1",
            [source_id],
            |row| row.get(0),
        )
        .unwrap();
    assert!(archived_at.is_some());
    let email_owner: String = conn
        .query_row(
            "SELECT person_id FROM person_emails WHERE normalized_email = 'duplicate@example.com'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(email_owner, target_id);
    let document_owner: String = conn
        .query_row("SELECT person_id FROM document_people LIMIT 1", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(document_owner, target_id);
    let participant_owner: String = conn
        .query_row(
            "SELECT person_id FROM interaction_participants WHERE normalized_handle = 'duplicate@example.com'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(participant_owner, target_id);
    let target_last_interaction_at: Option<String> = conn
        .query_row(
            "SELECT last_interaction_at FROM people WHERE id = ?1",
            [target_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        target_last_interaction_at.as_deref(),
        Some("2026-06-20T12:00:00Z")
    );
    let archived_provenance: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM record_provenance
             WHERE record_type = 'person' AND record_id = ?1 AND provenance_kind = 'archived'",
            [source_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(archived_provenance, 1);
}

#[test]
fn merge_person_dry_run_reports_notes_copied_into_empty_target() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let target = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Canonical Person",
            "--email",
            "canon@example.com",
        ],
    );
    let source = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Duplicate Person",
            "--email",
            "dup@example.com",
            "--notes",
            "Imported note worth keeping.",
        ],
    );
    let target_id = target["id"].as_str().unwrap();
    let source_id = source["id"].as_str().unwrap();

    // Target has no notes, so the apply step copies the source's in. The dry-run
    // must report that as a change rather than claiming nothing happens.
    let dry = run_json(
        &db,
        &[
            "--json",
            "merge",
            "person",
            "--from",
            source_id,
            "--to",
            target_id,
            "--dry-run",
        ],
    );
    assert_eq!(dry["notesAppended"], true);

    let merged = run_json(
        &db,
        &[
            "--json",
            "merge",
            "person",
            "--from",
            source_id,
            "--to",
            target_id,
            "--reason",
            "duplicate",
        ],
    );
    assert_eq!(merged["notesAppended"], true);

    let conn = Connection::open(&db).unwrap();
    let notes: Option<String> = conn
        .query_row(
            "SELECT notes FROM people WHERE id = ?1",
            [target_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(notes.as_deref(), Some("Imported note worth keeping."));
}

#[test]
fn merge_person_dedupes_conflicts_and_preserves_source_provenance() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    run_json(
        &db,
        &[
            "--json",
            "source",
            "ensure",
            "--slug",
            "google_people",
            "--name",
            "Google People",
        ],
    );
    let target = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Canonical Contact",
            "--email",
            "shared@example.com",
            "--phone",
            "+1 555 0100",
            "--source",
            "google_people",
            "--external-id",
            "target-contact",
        ],
    );
    let source = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Duplicate Contact",
            "--email",
            "duplicate-only@example.com",
            "--source",
            "google_people",
            "--external-id",
            "source-contact",
        ],
    );
    let target_id = target["id"].as_str().unwrap();
    let source_id = source["id"].as_str().unwrap();
    let org = run_json(
        &db,
        &["--json", "add", "organization", "--name", "Shared Org"],
    );
    run_json(
        &db,
        &[
            "--json",
            "affiliate",
            "--person",
            target_id,
            "--org",
            org["id"].as_str().unwrap(),
            "--title",
            "Advisor",
        ],
    );
    run_json(
        &db,
        &[
            "--json",
            "affiliate",
            "--person",
            source_id,
            "--org",
            org["id"].as_str().unwrap(),
            "--title",
            "Advisor",
            "--department",
            "Board",
            "--role",
            "Strategic Advisor",
            "--role-family",
            "advisory",
            "--seniority",
            "senior",
            "--current",
        ],
    );
    run_json(
        &db,
        &[
            "--json",
            "tag",
            "ensure",
            "--name",
            "Friend CRM",
            "--slug",
            "friend-crm",
        ],
    );
    let target_ref = format!("person:{target_id}");
    let source_ref = format!("person:{source_id}");
    run_json(
        &db,
        &[
            "--json",
            "tag",
            "attach",
            "--tag",
            "friend-crm",
            "--record",
            &target_ref,
        ],
    );
    run_json(
        &db,
        &[
            "--json",
            "tag",
            "attach",
            "--tag",
            "friend-crm",
            "--record",
            &source_ref,
        ],
    );

    let conn = Connection::open(&db).unwrap();
    conn.execute(
        "INSERT INTO person_emails (id, person_id, email, normalized_email)
         VALUES ('source-duplicate-email', ?1, 'Shared Alias <shared@example.com>', 'shared@example.com')",
        [source_id],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO person_phones (id, person_id, phone, normalized_phone)
         VALUES ('source-duplicate-phone', ?1, '+1 555 0100', '15550100')",
        [source_id],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO interactions (id, kind, title)
         VALUES ('merge-conflict-interaction', 'email', 'Merge conflict participant')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO interaction_participants
           (id, interaction_id, person_id, role, handle, normalized_handle)
         VALUES ('target-conflict-participant', 'merge-conflict-interaction', ?1, 'to', 'shared@example.com', 'shared@example.com')",
        [target_id],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO interaction_participants
           (id, interaction_id, person_id, role, handle, normalized_handle)
         VALUES ('source-conflict-participant', 'merge-conflict-interaction', ?1, 'from', 'shared@example.com', 'shared@example.com')",
        [source_id],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO record_provenance
           (id, record_type, record_id, provenance_kind, metadata_json)
         VALUES ('source-original-provenance', 'person', ?1, 'imported', '{\"source\":\"seed\"}')",
        [source_id],
    )
    .unwrap();
    drop(conn);

    let merged = run_json(
        &db,
        &[
            "--json",
            "merge",
            "person",
            "--from",
            source_id,
            "--to",
            target_id,
            "--reason",
            "duplicate import",
        ],
    );
    assert_eq!(merged["emailsMerged"], 1);
    assert_eq!(merged["phonesMerged"], 1);
    assert_eq!(merged["affiliationsMerged"], 1);
    assert_eq!(merged["participantsMerged"], 1);
    assert_eq!(merged["taggingsMerged"], 1);
    assert_eq!(merged["externalIdentitiesMoved"], 1);
    assert_eq!(merged["externalIdentitiesMerged"], 0);
    assert_eq!(merged["provenanceRowsMoved"], 0);
    assert!(merged["sourceProvenanceRowsPreserved"].as_i64().unwrap() >= 1);

    let conn = Connection::open(&db).unwrap();
    let source_import_provenance: i64 = conn
        .query_row(
            "SELECT COUNT(*)
             FROM record_provenance
             WHERE record_type = 'person'
               AND record_id = ?1
               AND provenance_kind = 'imported'",
            [source_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(source_import_provenance, 1);
    let merge_metadata: String = conn
        .query_row(
            "SELECT metadata_json
             FROM record_provenance
             WHERE record_type = 'person'
               AND record_id = ?1
               AND provenance_kind = 'merged'
             ORDER BY created_at DESC
             LIMIT 1",
            [target_id],
            |row| row.get(0),
        )
        .unwrap();
    assert!(merge_metadata.contains(source_id));
    assert!(merge_metadata.contains("duplicate import"));
    let target_external_identity_count: i64 = conn
        .query_row(
            "SELECT COUNT(*)
             FROM external_identities
             WHERE entity_type = 'person' AND entity_id = ?1",
            [target_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(target_external_identity_count, 2);
    let source_external_identity_count: i64 = conn
        .query_row(
            "SELECT COUNT(*)
             FROM external_identities
             WHERE entity_type = 'person' AND entity_id = ?1",
            [source_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(source_external_identity_count, 0);
    type PersonCurrentFields = (
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    );
    let (current_org, current_title, current_department, role_family, seniority): PersonCurrentFields = conn
        .query_row(
            "SELECT current_organization_id, current_title, current_department,
                    role_family, seniority
             FROM people
             WHERE id = ?1",
            [target_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .unwrap();
    assert_eq!(current_org.as_deref(), org["id"].as_str());
    assert_eq!(current_title.as_deref(), Some("Advisor"));
    assert_eq!(current_department.as_deref(), Some("Board"));
    assert_eq!(role_family.as_deref(), Some("advisory"));
    assert_eq!(seniority.as_deref(), Some("senior"));
    let (department, role, affiliation_role_family, affiliation_seniority): (
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    ) = conn
        .query_row(
            "SELECT department, role, role_family, seniority
             FROM affiliations
             WHERE person_id = ?1 AND organization_id = ?2 AND title = 'Advisor'",
            (target_id, org["id"].as_str().unwrap()),
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(department.as_deref(), Some("Board"));
    assert_eq!(role.as_deref(), Some("Strategic Advisor"));
    assert_eq!(affiliation_role_family.as_deref(), Some("advisory"));
    assert_eq!(affiliation_seniority.as_deref(), Some("senior"));
}

#[test]
fn merge_person_refuses_to_merge_away_self() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let self_person = run_json(
        &db,
        &[
            "--json",
            "self",
            "set",
            "--full-name",
            "Alex MacCaw",
            "--email",
            "alex@example.com",
        ],
    );
    let duplicate = run_json(
        &db,
        &["--json", "add", "person", "--full-name", "Alex Duplicate"],
    );
    let out = run(
        &db,
        &[
            "--json",
            "merge",
            "person",
            "--from",
            self_person["id"].as_str().unwrap(),
            "--to",
            duplicate["id"].as_str().unwrap(),
        ],
    );
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("cannot merge away the self person"));
}

#[test]
fn archive_person_soft_archives_and_records_provenance() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let person = run_json(
        &db,
        &["--json", "add", "person", "--full-name", "Duplicate Shell"],
    );
    let person_id = person["id"].as_str().unwrap();

    let archived = run_json(
        &db,
        &[
            "--json",
            "archive",
            "person",
            person_id,
            "--reason",
            "duplicate shell",
        ],
    );
    assert_eq!(archived["recordType"], "person");
    assert_eq!(archived["id"], person_id);
    assert_eq!(archived["archived"], true);

    let conn = Connection::open(&db).unwrap();
    let archived_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM people WHERE id = ?1 AND archived_at IS NOT NULL",
            [person_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(archived_count, 1);
    let provenance_metadata: String = conn
        .query_row(
            "SELECT metadata_json
             FROM record_provenance
             WHERE record_type = 'person'
               AND record_id = ?1
               AND provenance_kind = 'archived'",
            [person_id],
            |row| row.get(0),
        )
        .unwrap();
    assert!(provenance_metadata.contains("duplicate shell"));
}

#[test]
fn unlink_without_matching_link_writes_no_provenance() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let person = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Unlinked Person",
            "--email",
            "unlinked@example.com",
        ],
    );
    let org = run_json(
        &db,
        &["--json", "add", "organization", "--name", "Unrelated Org"],
    );
    let person_ref = format!("person:{}", person["id"].as_str().unwrap());
    let org_ref = format!("organization:{}", org["id"].as_str().unwrap());

    // No affiliation exists between them, so the unlink removes nothing and must
    // not record a misleading "unlinked" provenance event.
    let result = run_json(
        &db,
        &[
            "--json",
            "unlink",
            &person_ref,
            &org_ref,
            "--reason",
            "mistaken",
        ],
    );
    assert_eq!(result["rowsRemoved"], 0);

    let conn = Connection::open(&db).unwrap();
    let unlinked_provenance: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM record_provenance WHERE provenance_kind = 'unlinked'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(unlinked_provenance, 0);
}

#[test]
fn archive_person_refuses_self_person() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let self_person = run_json(
        &db,
        &[
            "--json",
            "self",
            "set",
            "--full-name",
            "Alex MacCaw",
            "--email",
            "alex@example.com",
        ],
    );

    let out = run(
        &db,
        &[
            "--json",
            "archive",
            "person",
            self_person["id"].as_str().unwrap(),
            "--reason",
            "bad cleanup",
        ],
    );
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("cannot archive the self person"));
}

#[test]
fn archive_organization_blocks_current_affiliations_until_unlinked() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let person = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Affiliated Person",
        ],
    );
    let org = run_json(
        &db,
        &["--json", "add", "organization", "--name", "Mistaken Org"],
    );
    run_json(
        &db,
        &[
            "--json",
            "affiliate",
            "--person",
            person["id"].as_str().unwrap(),
            "--org",
            org["id"].as_str().unwrap(),
            "--current",
        ],
    );

    let blocked = run(
        &db,
        &[
            "--json",
            "archive",
            "organization",
            org["id"].as_str().unwrap(),
            "--reason",
            "bad org import",
        ],
    );
    assert!(!blocked.status.success());
    assert!(String::from_utf8_lossy(&blocked.stderr).contains("current active affiliation"));

    let person_ref = format!("person:{}", person["id"].as_str().unwrap());
    let org_ref = format!("organization:{}", org["id"].as_str().unwrap());
    let unlinked = run_json(
        &db,
        &[
            "--json",
            "unlink",
            &person_ref,
            &org_ref,
            "--reason",
            "bad affiliation",
        ],
    );
    assert_eq!(unlinked["rowsRemoved"], 1);
    let conn = Connection::open(&db).unwrap();
    let current_org: Option<String> = conn
        .query_row(
            "SELECT current_organization_id FROM people WHERE id = ?1",
            [person["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(current_org, None);
    drop(conn);
    let archived = run_json(
        &db,
        &[
            "--json",
            "archive",
            "organization",
            org["id"].as_str().unwrap(),
            "--reason",
            "bad org import",
        ],
    );
    assert_eq!(archived["archived"], true);
}

#[test]
fn person_contact_commands_and_phone_move_relink_participants() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let wrong = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Wrong Phone Owner",
            "--phone",
            "+1 555 0100",
        ],
    );
    let right = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Right Phone Owner",
        ],
    );
    run_json(
        &db,
        &[
            "--json",
            "person",
            "email",
            "add",
            right["id"].as_str().unwrap(),
            "--email",
            "right@example.com",
        ],
    );
    run_json(
        &db,
        &[
            "--json",
            "person",
            "email",
            "remove",
            right["id"].as_str().unwrap(),
            "--email",
            "right@example.com",
        ],
    );
    run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "message",
            "--title",
            "SMS import",
            "--text",
            "Readable source body.",
            "--participant",
            "from:Wrong Phone Owner <+1 555 0100>",
        ],
    );
    let conn = Connection::open(&db).unwrap();
    conn.execute(
        "UPDATE interaction_participants
         SET person_id = ?1,
             normalized_handle = '+1 (555) 0100'
         WHERE normalized_handle = '15550100'",
        [wrong["id"].as_str().unwrap()],
    )
    .unwrap();
    drop(conn);

    let moved = run_json(
        &db,
        &[
            "--json",
            "repair",
            "person-phone",
            "move",
            "--phone",
            "+1 555 0100",
            "--from",
            wrong["id"].as_str().unwrap(),
            "--to",
            right["id"].as_str().unwrap(),
            "--relink-participants",
        ],
    );
    assert_eq!(moved["participantsRelinked"], 1);
    let conn = Connection::open(&db).unwrap();
    let phone_owner: String = conn
        .query_row(
            "SELECT person_id FROM person_phones WHERE normalized_phone = '15550100'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(phone_owner, right["id"].as_str().unwrap());
    let (participant_owner, participant_handle): (String, String) = conn
        .query_row(
            "SELECT person_id, normalized_handle
             FROM interaction_participants
             WHERE handle = '+1 555 0100'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(participant_owner, right["id"].as_str().unwrap());
    assert_eq!(participant_handle, "15550100");
}

#[test]
fn repair_participants_relink_matches_legacy_phone_handles() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let wrong = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Wrong Participant",
            "--phone",
            "+1 555 0100",
        ],
    );
    let right = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Right Participant",
        ],
    );
    run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "message",
            "--title",
            "Legacy SMS import",
            "--text",
            "Readable source body.",
            "--participant",
            "from:Wrong Participant <+1 555 0100>",
        ],
    );
    let conn = Connection::open(&db).unwrap();
    conn.execute(
        "UPDATE interaction_participants
         SET person_id = ?1,
             normalized_handle = '+1 (555) 0100'
         WHERE normalized_handle = '15550100'",
        [wrong["id"].as_str().unwrap()],
    )
    .unwrap();
    drop(conn);

    let relinked = run_json(
        &db,
        &[
            "--json",
            "repair",
            "participants",
            "relink",
            "--handle",
            "+1 555 0100",
            "--person",
            right["id"].as_str().unwrap(),
            "--from-person",
            wrong["id"].as_str().unwrap(),
        ],
    );
    assert_eq!(relinked["participantsRelinked"], 1);
    let conn = Connection::open(&db).unwrap();
    let (participant_owner, participant_handle): (String, String) = conn
        .query_row(
            "SELECT person_id, normalized_handle
             FROM interaction_participants
             WHERE handle = '+1 555 0100'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(participant_owner, right["id"].as_str().unwrap());
    assert_eq!(participant_handle, "15550100");
}

#[test]
fn person_contact_add_repairs_orphan_primary_contact_fields() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let person = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Primary Repair",
            "--email",
            "primary@example.com",
            "--phone",
            "+1 555 0100",
        ],
    );
    let person_id = person["id"].as_str().unwrap();
    let conn = Connection::open(&db).unwrap();
    conn.execute(
        "UPDATE people
         SET primary_email = 'orphan@example.com',
             primary_phone = '+1 999 9999'
         WHERE id = ?1",
        [person_id],
    )
    .unwrap();
    drop(conn);

    run_json(
        &db,
        &[
            "--json",
            "person",
            "email",
            "add",
            person_id,
            "--email",
            "secondary@example.com",
        ],
    );
    run_json(
        &db,
        &[
            "--json",
            "person",
            "phone",
            "add",
            person_id,
            "--phone",
            "+1 555 0101",
        ],
    );

    let conn = Connection::open(&db).unwrap();
    let (primary_email, primary_phone): (Option<String>, Option<String>) = conn
        .query_row(
            "SELECT primary_email, primary_phone FROM people WHERE id = ?1",
            [person_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    // The app writes only the primary columns, so a value missing from the handle
    // tables is the newest one known: it stays primary and nothing is dropped.
    assert_eq!(primary_email.as_deref(), Some("orphan@example.com"));
    assert_eq!(primary_phone.as_deref(), Some("+1 999 9999"));
    assert_eq!(
        texts(
            &db,
            "SELECT normalized_email FROM person_emails ORDER BY normalized_email"
        ),
        [
            "orphan@example.com",
            "primary@example.com",
            "secondary@example.com"
        ]
    );
    assert_eq!(
        texts(
            &db,
            "SELECT normalized_phone FROM person_phones ORDER BY normalized_phone"
        ),
        ["15550100", "15550101", "19999999"]
    );
}

#[test]
fn repair_person_phone_move_accepts_primary_only_source_with_loose_format() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let target = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Target Person",
            "--email",
            "target@example.com",
        ],
    );
    let source = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Source Person",
            "--email",
            "source@example.com",
        ],
    );
    let target_id = target["id"].as_str().unwrap();
    let source_id = source["id"].as_str().unwrap();

    // Put the number on the source's denormalized primary column only (no
    // person_phones row), in a dotted format the old replace()-based normalizer
    // could not reduce to digits. The SQL normalize_phone function must still
    // recognize the source as the owner.
    {
        let conn = Connection::open(&db).unwrap();
        conn.execute(
            "UPDATE people SET primary_phone = '(555) 123.4567' WHERE id = ?1",
            [source_id],
        )
        .unwrap();
    }

    let moved = run_json(
        &db,
        &[
            "--json",
            "repair",
            "person-phone",
            "move",
            "--phone",
            "555-123-4567",
            "--from",
            source_id,
            "--to",
            target_id,
        ],
    );
    assert_eq!(moved["phoneAttached"], true);
    assert_eq!(moved["phoneRowsMoved"], 0);

    let conn = Connection::open(&db).unwrap();
    let target_phone: String = conn
        .query_row(
            "SELECT normalized_phone FROM person_phones WHERE person_id = ?1",
            [target_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(target_phone, "5551234567");
    let source_primary: Option<String> = conn
        .query_row(
            "SELECT primary_phone FROM people WHERE id = ?1",
            [source_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(source_primary, None);
}

#[test]
fn repair_person_phone_move_rejects_third_active_owner() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let wrong = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Wrong Phone Owner",
            "--phone",
            "+1 555 0100",
        ],
    );
    let right = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Right Phone Owner",
        ],
    );
    let third = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Third Phone Owner",
        ],
    );
    let conn = Connection::open(&db).unwrap();
    conn.execute(
        "INSERT INTO person_phones (id, person_id, phone, normalized_phone)
         VALUES ('third-owner-phone', ?1, '+1 555 0100', '15550100')",
        [third["id"].as_str().unwrap()],
    )
    .unwrap();
    drop(conn);

    let out = run(
        &db,
        &[
            "--json",
            "repair",
            "person-phone",
            "move",
            "--phone",
            "+1 555 0100",
            "--from",
            wrong["id"].as_str().unwrap(),
            "--to",
            right["id"].as_str().unwrap(),
        ],
    );
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("also owned by active person"));
}

#[test]
fn repair_participants_force_requires_from_person() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let wrong = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Wrong Participant",
            "--email",
            "force@example.com",
        ],
    );
    let right = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Right Participant",
        ],
    );
    run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Force linked",
            "--text",
            "Readable source body.",
            "--participant",
            "from:Wrong Participant <force@example.com>",
        ],
    );

    let out = run(
        &db,
        &[
            "--json",
            "repair",
            "participants",
            "relink",
            "--handle",
            "force@example.com",
            "--person",
            right["id"].as_str().unwrap(),
            "--force",
        ],
    );
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("--force requires --from-person"));

    let conn = Connection::open(&db).unwrap();
    let participant_owner: String = conn
        .query_row(
            "SELECT person_id FROM interaction_participants WHERE normalized_handle = 'force@example.com'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(participant_owner, wrong["id"].as_str().unwrap());
}

#[test]
fn repair_participants_relink_can_move_already_linked_rows() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let wrong = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Wrong Participant",
            "--email",
            "move@example.com",
        ],
    );
    let right = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Right Participant",
        ],
    );
    run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Already linked",
            "--text",
            "Readable source body.",
            "--participant",
            "from:Wrong Participant <move@example.com>",
        ],
    );

    let relinked = run_json(
        &db,
        &[
            "--json",
            "repair",
            "participants",
            "relink",
            "--handle",
            "move@example.com",
            "--person",
            right["id"].as_str().unwrap(),
            "--from-person",
            wrong["id"].as_str().unwrap(),
        ],
    );
    assert_eq!(relinked["participantsRelinked"], 1);
    let conn = Connection::open(&db).unwrap();
    let participant_owner: String = conn
        .query_row(
            "SELECT person_id FROM interaction_participants WHERE normalized_handle = 'move@example.com'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(participant_owner, right["id"].as_str().unwrap());
}

#[test]
fn repair_participants_relink_force_merges_target_duplicates() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let wrong = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Wrong Participant",
            "--email",
            "merge-force@example.com",
        ],
    );
    let right = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Right Participant",
        ],
    );
    run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Duplicate linked participant",
            "--text",
            "Readable source body.",
            "--participant",
            "from:Wrong Participant <merge-force@example.com>",
        ],
    );
    let conn = Connection::open(&db).unwrap();
    let interaction_id: String = conn
        .query_row(
            "SELECT id FROM interactions WHERE title = 'Duplicate linked participant'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    conn.execute(
        "INSERT INTO interaction_participants
           (id, interaction_id, person_id, role, handle, normalized_handle)
         VALUES ('target-force-participant', ?1, ?2, 'to',
                 'merge-force@example.com', 'merge-force@example.com')",
        [interaction_id.as_str(), right["id"].as_str().unwrap()],
    )
    .unwrap();
    drop(conn);

    let without_force = run(
        &db,
        &[
            "--json",
            "repair",
            "participants",
            "relink",
            "--handle",
            "merge-force@example.com",
            "--person",
            right["id"].as_str().unwrap(),
            "--from-person",
            wrong["id"].as_str().unwrap(),
        ],
    );
    assert!(!without_force.status.success());
    assert!(String::from_utf8_lossy(&without_force.stderr)
        .contains("--force required to merge participant rows"));

    let relinked = run_json(
        &db,
        &[
            "--json",
            "repair",
            "participants",
            "relink",
            "--handle",
            "merge-force@example.com",
            "--person",
            right["id"].as_str().unwrap(),
            "--from-person",
            wrong["id"].as_str().unwrap(),
            "--force",
        ],
    );
    assert_eq!(relinked["participantsRelinked"], 0);
    assert_eq!(relinked["participantsMerged"], 1);
    let conn = Connection::open(&db).unwrap();
    let wrong_rows: i64 = conn
        .query_row(
            "SELECT COUNT(*)
             FROM interaction_participants
             WHERE normalized_handle = 'merge-force@example.com' AND person_id = ?1",
            [wrong["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    let right_rows: i64 = conn
        .query_row(
            "SELECT COUNT(*)
             FROM interaction_participants
             WHERE normalized_handle = 'merge-force@example.com' AND person_id = ?1",
            [right["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(wrong_rows, 0);
    assert_eq!(right_rows, 1);
}

#[test]
fn repair_chunks_dedupe_exact_previews_preserves_evidence_and_is_idempotent() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let document = run_json(
        &db,
        &[
            "--json",
            "add",
            "document",
            "--title",
            "Quoted thread",
            "--text",
            "first exact passage",
        ],
    );
    let document_id = document["id"].as_str().unwrap();
    let document_ref = format!("document:{document_id}");

    let conn = Connection::open(&db).unwrap();
    let canonical_id: String = conn
        .query_row(
            "SELECT id FROM content_chunks
             WHERE record_type = 'document' AND record_id = ?1 AND chunk_index = 0",
            [document_id],
            |row| row.get(0),
        )
        .unwrap();
    conn.execute(
        "INSERT INTO content_chunks
           (id, record_type, record_id, chunk_index, text, content_hash)
         VALUES
           ('duplicate-chunk', 'document', ?1, 1, 'first exact passage', NULL),
           ('shifted-chunk', 'document', ?1, 2, 'later unique passage', NULL)",
        [document_id],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO evidence_refs
           (id, subject_type, subject_id, chunk_id, quote_start, quote_end)
         VALUES ('duplicate-evidence', 'memory', 'memory-1', 'duplicate-chunk', 2, 8)",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO chunk_embeddings (chunk_id, content_hash, model_id)
         VALUES ('duplicate-chunk', 'stale-hash', 'test-model')",
        [],
    )
    .unwrap();
    let body_before: String = conn
        .query_row(
            "SELECT body_text FROM documents WHERE id = ?1",
            [document_id],
            |row| row.get(0),
        )
        .unwrap();
    drop(conn);

    let preview = run_json(
        &db,
        &[
            "--json",
            "repair",
            "chunks",
            "dedupe-exact",
            "--record",
            &document_ref,
        ],
    );
    assert_eq!(preview["mode"], "preview");
    assert_eq!(preview["applied"], false);
    assert_eq!(preview["duplicateChunksBefore"], 1);
    assert_eq!(preview["recordsWithDuplicatesAfter"], 0);
    assert_eq!(preview["duplicateChunksAfter"], 0);
    assert_eq!(preview["projectedDuplicateChunksAfterApply"], 0);
    assert_eq!(preview["evidenceRefsToRepoint"], 1);
    assert_eq!(preview["embeddingsToDelete"], 1);
    let conn = Connection::open(&db).unwrap();
    let duplicate_still_exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM content_chunks WHERE id = 'duplicate-chunk'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        duplicate_still_exists, 1,
        "preview must not mutate the database"
    );
    drop(conn);

    let missing = run(
        &db,
        &[
            "--json",
            "repair",
            "chunks",
            "dedupe-exact",
            "--record",
            &document_ref,
            "--record",
            "task:missing-task",
            "--apply",
        ],
    );
    assert!(!missing.status.success());
    assert!(missing.stdout.is_empty());
    let error: Value = serde_json::from_slice(&missing.stderr).unwrap();
    assert_eq!(error["error"]["kind"], "not_found");
    assert_eq!(error["error"]["exitCode"], 3);
    let conn = Connection::open(&db).unwrap();
    let duplicate_still_exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM content_chunks WHERE id = 'duplicate-chunk'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        duplicate_still_exists, 1,
        "a missing requested record must leave every requested record untouched"
    );
    drop(conn);

    let applied = run_json(
        &db,
        &[
            "--json",
            "repair",
            "chunks",
            "dedupe-exact",
            "--record",
            &document_ref,
            "--apply",
        ],
    );
    assert_eq!(applied["mode"], "applied");
    assert_eq!(applied["duplicateChunksBefore"], 1);
    assert_eq!(applied["duplicateChunksAfter"], 0);
    assert_eq!(applied["chunksRemoved"], 1);
    assert_eq!(applied["evidenceRefsRepointed"], 1);
    assert_eq!(applied["embeddingsDeleted"], 1);
    assert_eq!(applied["durableBodiesChanged"], false);

    let conn = Connection::open(&db).unwrap();
    let body_after: String = conn
        .query_row(
            "SELECT body_text FROM documents WHERE id = ?1",
            [document_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(body_after, body_before);
    let evidence: (String, Option<i64>, Option<i64>) = conn
        .query_row(
            "SELECT chunk_id, quote_start, quote_end
             FROM evidence_refs WHERE id = 'duplicate-evidence'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(evidence, (canonical_id.clone(), Some(2), Some(8)));
    let chunks: Vec<(String, i64)> = conn
        .prepare(
            "SELECT id, chunk_index FROM content_chunks
             WHERE record_type = 'document' AND record_id = ?1
             ORDER BY chunk_index",
        )
        .unwrap()
        .query_map([document_id], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(chunks, vec![(canonical_id, 0), ("shifted-chunk".into(), 1)]);
    let embeddings: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM chunk_embeddings WHERE chunk_id = 'duplicate-chunk'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(embeddings, 0);
    drop(conn);

    let rerun = run_json(
        &db,
        &[
            "--json",
            "repair",
            "chunks",
            "dedupe-exact",
            "--record",
            &document_ref,
            "--apply",
        ],
    );
    assert_eq!(rerun["duplicateChunksBefore"], 0);
    assert_eq!(rerun["duplicateChunksAfter"], 0);
    assert_eq!(rerun["chunksRemoved"], 0);
    assert_eq!(rerun["evidenceRefsRepointed"], 0);
    assert_eq!(rerun["embeddingsDeleted"], 0);
    assert_eq!(rerun["hashesRefreshed"], 0);
}

#[test]
fn repair_chunks_dedupe_exact_scans_an_existing_record_without_chunks() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let interaction = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "note",
            "--title",
            "No projected body",
        ],
    );
    let interaction_id = interaction["id"].as_str().unwrap();
    let record_ref = format!("interaction:{interaction_id}");

    let conn = Connection::open(&db).unwrap();
    let chunks: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM content_chunks
             WHERE record_type = 'interaction' AND record_id = ?1",
            [interaction_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(chunks, 0);
    drop(conn);

    let preview = run_json(
        &db,
        &[
            "--json",
            "repair",
            "chunks",
            "dedupe-exact",
            "--record",
            &record_ref,
        ],
    );
    assert_eq!(preview["mode"], "preview");
    assert_eq!(preview["recordsScanned"], 1);
    assert_eq!(preview["recordsWithDuplicatesBefore"], 0);
    assert_eq!(preview["recordsWithDuplicatesAfter"], 0);
    assert_eq!(preview["duplicateChunksBefore"], 0);
    assert_eq!(preview["duplicateChunksAfter"], 0);

    let text_preview = run(
        &db,
        &["repair", "chunks", "dedupe-exact", "--record", &record_ref],
    );
    assert!(text_preview.status.success());
    let stdout = String::from_utf8_lossy(&text_preview.stdout);
    assert!(stdout.contains("close Local Brain"), "stdout: {stdout}");
    assert!(
        stdout.contains("back up the brain folder"),
        "stdout: {stdout}"
    );

    let applied = run_json(
        &db,
        &[
            "--json",
            "repair",
            "chunks",
            "dedupe-exact",
            "--record",
            &record_ref,
            "--apply",
        ],
    );
    assert_eq!(applied["mode"], "applied");
    assert_eq!(applied["recordsScanned"], 1);
    assert_eq!(applied["chunksRemoved"], 0);
}

#[test]
fn unlinking_an_older_interaction_still_reports_the_person_as_changed() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let person = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Clara Vance",
            "--email",
            "clara@vance.example",
        ],
    );
    let person_id = person["id"].as_str().unwrap();
    let add_email = |title: &str, occurred_at: &str| {
        let added = run_json(
            &db,
            &[
                "--json",
                "add",
                "interaction",
                "--kind",
                "email",
                "--title",
                title,
                "--occurred-at",
                occurred_at,
                "--participant",
                "from:Clara Vance <clara@vance.example>",
            ],
        );
        added["id"].as_str().unwrap().to_string()
    };
    let older = add_email("Kickoff", "2025-01-01T09:00:00Z");
    add_email("Follow-up", "2025-02-01T09:00:00Z");

    let conn = Connection::open(&db).unwrap();
    conn.execute(
        "UPDATE people SET updated_at = '2025-03-01T00:00:00.000Z'",
        [],
    )
    .unwrap();

    run_json(
        &db,
        &[
            "--json",
            "unlink",
            &format!("interaction:{older}"),
            &format!("person:{person_id}"),
            "--reason",
            "wrong person",
        ],
    );

    let (last_interaction_at, updated_at): (String, String) = conn
        .query_row(
            "SELECT last_interaction_at, updated_at FROM people",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(last_interaction_at, "2025-02-01T09:00:00Z");
    assert!(updated_at.as_str() > "2025-03-01T00:00:00.000Z");
}

#[test]
fn future_event_does_not_pollute_person_last_interaction_at_across_unlink_and_promote() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);

    run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Past kickoff",
            "--occurred-at",
            "2025-05-10T09:00:00Z",
            "--participant",
            "from:Clara Vance <clara@vance.example>",
            "--text",
            "Past email from Clara.",
        ],
    );
    let second_past = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Recent follow-up",
            "--occurred-at",
            "2025-06-15T14:00:00Z",
            "--participant",
            "from:Clara Vance <clara@vance.example>",
            "--text",
            "Follow-up email from Clara.",
        ],
    );
    let second_past_id = second_past["id"].as_str().unwrap();
    run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "event",
            "--title",
            "Future annual summit",
            "--occurred-at",
            "2099-08-01T10:00:00Z",
            "--participant",
            "attendee:Clara Vance <clara@vance.example>",
            "--text",
            "Planned far-future event.",
        ],
    );

    let promoted = run_json(
        &db,
        &[
            "--json",
            "import",
            "participants",
            "promote",
            "--handle",
            "clara@vance.example",
            "--full-name",
            "Clara Vance",
        ],
    );
    let person_id = promoted["personId"].as_str().unwrap();

    let conn = Connection::open(&db).unwrap();
    let after_promote: Option<String> = conn
        .query_row(
            "SELECT last_interaction_at FROM people WHERE id = ?1",
            [person_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(after_promote.as_deref(), Some("2025-06-15T14:00:00Z"));

    // Unlinking the 2025-06-15 interaction must fall back to 2025-05-10, NOT 2099-08-01.
    run_json(
        &db,
        &[
            "--json",
            "unlink",
            &format!("interaction:{second_past_id}"),
            &format!("person:{person_id}"),
            "--reason",
            "wrongly attributed thread",
        ],
    );
    let after_unlink: Option<String> = conn
        .query_row(
            "SELECT last_interaction_at FROM people WHERE id = ?1",
            [person_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(after_unlink.as_deref(), Some("2025-05-10T09:00:00Z"));
}

/// Every value of a one-column query as text, with NULL shown as `-`.
fn texts(db: &Path, sql: &str) -> Vec<String> {
    let conn = Connection::open(db).unwrap();
    let mut stmt = conn.prepare(sql).unwrap();
    let rows = stmt
        .query_map([], |row| row.get::<_, Option<String>>(0))
        .unwrap();
    rows.map(|value| value.unwrap().unwrap_or_else(|| "-".into()))
        .collect()
}

fn exec(db: &Path, sql: &str) {
    Connection::open(db).unwrap().execute_batch(sql).unwrap();
}

/// Seed people with fixed ids: `s` (merge source) and `t` (merge target).
fn seed_merge_pair(db: &Path) {
    run_json(db, &["--json", "doctor"]);
    exec(
        db,
        "INSERT INTO people (id, full_name) VALUES ('s', 'Source Dup'), ('t', 'Target Person');
         INSERT INTO organizations (id, name) VALUES ('acme', 'Acme'), ('beta', 'Beta');",
    );
}

/// Dry-run then apply a merge of `s` into `t`, requiring identical reports and that
/// the dry run left the database alone.
fn merge_s_into_t(db: &Path) -> Value {
    let args = ["--json", "merge", "person", "--from", "s", "--to", "t"];
    let mut dry = run_json(db, &[&args[..], &["--dry-run"]].concat());
    assert_eq!(
        texts(db, "SELECT archived_at FROM people WHERE id = 's'"),
        ["-"]
    );
    let applied = run_json(db, &args);
    assert_eq!(dry["dryRun"], true);
    assert_eq!(dry["sourceArchived"], false);
    dry["dryRun"] = applied["dryRun"].clone();
    dry["sourceArchived"] = applied["sourceArchived"].clone();
    assert_eq!(dry, applied, "dry run must report what apply does");
    applied
}

const ROLE: &str = "SELECT COALESCE(current_organization_id, '-') || '|' ||
    COALESCE(current_title, '-') || '|' || COALESCE(current_department, '-') || '|' ||
    COALESCE(seniority, '-') FROM people WHERE id = ";

#[test]
fn merge_keeps_handles_stored_only_in_primary_columns() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    seed_merge_pair(&db);
    // Column-only contacts on both sides, as the app writes them.
    exec(
        &db,
        "UPDATE people SET primary_email = 'Ann@home.com', primary_phone = '+1 555 0100'
         WHERE id = 't';
         UPDATE people SET primary_email = 'ann@work.com' WHERE id = 's';",
    );

    let merged = merge_s_into_t(&db);
    assert_eq!(merged["emailsMoved"], 1);
    assert_eq!(merged["warnings"], serde_json::json!([]));
    assert_eq!(
        texts(
            &db,
            "SELECT normalized_email || ' ' || is_primary FROM person_emails
             WHERE person_id = 't' ORDER BY normalized_email"
        ),
        ["ann@home.com 1", "ann@work.com 0"]
    );
    assert_eq!(
        texts(
            &db,
            "SELECT primary_email || ' ' || primary_phone FROM people WHERE id = 't'"
        ),
        ["Ann@home.com +1 555 0100"]
    );
}

#[test]
fn removing_or_moving_another_handle_keeps_a_column_only_primary() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    seed_merge_pair(&db);
    exec(
        &db,
        "UPDATE people SET primary_email = 'ann@home.com', primary_phone = 'ask reception'
         WHERE id = 't';
         UPDATE people SET primary_email = 'moved@x.com' WHERE id = 's';",
    );
    let email = |action: &str, value: &str| {
        run_json(
            &db,
            &["--json", "person", "email", action, "t", "--email", value],
        )
    };

    assert_eq!(email("remove", "typo@x.com")["removed"], 0);
    run_json(
        &db,
        &[
            "--json",
            "repair",
            "person-email",
            "move",
            "--email",
            "moved@x.com",
            "--from",
            "s",
            "--to",
            "t",
        ],
    );
    run_json(
        &db,
        &[
            "--json",
            "person",
            "phone",
            "add",
            "t",
            "--phone",
            "+1 555 0101",
        ],
    );
    assert_eq!(
        texts(
            &db,
            "SELECT COALESCE(primary_email, '-') || '|' || COALESCE(primary_phone, '-')
             FROM people WHERE id IN ('s', 't') ORDER BY id"
        ),
        ["-|-", "ann@home.com|ask reception"]
    );

    // Removing the primary itself still works, and falls back to the other handle.
    assert_eq!(email("remove", "ann@home.com")["removed"], 1);
    assert_eq!(
        texts(&db, "SELECT primary_email FROM people WHERE id = 't'"),
        ["moved@x.com"]
    );
}

#[test]
fn merge_keeps_enriched_role_without_a_current_affiliation() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    seed_merge_pair(&db);
    run_json(
        &db,
        &[
            "--json",
            "enrich",
            "person",
            "t",
            "--current-title",
            "CTO",
            "--current-department",
            "Eng",
        ],
    );
    run_json(
        &db,
        &["--json", "enrich", "person", "s", "--seniority", "exec"],
    );
    // Only a past job moves over; it must not reset the role.
    exec(
        &db,
        "INSERT INTO affiliations (id, person_id, organization_id, title)
           VALUES ('a1', 's', 'beta', 'Intern');
         UPDATE people SET seniority = 'exec' WHERE id = 's';",
    );

    let merged = merge_s_into_t(&db);
    assert_eq!(merged["profileFieldsFilled"], 1);
    assert_eq!(merged["affiliationsMoved"], 1);
    assert_eq!(texts(&db, &format!("{ROLE}'t'")), ["-|CTO|Eng|exec"]);
    assert_eq!(texts(&db, &format!("{ROLE}'s'")), ["-|-|-|exec"]);
}

#[test]
fn merge_does_not_mix_two_current_jobs() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    seed_merge_pair(&db);
    exec(
        &db,
        "INSERT INTO affiliations (id, person_id, organization_id, title, department, is_current)
           VALUES ('a1', 't', 'acme', 'CTO', NULL, 1), ('a2', 's', 'beta', 'Chef', 'Kitchen', 1);",
    );

    let merged = merge_s_into_t(&db);
    assert_eq!(merged["profileFieldsFilled"], 0);
    assert_eq!(texts(&db, &format!("{ROLE}'t'")), ["acme|CTO|-|-"]);
    assert_eq!(
        texts(
            &db,
            "SELECT id FROM affiliations WHERE person_id = 't' ORDER BY id"
        ),
        ["a1", "a2"]
    );
}

#[test]
fn merge_takes_over_a_current_job_whole() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    seed_merge_pair(&db);
    // The target's role has no affiliation behind it; the source holds a real job.
    exec(
        &db,
        "UPDATE people SET current_title = 'Engineer', current_department = 'Platform'
           WHERE id = 't';
         INSERT INTO affiliations (id, person_id, organization_id, title, is_current)
           VALUES ('a1', 's', 'beta', 'CTO', 1);",
    );
    let merged = merge_s_into_t(&db);
    assert_eq!(texts(&db, &format!("{ROLE}'t'")), ["beta|CTO|-|-"]);
    assert!(merged["warnings"].to_string().contains("Engineer"));

    // Enriching something else must not write a stale title into the job.
    run_json(
        &db,
        &["--json", "enrich", "person", "t", "--seniority", "exec"],
    );
    assert_eq!(texts(&db, "SELECT title FROM affiliations"), ["CTO"]);
}

#[test]
fn merge_completes_an_untitled_job_from_the_targets_role() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    seed_merge_pair(&db);
    exec(
        &db,
        "UPDATE people SET current_title = 'CTO' WHERE id = 't';
         INSERT INTO affiliations (id, person_id, organization_id, department, is_current)
           VALUES ('a1', 's', 'beta', 'Eng', 1);",
    );
    merge_s_into_t(&db);
    assert_eq!(texts(&db, &format!("{ROLE}'t'")), ["beta|CTO|Eng|-"]);
}

#[test]
fn a_past_title_does_not_relabel_the_current_job() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    seed_merge_pair(&db);
    let affiliate = |extra: &[&str]| {
        let base = ["--json", "affiliate", "--person", "t", "--org", "acme"];
        run_json(&db, &[&base[..], extra].concat());
    };
    affiliate(&["--current"]);
    affiliate(&["--title", "Intern"]);
    assert_eq!(
        texts(
            &db,
            "SELECT COALESCE(title, '-') || is_current FROM affiliations ORDER BY is_current"
        ),
        ["Intern0", "-1"]
    );
}

#[test]
fn enriching_back_to_an_earlier_title_keeps_its_details() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    seed_merge_pair(&db);
    exec(
        &db,
        "INSERT INTO affiliations
           (id, person_id, organization_id, title, department, seniority, is_current)
         VALUES ('a1', 't', 'acme', 'Sales Lead', 'Sales', NULL, 0),
                ('a2', 't', 'acme', 'Engineer', 'Eng', 'senior', 1);",
    );
    run_json(
        &db,
        &[
            "--json",
            "enrich",
            "person",
            "t",
            "--current-title",
            "Sales Lead",
        ],
    );
    assert_eq!(
        texts(&db, &format!("{ROLE}'t'")),
        ["acme|Sales Lead|Sales|-"]
    );
    assert_eq!(
        texts(&db, "SELECT department FROM affiliations ORDER BY id"),
        ["Sales", "Eng"]
    );
}

#[test]
fn merge_carries_details_of_a_duplicate_affiliation() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    seed_merge_pair(&db);
    exec(
        &db,
        "INSERT INTO affiliations
           (id, person_id, organization_id, title, is_current, started_on, ended_on, notes,
            evidence_ref_id)
         VALUES ('a-t', 't', 'acme', 'CTO', 0, NULL, '2024-01-01', 'first stint', NULL),
                ('a-s', 's', 'acme', 'CTO', 1, '2025-02-01', NULL, 'came back', 'ev-1');",
    );

    assert_eq!(merge_s_into_t(&db)["affiliationsMerged"], 1);
    assert_eq!(
        texts(
            &db,
            "SELECT id || '|' || is_current || '|' || started_on || '|' ||
                    COALESCE(ended_on, '-') || '|' || replace(notes, char(10), '/') || '|' ||
                    evidence_ref_id
             FROM affiliations"
        ),
        ["a-t|1|2025-02-01|-|first stint//came back|ev-1"]
    );
}

#[test]
fn merge_keeps_relationship_evidence_and_assignee_role() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    seed_merge_pair(&db);
    exec(
        &db,
        "INSERT INTO people (id, full_name) VALUES ('x', 'Xena Fox'), ('y', 'Yuri Gray');",
    );
    let interaction = seeded_interaction(&db, "Sam mentors Xena and advises Yuri.");
    let evidence = format!("interaction:{}#0", interaction["id"].as_str().unwrap());
    for (to, kind) in [("person:x", "mentor"), ("person:y", "advisor")] {
        run_json(
            &db,
            &[
                "--json",
                "add",
                "relationship",
                "--from",
                "person:s",
                "--to",
                to,
                "--kind",
                kind,
                "--evidence",
                &evidence,
            ],
        );
    }
    run_json(
        &db,
        &[
            "--json",
            "add",
            "task",
            "--title",
            "Send deck",
            "--assignee",
            "s",
            "--link",
            "person:t",
        ],
    );

    let merged = merge_s_into_t(&db);
    assert_eq!(merged["evidenceRefsMoved"], 2);
    assert_eq!(merged["evidenceRefsMerged"], 0);
    assert_eq!(merged["taskLinksMerged"], 1);
    assert_eq!(
        texts(
            &db,
            "SELECT pr.kind FROM person_relationships pr
             JOIN evidence_refs er ON er.id = pr.evidence_ref_id AND er.subject_id = 't'
             ORDER BY pr.kind"
        ),
        ["advisor", "mentor"]
    );
    assert_eq!(
        texts(&db, "SELECT person_id || ' ' || role FROM task_people"),
        ["t assignee"]
    );
}

#[test]
fn accepting_a_suggestion_after_a_merge_links_the_canonical_person() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    seed_merge_pair(&db);
    let suggestion = run_json(
        &db,
        &[
            "--json", "suggest", "project", "--title", "Garden", "--link", "person:s",
        ],
    );

    assert_eq!(merge_s_into_t(&db)["suggestionLinksMoved"], 1);
    run_json(
        &db,
        &[
            "--json",
            "suggest",
            "accept",
            suggestion["id"].as_str().unwrap(),
        ],
    );
    assert_eq!(texts(&db, "SELECT person_id FROM project_people"), ["t"]);
}

#[test]
fn unlinking_an_employer_refreshes_search_text_and_spares_an_unrelated_role() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    seed_merge_pair(&db);
    run_json(
        &db,
        &[
            "--json",
            "affiliate",
            "--person",
            "t",
            "--org",
            "acme",
            "--title",
            "Archduke",
            "--current",
        ],
    );
    run_json(
        &db,
        &["--json", "person", "rename", "t", "--full-name", "Tara Q"],
    );
    let chunk = "SELECT text FROM content_chunks WHERE record_type = 'person' AND record_id = 't'";
    assert!(texts(&db, chunk)[0].contains("Archduke"));
    let unlink = |org: &str| {
        run_json(
            &db,
            &[
                "--json",
                "unlink",
                "person:t",
                &format!("organization:{org}"),
                "--reason",
                "wrong employer",
            ],
        )
    };
    unlink("acme");
    assert_eq!(texts(&db, chunk), ["Tara Q"]);

    // A role with no affiliation behind it survives losing a past one.
    exec(
        &db,
        "INSERT INTO affiliations (id, person_id, organization_id, title)
           VALUES ('past', 't', 'beta', 'Intern');
         UPDATE people SET current_title = 'CTO' WHERE id = 't';",
    );
    unlink("beta");
    assert_eq!(texts(&db, &format!("{ROLE}'t'")), ["-|CTO|-|-"]);
}

#[test]
fn enriching_a_role_updates_the_current_affiliation() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    seed_merge_pair(&db);
    let affiliate = |org: &str, title: &str, current: bool| {
        let mut args = vec![
            "--json",
            "affiliate",
            "--person",
            "t",
            "--org",
            org,
            "--title",
            title,
        ];
        if current {
            args.push("--current");
        }
        run_json(&db, &args);
    };
    let enrich = |title: &str| {
        run_json(
            &db,
            &["--json", "enrich", "person", "t", "--current-title", title],
        );
    };
    affiliate("acme", "Engineer", true);
    enrich("CTO");
    // Any affiliation write recomputes the role from the current affiliation.
    affiliate("beta", "Intern", false);
    assert_eq!(texts(&db, &format!("{ROLE}'t'")), ["acme|CTO|-|-"]);

    // The new title already has a row at this employer: that row becomes current.
    affiliate("acme", "Advisor", false);
    enrich("Advisor");
    assert_eq!(texts(&db, &format!("{ROLE}'t'")), ["acme|Advisor|-|-"]);
    assert_eq!(
        texts(
            &db,
            "SELECT title || ' ' || is_current FROM affiliations
             WHERE organization_id = 'acme' ORDER BY title"
        ),
        ["Advisor 1", "CTO 0"]
    );
}

#[test]
fn relationship_names_match_unicode_case_and_literal_wildcards() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    seed_merge_pair(&db);
    exec(
        &db,
        "INSERT INTO people (id, full_name) VALUES ('e', 'Élodie Martin'), ('b', 'Solo Bee');",
    );
    let interaction = seeded_interaction(&db, "Übergabe am Montag mit Élodie.");
    let evidence = format!(
        "interaction:{}~übergabe AM Montag",
        interaction["id"].as_str().unwrap()
    );
    let relate = |to: &str| {
        run(
            &db,
            &[
                "--json",
                "add",
                "relationship",
                "--from",
                "person:t",
                "--to",
                to,
                "--kind",
                "knows",
                "--evidence",
                &evidence,
            ],
        )
    };
    for name in ["élodie martin", "ÉLO"] {
        let out = relate(name);
        assert!(
            out.status.success(),
            "{name}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
    for name in ["S_lo", "olo%Bee"] {
        let out = relate(name);
        assert!(!out.status.success(), "{name} must not match Solo Bee");
        assert!(String::from_utf8_lossy(&out.stderr).contains("not found"));
    }
}
