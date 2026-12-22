use crate::common::*;

#[test]
fn add_fact_source_identity_is_idempotent_and_refreshable() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    run_json(
        &db,
        &[
            "--json",
            "source",
            "ensure",
            "--slug",
            "friend_crm",
            "--name",
            "Friend CRM",
        ],
    );
    let person = run_json(
        &db,
        &["--json", "add", "person", "--full-name", "Fact Subject"],
    );
    let subject = format!("person:{}", person["id"].as_str().unwrap());
    let first = run_json(
        &db,
        &[
            "--json",
            "add",
            "fact",
            "--subject",
            &subject,
            "--key",
            "membership",
            "--value-text",
            "Original membership fact",
            "--source",
            "friend_crm",
            "--external-kind",
            "membership",
            "--external-id",
            "fact-subject:membership",
        ],
    );
    assert_eq!(first["isDuplicate"], false);
    let second = run_json(
        &db,
        &[
            "--json",
            "add",
            "fact",
            "--subject",
            &subject,
            "--key",
            "membership",
            "--value-text",
            "Changed but not refreshed",
            "--source",
            "friend_crm",
            "--external-kind",
            "membership",
            "--external-id",
            "fact-subject:membership",
        ],
    );
    assert_eq!(second["isDuplicate"], true);
    assert_eq!(second["refreshed"], false);

    let conn = Connection::open(&db).unwrap();
    let before_refresh: String = conn
        .query_row(
            "SELECT value_text FROM extracted_facts WHERE id = ?1",
            [first["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(before_refresh, "Original membership fact");
    drop(conn);

    let refreshed = run_json(
        &db,
        &[
            "--json",
            "add",
            "fact",
            "--subject",
            &subject,
            "--key",
            "membership",
            "--value-text",
            "Refreshed membership fact",
            "--source",
            "friend_crm",
            "--external-kind",
            "membership",
            "--external-id",
            "fact-subject:membership",
            "--refresh",
        ],
    );
    assert_eq!(refreshed["isDuplicate"], true);
    assert_eq!(refreshed["refreshed"], true);
    let conn = Connection::open(&db).unwrap();
    let after_refresh: String = conn
        .query_row(
            "SELECT value_text FROM extracted_facts WHERE id = ?1",
            [first["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(after_refresh, "Refreshed membership fact");
}

#[test]
fn promote_fact_uses_value_only_claim_and_repairs_duplicate_claim() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let interaction = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "meeting",
            "--title",
            "Picardo feedback",
            "--text",
            "Scott Shreeve wanted a clearer place in Picardo to see uploaded records.",
        ],
    );
    let interaction_id = interaction["id"].as_str().unwrap();
    let interaction_ref = format!("interaction:{interaction_id}");
    let evidence = format!("{interaction_ref}~uploaded records");
    let claim = "Scott Shreeve wanted a clearer place in Picardo to see uploaded records.";
    let fact = run_json(
        &db,
        &[
            "--json",
            "add",
            "fact",
            "--subject",
            &interaction_ref,
            "--key",
            "product_feedback",
            "--value-text",
            claim,
            "--source-record",
            &interaction_ref,
            "--evidence",
            &evidence,
        ],
    );
    let fact_id = fact["id"].as_str().unwrap();
    let memory = run_json(
        &db,
        &[
            "--json",
            "promote",
            "fact",
            fact_id,
            "--memory-kind",
            "fact",
        ],
    );
    let memory_id = memory["id"].as_str().unwrap();
    assert_eq!(memory["isDuplicate"], false);

    let conn = Connection::open(&db).unwrap();
    let (stored_claim, promoted_from_fact_id): (String, Option<String>) = conn
        .query_row(
            "SELECT claim, promoted_from_fact_id FROM memories WHERE id = ?1",
            [memory_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(stored_claim, claim);
    assert!(!stored_claim.contains("interaction:"));
    assert!(!stored_claim.contains("product_feedback"));
    assert_eq!(promoted_from_fact_id.as_deref(), Some(fact_id));

    let fact_key: String = conn
        .query_row(
            "SELECT key FROM extracted_facts WHERE id = ?1",
            [fact_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(fact_key, "product_feedback");

    let link_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM memory_links
             WHERE memory_id = ?1 AND record_type = 'interaction' AND record_id = ?2",
            (memory_id, interaction_id),
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(link_count, 1);

    let chunk_text: String = conn
        .query_row(
            "SELECT text FROM content_chunks
             WHERE record_type = 'memory' AND record_id = ?1 AND chunk_index = 0",
            [memory_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(chunk_text, claim);

    let evidence_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM evidence_refs
             WHERE subject_type = 'memory' AND subject_id = ?1",
            [memory_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(evidence_count, 1);

    let old_claim = format!("interaction:{interaction_id} product_feedback: {claim}");
    conn.execute(
        "UPDATE memories SET claim = ?1 WHERE id = ?2",
        (old_claim.as_str(), memory_id),
    )
    .unwrap();
    conn.execute(
        "UPDATE content_chunks SET text = ?1
         WHERE record_type = 'memory' AND record_id = ?2 AND chunk_index = 0",
        (old_claim.as_str(), memory_id),
    )
    .unwrap();

    let duplicate = run_json(
        &db,
        &[
            "--json",
            "promote",
            "fact",
            fact_id,
            "--memory-kind",
            "fact",
        ],
    );
    assert_eq!(duplicate["id"], memory["id"]);
    assert_eq!(duplicate["isDuplicate"], true);

    let (repaired_claim, repaired_chunk): (String, String) = conn
        .query_row(
            "SELECT m.claim, cc.text
             FROM memories m
             JOIN content_chunks cc
               ON cc.record_type = 'memory'
              AND cc.record_id = m.id
              AND cc.chunk_index = 0
             WHERE m.id = ?1",
            [memory_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(repaired_claim, claim);
    assert_eq!(repaired_chunk, claim);
}

#[test]
fn import_context_bundles_everything_an_import_needs() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);

    // Empty brain: self is null, sources are seeded, counts are zero.
    let empty = run_json(&db, &["--json", "import-context"]);
    assert!(empty["self"].is_null(), "no self yet");
    assert!(
        empty["sources"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["slug"] == "gmail"),
        "seeded sources are listed"
    );
    assert_eq!(empty["counts"]["people"], 0);

    // Populate: self, an existing project + org, a source-backed interaction, and an
    // open suggestion.
    run_json(
        &db,
        &[
            "--json",
            "self",
            "set",
            "--full-name",
            "Alex MacCaw",
            "--email",
            "alex@maccaw.org",
        ],
    );
    run_json(
        &db,
        &["--json", "add", "project", "--name", "Existing Project"],
    );
    run_json(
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
    run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Thread",
            "--source",
            "gmail",
            "--external-kind",
            "thread",
            "--external-id",
            "thr-1",
            "--occurred-at",
            "2026-06-19T10:00:00Z",
            "--text",
            "body",
        ],
    );
    run_json(
        &db,
        &["--json", "suggest", "project", "--title", "West Elizabeth"],
    );

    let ctx = run_json(&db, &["--json", "import-context"]);
    assert_eq!(ctx["self"]["configured"], true);
    assert_eq!(ctx["self"]["fullName"], "Alex MacCaw");
    assert!(
        ctx["projects"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["name"] == "Existing Project"),
        "existing projects are listed to link"
    );
    assert!(
        ctx["organizations"]
            .as_array()
            .unwrap()
            .iter()
            .any(|o| o["name"] == "Evensen Design"),
        "existing organizations are listed to link"
    );
    assert_eq!(ctx["openSuggestions"].as_array().unwrap().len(), 1);

    // Per-source watermark from the imported interaction.
    let gmail = ctx["imports"]
        .as_array()
        .unwrap()
        .iter()
        .find(|w| w["source"] == "gmail")
        .expect("gmail watermark present");
    assert_eq!(gmail["latestAt"], "2026-06-19T10:00:00Z");
    assert_eq!(gmail["count"], 1);
    assert_eq!(ctx["counts"]["interactions"], 1);
}

#[test]
fn import_document_records_identity_provenance_and_finalizes() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let person = run_json(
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
    let project = run_json(
        &db,
        &["--json", "add", "project", "--name", "Project Alpha"],
    );
    let person_link = format!("person:{}", person["id"].as_str().unwrap());
    let project_link = format!("project:{}", project["id"].as_str().unwrap());

    let document = run_json(
        &db,
        &[
            "--json",
            "import",
            "document",
            "--title",
            "Reflect note: Project Alpha",
            "--text",
            "Maya Chen confirmed Project Alpha should launch with the new credential flow.",
            "--source",
            "reflect_notes",
            "--external-kind",
            "note",
            "--external-id",
            "reflect-note-1",
            "--original-path",
            "/Users/alex/Documents/reflect-maccman2/project-alpha.md",
            "--original-url",
            "reflect://note/reflect-note-1",
            "--link",
            &person_link,
            "--link",
            &project_link,
        ],
    );
    let document_id = document["id"].as_str().unwrap();
    let document_ref = format!("document:{document_id}");
    let document_alias_ref = format!("doc:{document_id}");
    let evidence = format!("{document_ref}~credential flow");

    run_json(
        &db,
        &[
            "--json",
            "add",
            "ai-note",
            "--kind",
            "summary",
            "--subject",
            &document_alias_ref,
            "--text",
            "Project Alpha should launch with the credential flow.",
            "--evidence",
            &evidence,
        ],
    );
    let fact = run_json(
        &db,
        &[
            "--json",
            "add",
            "fact",
            "--subject",
            &document_ref,
            "--key",
            "decision",
            "--value-text",
            "Project Alpha should launch with the credential flow.",
            "--source-record",
            &document_ref,
            "--confidence",
            "0.9",
            "--evidence",
            &evidence,
        ],
    );
    let memory = run_json(
        &db,
        &[
            "--json",
            "promote",
            "fact",
            fact["id"].as_str().unwrap(),
            "--memory-kind",
            "decision",
        ],
    );
    assert_eq!(memory["isDuplicate"], false);
    assert_eq!(memory["chunkCount"], 1);
    let duplicate_memory = run_json(
        &db,
        &[
            "--json",
            "promote",
            "fact",
            fact["id"].as_str().unwrap(),
            "--memory-kind",
            "decision",
        ],
    );
    assert_eq!(duplicate_memory["id"], memory["id"]);
    assert_eq!(duplicate_memory["isDuplicate"], true);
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
            &document_ref,
        ],
    );

    let finalized = run_json(
        &db,
        &[
            "--json",
            "import",
            "finalize",
            "--record",
            &document_alias_ref,
        ],
    );
    assert_eq!(finalized["complete"], true);
    assert!(finalized["missing"].as_array().unwrap().is_empty());
    let finalized_again = run_json(
        &db,
        &["--json", "import", "finalize", "--record", &document_ref],
    );
    assert_eq!(finalized_again["complete"], true);

    let conn = Connection::open(&db).unwrap();
    let identity_count: i64 = conn
        .query_row(
            "SELECT COUNT(*)
             FROM external_identities
             WHERE entity_type = 'document'
               AND entity_id = ?1
               AND kind = 'note'
               AND external_id = 'reflect-note-1'",
            [document_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(identity_count, 1);
    let (provenance_count, finalized_count, memory_count, memory_chunks): (i64, i64, i64, i64) =
        conn.query_row(
            "SELECT COUNT(*),
                    SUM(CASE WHEN provenance_kind = 'finalized' THEN 1 ELSE 0 END),
                    (SELECT COUNT(*) FROM memories WHERE promoted_from_fact_id = ?2),
                    (SELECT COUNT(*) FROM content_chunks
                     WHERE record_type = 'memory' AND record_id = ?3)
             FROM record_provenance
             WHERE record_type = 'document'
               AND record_id = ?1
               AND provenance_kind IN ('imported', 'finalized')",
            (
                document_id,
                fact["id"].as_str().unwrap(),
                memory["id"].as_str().unwrap(),
            ),
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(provenance_count, 2);
    assert_eq!(finalized_count, 1);
    assert_eq!(memory_count, 1);
    assert_eq!(memory_chunks, 1);
}

#[test]
fn import_document_reimport_by_source_identity_refreshes_body_and_chunks() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let first = run_json(
        &db,
        &[
            "--json",
            "import",
            "document",
            "--title",
            "Reflect note",
            "--text",
            "Old searchable marker.",
            "--source",
            "reflect_notes",
            "--external-kind",
            "note",
            "--external-id",
            "reflect-note-refresh",
        ],
    );
    let second = run_json(
        &db,
        &[
            "--json",
            "import",
            "document",
            "--title",
            "Reflect note",
            "--text",
            "New searchable marker.",
            "--source",
            "reflect_notes",
            "--external-kind",
            "note",
            "--external-id",
            "reflect-note-refresh",
        ],
    );
    assert_eq!(second["isDuplicate"], true);
    assert_eq!(second["id"], first["id"]);
    assert_eq!(second["chunkCount"], 1);

    let conn = Connection::open(&db).unwrap();
    let body: String = conn
        .query_row(
            "SELECT body_text FROM documents WHERE id = ?1",
            [first["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(body, "New searchable marker.");
    let stale_chunks: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM content_chunks
             WHERE record_type = 'document'
               AND record_id = ?1
               AND text LIKE '%Old searchable marker%'",
            [first["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(stale_chunks, 0);
    let fresh_chunks: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM content_chunks
             WHERE record_type = 'document'
               AND record_id = ?1
               AND text LIKE '%New searchable marker%'",
            [first["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(fresh_chunks, 1);
}

#[test]
fn evidence_refs_accept_transcript_chunks() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let interaction = run_json(
        &db,
        &[
            "--json",
            "import",
            "interaction",
            "--kind",
            "meeting",
            "--title",
            "Granola sync",
            "--text",
            "Meeting shell imported from Granola.",
            "--source",
            "granola",
            "--external-id",
            "granola-meeting-1",
            "--participant",
            "speaker:Alex MacCaw <alex@example.com>",
        ],
    );
    let interaction_id = interaction["id"].as_str().unwrap();
    let transcript = run_json(
        &db,
        &[
            "--json",
            "import",
            "transcript",
            "--interaction",
            interaction_id,
            "--text",
            "Alex: The credential flow needs to be ready before Friday.",
            "--source",
            "granola",
            "--external-kind",
            "transcript",
            "--external-id",
            "granola-transcript-1",
            "--transcribed-by",
            "granola",
        ],
    );
    let transcript_id = transcript["id"].as_str().unwrap();
    let interaction_ref = format!("interaction:{interaction_id}");
    let transcript_ref = format!("interaction_transcript:{transcript_id}");
    let evidence = format!("{transcript_ref}~credential flow");

    let fact = run_json(
        &db,
        &[
            "--json",
            "add",
            "fact",
            "--subject",
            &interaction_ref,
            "--key",
            "follow_up",
            "--value-text",
            "Credential flow needs to be ready before Friday.",
            "--source-record",
            &transcript_ref,
            "--evidence",
            &evidence,
        ],
    );

    let conn = Connection::open(&db).unwrap();
    let transcript_evidence: i64 = conn
        .query_row(
            "SELECT COUNT(*)
             FROM evidence_refs er
             JOIN content_chunks cc ON cc.id = er.chunk_id
             WHERE er.subject_type = 'extracted_fact'
               AND er.subject_id = ?1
               AND cc.record_type = 'interaction_transcript'
               AND cc.record_id = ?2",
            (fact["id"].as_str().unwrap(), transcript_id),
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(transcript_evidence, 1);
    let transcript_provenance: i64 = conn
        .query_row(
            "SELECT COUNT(*)
             FROM record_provenance
             WHERE record_type = 'interaction_transcript'
               AND record_id = ?1
               AND provenance_kind = 'imported'",
            [transcript_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(transcript_provenance, 1);
}

#[test]
fn import_finalize_accepts_transcript_chunks_for_interaction() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let person = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Alex MacCaw",
            "--email",
            "alex@example.com",
        ],
    );
    let project = run_json(
        &db,
        &["--json", "add", "project", "--name", "Credential Flow"],
    );
    let participant = "speaker:Alex MacCaw <alex@example.com>";
    let interaction = run_json(
        &db,
        &[
            "--json",
            "import",
            "interaction",
            "--kind",
            "meeting",
            "--title",
            "Granola sync",
            "--source",
            "granola",
            "--external-id",
            "granola-meeting-transcript-only",
            "--participant",
            participant,
        ],
    );
    let interaction_id = interaction["id"].as_str().unwrap();
    let transcript = run_json(
        &db,
        &[
            "--json",
            "import",
            "transcript",
            "--interaction",
            interaction_id,
            "--text",
            "Alex: The credential flow needs to be ready before Friday.",
            "--source",
            "granola",
            "--external-kind",
            "transcript",
            "--external-id",
            "granola-transcript-finalize",
            "--transcribed-by",
            "granola",
        ],
    );
    let transcript_id = transcript["id"].as_str().unwrap();
    let interaction_ref = format!("interaction:{interaction_id}");
    let transcript_ref = format!("interaction_transcript:{transcript_id}");
    let project_ref = format!("project:{}", project["id"].as_str().unwrap());
    let person_ref = format!("person:{}", person["id"].as_str().unwrap());
    let evidence = format!("{transcript_ref}~credential flow");

    run_json(
        &db,
        &[
            "--json",
            "add",
            "ai-note",
            "--kind",
            "summary",
            "--interaction",
            interaction_id,
            "--text",
            "The credential flow needs to be ready before Friday.",
            "--evidence",
            &evidence,
        ],
    );
    run_json(
        &db,
        &[
            "--json",
            "add",
            "fact",
            "--subject",
            &interaction_ref,
            "--key",
            "deadline",
            "--value-text",
            "The credential flow needs to be ready before Friday.",
            "--source-record",
            &transcript_ref,
            "--evidence",
            &evidence,
        ],
    );
    run_json(
        &db,
        &[
            "--json",
            "add",
            "task",
            "--title",
            "Ready the credential flow",
            "--link",
            &interaction_ref,
            "--link",
            &project_ref,
            "--link",
            &person_ref,
            "--evidence",
            &evidence,
        ],
    );
    run_json(
        &db,
        &[
            "--json",
            "tag",
            "ensure",
            "--name",
            "Credential Flow",
            "--slug",
            "credential-flow",
        ],
    );
    run_json(
        &db,
        &[
            "--json",
            "tag",
            "attach",
            "--tag",
            "credential-flow",
            "--record",
            &interaction_ref,
        ],
    );

    let finalized = run_json(
        &db,
        &["--json", "import", "finalize", "--record", &interaction_ref],
    );
    assert_eq!(finalized["complete"], true);
    assert!(finalized["missing"].as_array().unwrap().is_empty());
}

#[test]
fn import_transcript_rejects_external_identity_for_another_interaction() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let first = run_json(
        &db,
        &[
            "--json",
            "import",
            "interaction",
            "--kind",
            "meeting",
            "--title",
            "First meeting",
            "--text",
            "First shell.",
            "--source",
            "granola",
            "--external-id",
            "meeting-one",
        ],
    );
    let second = run_json(
        &db,
        &[
            "--json",
            "import",
            "interaction",
            "--kind",
            "meeting",
            "--title",
            "Second meeting",
            "--text",
            "Second shell.",
            "--source",
            "granola",
            "--external-id",
            "meeting-two",
        ],
    );
    run_json(
        &db,
        &[
            "--json",
            "import",
            "transcript",
            "--interaction",
            first["id"].as_str().unwrap(),
            "--text",
            "First transcript text.",
            "--source",
            "granola",
            "--external-kind",
            "transcript",
            "--external-id",
            "shared-transcript",
        ],
    );

    let out = run(
        &db,
        &[
            "--json",
            "import",
            "transcript",
            "--interaction",
            second["id"].as_str().unwrap(),
            "--text",
            "Second transcript text should not overwrite first.",
            "--source",
            "granola",
            "--external-kind",
            "transcript",
            "--external-id",
            "shared-transcript",
        ],
    );
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("belongs to interaction"));

    let conn = Connection::open(&db).unwrap();
    let first_text: String = conn
        .query_row(
            "SELECT raw_text FROM interaction_transcripts WHERE interaction_id = ?1",
            [first["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(first_text, "First transcript text.");
    let second_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM interaction_transcripts WHERE interaction_id = ?1",
            [second["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(second_count, 0);
}

#[test]
fn enrich_organization_reuses_profile_for_same_prompt_fingerprint() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let org = run_json(
        &db,
        &["--json", "add", "organization", "--name", "Example Labs"],
    );
    let org_id = org["id"].as_str().unwrap();

    let first = run_json(
        &db,
        &[
            "--json",
            "enrich",
            "organization",
            org_id,
            "--one-line-description",
            "Original profile text.",
            "--why-it-matters",
            "Original reason.",
            "--model",
            "agent-research",
            "--prompt-fingerprint",
            "org-profile-v1",
        ],
    );
    let second = run_json(
        &db,
        &[
            "--json",
            "enrich",
            "organization",
            org_id,
            "--one-line-description",
            "Updated profile text.",
            "--why-it-matters",
            "Updated reason.",
            "--model",
            "agent-research",
            "--prompt-fingerprint",
            "org-profile-v1",
        ],
    );
    assert_eq!(second["profileId"], first["profileId"]);

    let conn = Connection::open(&db).unwrap();
    let (profile_count, description, why): (i64, String, String) = conn
        .query_row(
            "SELECT COUNT(*), one_line_description, why_it_matters
             FROM organization_profiles
             WHERE organization_id = ?1",
            [org_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(profile_count, 1);
    assert_eq!(description, "Updated profile text.");
    assert_eq!(why, "Updated reason.");
}

#[test]
fn enrich_organization_reuses_profile_without_prompt_fingerprint() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let org = run_json(
        &db,
        &["--json", "add", "organization", "--name", "Example Labs"],
    );
    let org_id = org["id"].as_str().unwrap();

    let first = run_json(
        &db,
        &[
            "--json",
            "enrich",
            "organization",
            org_id,
            "--one-line-description",
            "Original profile text.",
        ],
    );
    let second = run_json(
        &db,
        &[
            "--json",
            "enrich",
            "organization",
            org_id,
            "--one-line-description",
            "Updated profile text.",
        ],
    );
    assert_eq!(second["profileId"], first["profileId"]);

    let conn = Connection::open(&db).unwrap();
    let (profile_count, description): (i64, String) = conn
        .query_row(
            "SELECT COUNT(*), one_line_description
             FROM organization_profiles
             WHERE organization_id = ?1",
            [org_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(profile_count, 1);
    assert_eq!(description, "Updated profile text.");
}

#[test]
fn import_finalize_supports_explicit_waivers_for_structured_events() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let event = run_json(
        &db,
        &[
            "--json",
            "import",
            "interaction",
            "--kind",
            "event",
            "--title",
            "Calendar: flight to SFO",
            "--occurred-at",
            "2026-07-09T09:00:00Z",
            "--source",
            "google_calendar",
            "--external-kind",
            "event",
            "--external-id",
            "calendar-event-waived-1",
        ],
    );
    assert_eq!(event["chunkCount"], 0);
    let event_id = event["id"].as_str().unwrap();
    let event_ref = format!("interaction:{event_id}");

    run_json(
        &db,
        &[
            "--json",
            "add",
            "ai-note",
            "--kind",
            "summary",
            "--interaction",
            event_id,
            "--text",
            "Structured calendar travel block.",
        ],
    );
    run_json(
        &db,
        &[
            "--json", "tag", "ensure", "--name", "Travel", "--slug", "travel",
        ],
    );
    run_json(
        &db,
        &[
            "--json", "tag", "attach", "--tag", "travel", "--record", &event_ref,
        ],
    );

    let before = run_json(
        &db,
        &["--json", "import", "finalize", "--record", &event_ref],
    );
    assert_eq!(before["complete"], false);
    assert!(before["missing"]
        .as_array()
        .unwrap()
        .iter()
        .any(|missing| missing == "rawText"));
    assert!(before["missing"]
        .as_array()
        .unwrap()
        .iter()
        .any(|missing| missing == "chunks"));
    assert!(before["missing"]
        .as_array()
        .unwrap()
        .iter()
        .any(|missing| missing == "participantsOrEntities"));

    let still_incomplete = run_json(
        &db,
        &[
            "--json",
            "import",
            "finalize",
            "--record",
            &event_ref,
            "--no-entities",
            "--no-project-or-task-link",
            "--no-derived-actions",
            "--no-extracted-facts",
        ],
    );
    assert_eq!(still_incomplete["complete"], false);
    assert!(still_incomplete["missing"]
        .as_array()
        .unwrap()
        .iter()
        .any(|missing| missing == "rawText"));

    let finalized = run_json(
        &db,
        &[
            "--json",
            "import",
            "finalize",
            "--record",
            &event_ref,
            "--raw-text-unavailable",
            "--no-entities",
            "--no-project-or-task-link",
            "--no-derived-actions",
            "--no-extracted-facts",
        ],
    );
    assert_eq!(finalized["complete"], true);
    assert_eq!(finalized["waivers"]["rawTextUnavailable"], true);
    assert_eq!(finalized["waivers"]["noEntities"], true);
    assert_eq!(finalized["waivers"]["noExtractedFacts"], true);

    let audit = run_json(&db, &["--json", "import", "audit", "--limit", "10"]);
    assert_eq!(audit["incompleteCount"], 0);
}

#[test]
fn enrich_organization_normalizes_domain() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);

    let org = run_json(
        &db,
        &[
            "--json",
            "add",
            "organization",
            "--name",
            "Northwind Studio",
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
            "--domain",
            "https://www.NorthwindStudio.CO.UK/about?ref=1",
        ],
    );

    let shown = run_json(&db, &["--json", "show", "organization", org_id]);
    assert_eq!(shown["domain"], "northwindstudio.co.uk");
}

/// Every completeness check, in the order `import audit` and `import finalize`
/// report them.
const COMPLETENESS_CHECKS: [&str; 9] = [
    "sourceIdentity",
    "rawText",
    "participantsOrEntities",
    "aiNote",
    "extractedFacts",
    "projectOrTaskLinks",
    "evidenceBackedTasksOrMemories",
    "tags",
    "chunks",
];

fn finalize_missing(db: &Path, record: &str, waivers: &[&str]) -> Vec<String> {
    let mut args = vec!["--json", "import", "finalize", "--record", record];
    args.extend_from_slice(waivers);
    let result = run_json(db, &args);
    let missing: Vec<String> = serde_json::from_value(result["missing"].clone()).unwrap();
    assert_eq!(result["complete"], missing.is_empty());
    missing
}

/// The `missing` list `import audit` reports for one record; empty when the
/// audit does not list it.
fn audit_missing(db: &Path, record: &str) -> Vec<String> {
    let audit = run_json(db, &["--json", "import", "audit", "--limit", "10"]);
    let (kind, id) = record.split_once(':').unwrap();
    audit["incomplete"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["kind"] == kind && row["id"] == id)
        .map(|row| serde_json::from_value(row["missing"].clone()).unwrap())
        .unwrap_or_default()
}

/// Satisfy one check at a time and require audit and finalize to agree on what is
/// still missing after each step.
fn assert_checks_clear_one_by_one(record: &str, seed: &str, steps: [(&str, &str); 9]) {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    run_json(&db, &["--json", "status"]);
    let conn = Connection::open(&db).unwrap();
    conn.execute_batch(
        "INSERT INTO people (id, full_name) VALUES ('p', 'Maya Chen');
         INSERT INTO organizations (id, name) VALUES ('o', 'Acme');
         INSERT INTO projects (id, name) VALUES ('pr', 'Alpha');
         INSERT INTO tasks (id, title) VALUES ('t', 'Follow up');
         INSERT INTO tags (id, name, slug) VALUES ('tag', 'Travel', 'travel');",
    )
    .unwrap();
    conn.execute_batch(seed).unwrap();

    let mut expected = COMPLETENESS_CHECKS.to_vec();
    assert_eq!(audit_missing(&db, record), expected, "{record} initially");
    assert_eq!(finalize_missing(&db, record, &[]), expected);
    for (check, sql) in steps {
        conn.execute_batch(sql).unwrap();
        expected.retain(|missing| *missing != check);
        assert_eq!(audit_missing(&db, record), expected, "audit after {check}");
        assert_eq!(
            finalize_missing(&db, record, &[]),
            expected,
            "finalize after {check}"
        );
    }
    assert!(expected.is_empty());
}

#[test]
fn import_audit_and_finalize_agree_on_every_interaction_check() {
    assert_checks_clear_one_by_one(
        "interaction:i",
        // Archived facts and origin tasks never satisfy a check.
        "INSERT INTO interactions (id, title, body_text) VALUES ('i', 'Call', '  ');
         INSERT INTO extracted_facts (id, subject_type, subject_id, key, value_text, archived_at)
           VALUES ('old-fact', 'interaction', 'i', 'k', 'v', '2026-01-01');
         INSERT INTO tasks (id, title, origin_interaction_id, archived_at)
           VALUES ('old-task', 'Old', 'i', '2026-01-01');",
        [
            (
                "tags",
                "INSERT INTO taggings (id, tag_id, record_type, record_id)
                 VALUES ('tg', 'tag', 'interaction', 'i')",
            ),
            (
                "rawText",
                "UPDATE interactions SET body_text = 'Body' WHERE id = 'i'",
            ),
            (
                "sourceIdentity",
                "INSERT INTO external_identities (id, entity_type, entity_id, source_id, external_id)
                 VALUES ('ei', 'interaction', 'i', 'source_gmail', 'x')",
            ),
            (
                "participantsOrEntities",
                "INSERT INTO interaction_participants (id, interaction_id, display_name)
                 VALUES ('ip', 'i', 'Maya')",
            ),
            (
                "aiNote",
                "INSERT INTO ai_notes (id, interaction_id, content) VALUES ('an', 'i', 'Note')",
            ),
            (
                "extractedFacts",
                "INSERT INTO extracted_facts (id, subject_type, subject_id, key, value_text)
                 VALUES ('ef', 'interaction', 'i', 'k', 'v')",
            ),
            (
                "projectOrTaskLinks",
                "INSERT INTO project_interactions (id, project_id, interaction_id)
                 VALUES ('pi', 'pr', 'i')",
            ),
            (
                "chunks",
                "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text)
                 VALUES ('cc', 'interaction', 'i', 0, 'Body');
                 INSERT INTO evidence_refs (id, subject_type, subject_id, chunk_id)
                 VALUES ('er-note', 'ai_note', 'an', 'cc')",
            ),
            (
                "evidenceBackedTasksOrMemories",
                "INSERT INTO evidence_refs (id, subject_type, subject_id, chunk_id)
                 VALUES ('er', 'task', 't', 'cc')",
            ),
        ],
    );
}

#[test]
fn import_audit_and_finalize_accept_the_alternate_interaction_sources() {
    assert_checks_clear_one_by_one(
        "interaction:i",
        "INSERT INTO interactions (id) VALUES ('i');",
        [
            (
                "sourceIdentity",
                "INSERT INTO external_identities (id, entity_type, entity_id, source_id, external_id)
                 VALUES ('ei', 'interaction', 'i', 'source_zoom', 'x')",
            ),
            (
                "rawText",
                "INSERT INTO interaction_transcripts (id, interaction_id, raw_text)
                 VALUES ('tr', 'i', 'Hello')",
            ),
            (
                "participantsOrEntities",
                "INSERT INTO interaction_organizations (id, interaction_id, organization_id)
                 VALUES ('io', 'i', 'o')",
            ),
            (
                "aiNote",
                "INSERT INTO ai_notes (id, subject_type, subject_id, content)
                 VALUES ('an', 'interaction', 'i', 'Note')",
            ),
            (
                "extractedFacts",
                "INSERT INTO extracted_facts
                   (id, subject_type, subject_id, key, value_text, source_record_type, source_record_id)
                 VALUES ('ef', 'person', 'p', 'k', 'v', 'interaction', 'i')",
            ),
            (
                "projectOrTaskLinks",
                "UPDATE tasks SET origin_interaction_id = 'i' WHERE id = 't'",
            ),
            (
                "chunks",
                "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text)
                 VALUES ('cc', 'interaction_transcript', 'tr', 0, 'Hello')",
            ),
            (
                "evidenceBackedTasksOrMemories",
                "INSERT INTO evidence_refs (id, subject_type, subject_id, chunk_id)
                 VALUES ('er', 'memory', 'm', 'cc')",
            ),
            (
                "tags",
                "INSERT INTO taggings (id, tag_id, record_type, record_id)
                 VALUES ('tg', 'tag', 'interaction', 'i')",
            ),
        ],
    );
}

#[test]
fn import_audit_and_finalize_agree_on_every_document_check() {
    let seed = "INSERT INTO documents (id, title) VALUES ('d', 'Memo');";
    let identity = (
        "sourceIdentity",
        "INSERT INTO external_identities (id, entity_type, entity_id, source_id, external_id)
         VALUES ('ei', 'document', 'd', 'source_file', 'x')",
    );
    let raw_text = (
        "rawText",
        "UPDATE documents SET body_text = 'Body' WHERE id = 'd'",
    );
    let chunks = (
        "chunks",
        "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text)
         VALUES ('cc', 'document', 'd', 0, 'Body')",
    );
    let evidence = (
        "evidenceBackedTasksOrMemories",
        "INSERT INTO evidence_refs (id, subject_type, subject_id, chunk_id)
         VALUES ('er', 'task', 't', 'cc')",
    );
    let tags = (
        "tags",
        "INSERT INTO taggings (id, tag_id, record_type, record_id)
         VALUES ('tg', 'tag', 'document', 'd')",
    );
    assert_checks_clear_one_by_one(
        "document:d",
        seed,
        [
            identity,
            raw_text,
            (
                "participantsOrEntities",
                "INSERT INTO document_people (id, document_id, person_id) VALUES ('dp', 'd', 'p')",
            ),
            (
                "aiNote",
                "INSERT INTO ai_notes (id, document_id, content) VALUES ('an', 'd', 'Note')",
            ),
            (
                "extractedFacts",
                "INSERT INTO extracted_facts (id, subject_type, subject_id, key, value_text)
                 VALUES ('ef', 'document', 'd', 'k', 'v')",
            ),
            (
                "projectOrTaskLinks",
                "INSERT INTO task_documents (id, task_id, document_id) VALUES ('td', 't', 'd')",
            ),
            chunks,
            evidence,
            tags,
        ],
    );
    assert_checks_clear_one_by_one(
        "document:d",
        seed,
        [
            tags,
            chunks,
            evidence,
            (
                "projectOrTaskLinks",
                "UPDATE tasks SET origin_document_id = 'd' WHERE id = 't'",
            ),
            (
                "extractedFacts",
                "INSERT INTO extracted_facts
                   (id, subject_type, subject_id, key, value_text, source_record_type, source_record_id)
                 VALUES ('ef', 'person', 'p', 'k', 'v', 'document', 'd')",
            ),
            (
                "aiNote",
                "INSERT INTO ai_notes (id, subject_type, subject_id, content)
                 VALUES ('an', 'document', 'd', 'Note')",
            ),
            (
                "participantsOrEntities",
                "INSERT INTO document_organizations (id, document_id, organization_id)
                 VALUES ('do', 'd', 'o')",
            ),
            raw_text,
            identity,
        ],
    );
}

/// Kinds without a raw source only have the generic checks: they always count as
/// having text, entities, and project links.
#[test]
fn import_finalize_applies_only_generic_checks_to_other_record_kinds() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    run_json(&db, &["--json", "status"]);
    let conn = Connection::open(&db).unwrap();
    conn.execute_batch(
        "INSERT INTO people (id, full_name) VALUES ('p', 'Maya Chen');
         INSERT INTO tasks (id, title) VALUES ('t', 'Follow up');
         INSERT INTO tags (id, name, slug) VALUES ('tag', 'Travel', 'travel');",
    )
    .unwrap();

    assert_eq!(
        finalize_missing(&db, "person:p", &[]),
        [
            "sourceIdentity",
            "aiNote",
            "extractedFacts",
            "evidenceBackedTasksOrMemories",
            "tags",
            "chunks"
        ]
    );
    assert_eq!(
        finalize_missing(
            &db,
            "person:p",
            &[
                "--raw-text-unavailable",
                "--no-derived-actions",
                "--no-extracted-facts"
            ]
        ),
        ["sourceIdentity", "aiNote", "tags"],
        "unavailable raw text also waives chunks"
    );

    conn.execute_batch(
        "INSERT INTO external_identities (id, entity_type, entity_id, source_id, external_id)
           VALUES ('ei', 'person', 'p', 'source_gmail', 'x');
         INSERT INTO ai_notes (id, subject_type, subject_id, content)
           VALUES ('an', 'person', 'p', 'Note');
         INSERT INTO extracted_facts (id, subject_type, subject_id, key, value_text)
           VALUES ('ef', 'person', 'p', 'k', 'v');
         INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text)
           VALUES ('cc', 'person', 'p', 0, 'Maya Chen');
         INSERT INTO evidence_refs (id, subject_type, subject_id, chunk_id)
           VALUES ('er', 'task', 't', 'cc');
         INSERT INTO taggings (id, tag_id, record_type, record_id)
           VALUES ('tg', 'tag', 'person', 'p');",
    )
    .unwrap();
    assert!(finalize_missing(&db, "person:p", &[]).is_empty());
    assert!(finalize_missing(&db, "person:p", &[]).is_empty());
    let finalized: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM record_provenance
             WHERE record_type = 'person' AND record_id = 'p' AND provenance_kind = 'finalized'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(finalized, 1, "repeat finalize writes no second row");
}

#[test]
fn import_audit_lists_recent_unfinalized_records_per_kind() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    run_json(&db, &["--json", "status"]);
    let conn = Connection::open(&db).unwrap();
    conn.execute_batch(
        "INSERT INTO interactions (id, title, updated_at, archived_at) VALUES
           ('i-old', 'Old', '2026-01-01', NULL),
           ('i-untitled', NULL, '2026-01-02', NULL),
           ('i-finalized', 'Done', '2026-01-03', NULL),
           ('i-archived', 'Gone', '2026-01-04', '2026-01-04');
         INSERT INTO documents (id, title, updated_at) VALUES ('d', 'Memo', '2026-01-01');
         INSERT INTO record_provenance (id, record_type, record_id, provenance_kind)
           VALUES ('rp', 'interaction', 'i-finalized', 'finalized');",
    )
    .unwrap();

    let audit = run_json(&db, &["--json", "import", "audit", "--limit", "2"]);
    assert_eq!(audit["checkedPerKind"], 2);
    assert_eq!(audit["incompleteCount"], 2);
    let listed: Vec<(&str, &str, &str)> = audit["incomplete"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| {
            (
                row["kind"].as_str().unwrap(),
                row["id"].as_str().unwrap(),
                row["title"].as_str().unwrap(),
            )
        })
        .collect();
    // The finalized record is skipped after the per-kind limit is applied.
    assert_eq!(
        listed,
        [
            ("interaction", "i-untitled", "(untitled)"),
            ("document", "d", "Memo")
        ]
    );

    let text = run(&db, &["import", "audit", "--limit", "1"]);
    assert_eq!(
        String::from_utf8(text.stdout).unwrap(),
        "document:d missing 9\n"
    );
}

fn count(db: &Path, sql: &str) -> i64 {
    Connection::open(db)
        .unwrap()
        .query_row(sql, [], |row| row.get(0))
        .unwrap()
}

fn text(db: &Path, sql: &str) -> Option<String> {
    Connection::open(db)
        .unwrap()
        .query_row(sql, [], |row| row.get(0))
        .unwrap()
}

/// Run every command while another connection holds the write lock, then release
/// it well inside the CLI's 5s busy timeout.
fn run_while_locked(db: &Path, commands: &[&[&str]]) -> Vec<Output> {
    let writer = Connection::open(db).unwrap();
    writer.execute_batch("BEGIN IMMEDIATE").unwrap();
    let children: Vec<_> = commands
        .iter()
        .map(|args| {
            Command::new(BIN)
                .arg("--db")
                .arg(db)
                .args(*args)
                .env_remove("BRAIN_DB")
                .env_remove("BRAIN_ROOT")
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap()
        })
        .collect();
    // Only gives the commands time to reach the lock; a slow start still passes.
    std::thread::sleep(std::time::Duration::from_millis(700));
    writer.execute_batch("COMMIT").unwrap();
    children
        .into_iter()
        .map(|child| child.wait_with_output().unwrap())
        .collect()
}

#[test]
fn writes_wait_for_a_brief_concurrent_writer() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    run_json(&db, &["--json", "add", "person", "--full-name", "Nia Oz"]);

    let outputs = run_while_locked(
        &db,
        &[
            &[
                "add",
                "person",
                "--full-name",
                "Nia Oz",
                "--headline",
                "Chemist",
            ],
            &["import", "document", "--title", "Note", "--text", "Body."],
            &["self", "set", "--full-name", "Alex"],
        ],
    );
    for output in outputs {
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    assert_eq!(
        text(
            &db,
            "SELECT headline FROM people WHERE full_name = 'Nia Oz'"
        )
        .as_deref(),
        Some("Chemist")
    );
}

#[test]
fn parallel_imports_of_one_record_do_not_fork_it() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    run_json(&db, &["--json", "status"]);
    let person: &[&str] = &["add", "person", "--full-name", "Nia Oz"];
    let organization: &[&str] = &["add", "organization", "--name", "Same Org"];
    let document: &[&str] = &[
        "import",
        "document",
        "--title",
        "Doc",
        "--text",
        "Doc body.",
    ];
    let interaction: &[&str] = &[
        "import",
        "interaction",
        "--title",
        "Call",
        "--source",
        "granola",
        "--external-id",
        "m1",
    ];

    let outputs = run_while_locked(
        &db,
        &[
            person,
            person,
            organization,
            organization,
            document,
            document,
            interaction,
            interaction,
        ],
    );
    for output in outputs {
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    assert_eq!(
        count(
            &db,
            "SELECT COUNT(*) FROM people WHERE full_name = 'Nia Oz'"
        ),
        1
    );
    for table in ["organizations", "documents", "interactions"] {
        assert_eq!(
            count(&db, &format!("SELECT COUNT(*) FROM {table}")),
            1,
            "{table}"
        );
    }
}

#[test]
fn reimport_survives_a_key_an_older_version_gave_away() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let import = [
        "--json",
        "import",
        "interaction",
        "--title",
        "Kickoff",
        "--text",
        "Agenda",
        "--source",
        "granola",
        "--external-id",
        "m1",
    ];
    let id = run_json(&db, &import)["id"].clone();
    let document = run_json(
        &db,
        &[
            "--json", "import", "document", "--title", "Notes", "--text", "",
        ],
    );
    Connection::open(&db)
        .unwrap()
        .execute(
            "UPDATE external_identities SET entity_type = 'document', entity_id = ?1",
            [document["id"].as_str().unwrap()],
        )
        .unwrap();

    let out = run(&db, &import);
    assert!(out.status.success());
    let again: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!((&again["id"], &again["isDuplicate"]), (&id, &true.into()));
    assert!(String::from_utf8_lossy(&out.stderr).contains("--external-kind"));
}

#[test]
fn one_external_key_cannot_be_taken_by_another_record_type() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let key = [
        "--source",
        "granola",
        "--external-kind",
        "meeting",
        "--external-id",
        "m1",
    ];
    let import = |kind: &'static str, title: &'static str| {
        let mut args = vec!["--json", "import", kind, "--title", title, "--text", title];
        args.extend(key);
        args
    };
    let interaction = run_json(&db, &import("interaction", "Kickoff"));
    let id = interaction["id"].as_str().unwrap();

    let out = run(&db, &import("document", "Kickoff notes"));
    assert!(!out.status.success());
    let error: Value = serde_json::from_slice(&out.stderr).unwrap();
    assert_eq!(error["error"]["kind"], "external_identity_conflict");
    assert_eq!(error["error"]["existingRecordId"], id);
    let message = error["error"]["message"].as_str().unwrap();
    assert!(message.contains(&format!("interaction {id}")), "{message}");
    assert!(message.contains("--external-kind"), "{message}");
    assert_eq!(count(&db, "SELECT COUNT(*) FROM documents"), 0);
    assert_eq!(count(&db, "SELECT COUNT(*) FROM content_chunks"), 1);

    let again = run_json(&db, &import("interaction", "Kickoff"));
    assert_eq!(again["id"], id, "the live owner keeps its identity");
    assert_eq!(again["isDuplicate"], true);

    // Once the owner is archived the key is free, whatever type asks for it.
    run_json(&db, &["--json", "archive", "interaction", id]);
    let document = run_json(&db, &import("document", "Kickoff notes"));
    assert_eq!(
        text(&db, "SELECT entity_id FROM external_identities").as_deref(),
        document["id"].as_str()
    );
}

#[test]
fn documents_with_the_same_text_stay_separate_records() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let titled = |title: &'static str| {
        run_json(
            &db,
            &["--json", "add", "document", "--title", title, "--text", ""],
        )
    };
    assert_ne!(
        titled("Passport renewal")["id"],
        titled("Boiler manual")["id"]
    );

    let note = |id: &'static str, body: &'static str| {
        run_json(
            &db,
            &[
                "--json",
                "import",
                "document",
                "--title",
                id,
                "--text",
                body,
                "--source",
                "reflect_notes",
                "--external-kind",
                "note",
                "--external-id",
                id,
            ],
        )
    };
    // A note stored by hand is adopted by the first upstream import of it.
    let by_hand = run_json(
        &db,
        &[
            "--json", "add", "document", "--title", "n1", "--text", "Template",
        ],
    );
    let first = note("n1", "Template");
    assert_eq!(first["id"], by_hand["id"]);
    let second = note("n2", "Template");
    assert_eq!(second["isDuplicate"], false);

    note("n2", "Second day");
    note("n1", "First day");
    for (record, body) in [(&first, "First day"), (&second, "Second day")] {
        let stored = text(
            &db,
            &format!(
                "SELECT body_text FROM documents WHERE id = '{}'",
                record["id"].as_str().unwrap()
            ),
        );
        assert_eq!(stored.as_deref(), Some(body));
    }
}

#[test]
fn transcript_follows_a_meeting_reimported_after_archive() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let meeting = || {
        run_json(
            &db,
            &[
                "--json",
                "import",
                "interaction",
                "--title",
                "Kickoff",
                "--source",
                "granola",
                "--external-id",
                "m1",
            ],
        )["id"]
            .as_str()
            .unwrap()
            .to_string()
    };
    let transcript = |interaction: &str, body: &str| {
        run_json(
            &db,
            &[
                "--json",
                "import",
                "transcript",
                "--interaction",
                interaction,
                "--text",
                body,
                "--source",
                "granola",
                "--external-id",
                "m1",
            ],
        )["id"]
            .as_str()
            .unwrap()
            .to_string()
    };
    let old = meeting();
    let old_transcript = transcript(&old, "Old words.");
    run_json(&db, &["--json", "archive", "interaction", &old]);

    let new = meeting();
    assert_ne!(new, old);
    let new_transcript = transcript(&new, "New words.");
    assert_ne!(new_transcript, old_transcript);
    assert_eq!(transcript(&new, "Newer words."), new_transcript);

    let stored = |interaction: &str| {
        text(
            &db,
            &format!(
                "SELECT raw_text FROM interaction_transcripts WHERE interaction_id = '{interaction}'"
            ),
        )
    };
    assert_eq!(stored(&old).as_deref(), Some("Old words."));
    assert_eq!(stored(&new).as_deref(), Some("Newer words."));
}

#[test]
fn person_search_text_follows_profile_writes() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let created = run_json(&db, &["--json", "self", "set", "--full-name", "Old Name"]);
    let id = created["id"].as_str().unwrap();
    run_json(
        &db,
        &["--json", "enrich", "person", id, "--summary", "hiker"],
    );

    run_json(&db, &["--json", "self", "set", "--full-name", "New Name"]);
    run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "New Name",
            "--notes",
            "allergic to nuts",
        ],
    );
    let chunk = text(
        &db,
        "SELECT group_concat(text, '|') FROM content_chunks WHERE record_type = 'person'",
    )
    .unwrap();
    assert!(!chunk.contains("Old Name"), "{chunk}");
    assert!(chunk.contains("New Name"), "{chunk}");
    assert!(chunk.contains("allergic to nuts"), "{chunk}");
}
