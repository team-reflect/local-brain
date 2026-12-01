use crate::common::*;

#[test]
fn event_json_is_only_valid_for_event_interactions() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let out = run(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Not an event",
            "--text",
            "Full readable source.",
            "--event-json",
            r#"{"details":{"subtype":"generic"}}"#,
        ],
    );
    assert!(!out.status.success());
    assert!(out.stdout.is_empty(), "errors must not write to stdout");
    assert!(String::from_utf8_lossy(&out.stderr).contains("--event-json requires --kind event"));
}

#[test]
fn add_interaction_rejects_empty_title_and_body() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let out = run(&db, &["--json", "add", "interaction", "--text", "   "]);
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("title or body"));
}

#[test]
fn add_interaction_squishes_internal_title_whitespace() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let added = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--title",
            "  Sync   up ",
            "--text",
            "we talked",
        ],
    );
    let conn = Connection::open(&db).unwrap();
    let title: String = conn
        .query_row(
            "SELECT title FROM interactions WHERE id = ?1",
            [added["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(title, "Sync up");
}

#[test]
fn add_interaction_keeps_message_and_thread_external_ids_separate() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    run_json(
        &db,
        &[
            "--json", "source", "ensure", "--slug", "gmail", "--name", "Gmail",
        ],
    );

    let message = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Message import",
            "--summary",
            "Message-level summary.",
            "--text",
            "Message-level body.",
            "--source",
            "gmail",
            "--external-kind",
            "message",
            "--external-id",
            "abc123",
        ],
    );
    let thread = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Thread import",
            "--summary",
            "Thread-level summary.",
            "--text",
            "Thread-level body.",
            "--source",
            "gmail",
            "--external-kind",
            "thread",
            "--external-id",
            "abc123",
        ],
    );
    assert_ne!(message["id"], thread["id"]);
    let record = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Legacy record import",
            "--summary",
            "Record-level summary.",
            "--text",
            "Message-level body.",
            "--source",
            "gmail",
            "--external-id",
            "abc123",
        ],
    );
    assert_ne!(record["id"], message["id"]);
    assert_ne!(record["id"], thread["id"]);

    let conn = Connection::open(&db).unwrap();
    let summary: String = conn
        .query_row(
            "SELECT summary FROM interactions WHERE id = ?1",
            [thread["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(summary, "Thread-level summary.");
}

#[test]
fn add_interaction_dedupes_by_source_and_preserves_raw_participants() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let first = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Hello",
            "--text",
            "Plain text email body.",
            "--source",
            "gmail",
            "--external-id",
            "gmail-msg-1",
            "--participant",
            "from:Robin Spencer <robin@example.com>",
        ],
    );
    assert_eq!(first["isDuplicate"], false);

    let second = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Hello again",
            "--text",
            "Different body from the same upstream message.",
            "--source",
            "gmail",
            "--external-id",
            "gmail-msg-1",
            "--participant",
            "from:Robin Spencer <robin@example.com>",
        ],
    );
    assert_eq!(second["isDuplicate"], true);
    assert_eq!(second["id"], first["id"]);

    let conn = Connection::open(&db).unwrap();
    let row: (Option<String>, Option<String>, Option<String>) = conn
        .query_row(
            "SELECT person_id, handle, display_name
             FROM interaction_participants
             WHERE interaction_id = ?1 AND role = 'from'",
            [first["id"].as_str().unwrap()],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(row.0, None);
    assert_eq!(row.1.as_deref(), Some("robin@example.com"));
    assert_eq!(row.2.as_deref(), Some("Robin Spencer"));
}

#[test]
fn add_interaction_replace_body_updates_source_backed_record_and_chunks() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    run_json(
        &db,
        &[
            "--json", "source", "ensure", "--slug", "granola", "--name", "Granola",
        ],
    );
    let old_body = "old transcript marker ".repeat(90);
    let new_body = "raw transcript replacement from Granola";

    let first = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "meeting",
            "--title",
            "Granola meeting",
            "--text",
            old_body.as_str(),
            "--source",
            "granola",
            "--external-id",
            "meeting-1",
        ],
    );
    assert_eq!(first["isDuplicate"], false);
    assert!(
        first["chunkCount"].as_i64().unwrap() > 1,
        "test setup needs multiple chunks so stale chunk rows are visible"
    );
    let interaction_link = format!("interaction:{}", first["id"].as_str().unwrap());
    let interaction_evidence = format!("{interaction_link}#0");
    let task = run_json(
        &db,
        &[
            "--json",
            "add",
            "task",
            "--title",
            "Transcript follow-up",
            "--link",
            &interaction_link,
            "--evidence",
            &interaction_evidence,
        ],
    );

    let second = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "meeting",
            "--title",
            "Granola meeting",
            "--text",
            new_body,
            "--summary",
            "Compact AI summary.",
            "--source",
            "granola",
            "--external-id",
            "meeting-1",
            "--replace-body",
        ],
    );
    assert_eq!(second["isDuplicate"], true);
    assert_eq!(second["id"], first["id"]);
    assert_eq!(second["chunkCount"], 1);

    let conn = Connection::open(&db).unwrap();
    let (body, summary): (String, String) = conn
        .query_row(
            "SELECT body_text, summary FROM interactions WHERE id = ?1",
            [first["id"].as_str().unwrap()],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(body, new_body);
    assert_eq!(summary, "Compact AI summary.");

    let stale_chunks: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM content_chunks
             WHERE record_type = 'interaction'
               AND record_id = ?1
               AND text LIKE '%old transcript marker%'",
            [first["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(stale_chunks, 0);
    let fresh_chunks: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM content_chunks
             WHERE record_type = 'interaction'
               AND record_id = ?1
               AND text LIKE '%raw transcript replacement%'",
            [first["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(fresh_chunks, 1);
    let evidence_refs: i64 = conn
        .query_row(
            "SELECT COUNT(*)
             FROM evidence_refs er
             JOIN content_chunks cc ON cc.id = er.chunk_id
             WHERE er.subject_type = 'task'
               AND er.subject_id = ?1
               AND cc.record_type = 'interaction'
               AND cc.record_id = ?2
               AND cc.chunk_index = 0",
            (task["id"].as_str().unwrap(), first["id"].as_str().unwrap()),
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(evidence_refs, 1);
}

#[test]
fn add_interaction_stores_calendar_fields_and_resolves_known_participants() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let alice = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Alice Wyatt",
            "--email",
            "alice@example.com",
        ],
    );
    let alice_id = alice["id"].as_str().unwrap();

    let first = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "meeting",
            "--title",
            "Calendar: Stay at Louma",
            "--occurred-at",
            "2026-07-09",
            "--text",
            "Calendar: primary\nStatus: confirmed",
            "--source",
            "google_calendar",
            "--external-id",
            "calendar-event-1",
            "--participant",
            "organizer:Alice Wyatt <ALICE@example.com>",
            "--participant",
            "attendee:Visitor <visitor@example.com>",
        ],
    );
    assert_eq!(first["isDuplicate"], false);

    let second = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "meeting",
            "--title",
            "Calendar: Stay at Louma",
            "--occurred-at",
            "2026-07-09",
            "--ended-at",
            "2026-07-12",
            "--location",
            "Louma Country Shepherd's Hut",
            "--text",
            "Calendar: primary\nStatus: confirmed\nEnd: 2026-07-12",
            "--source",
            "google_calendar",
            "--external-id",
            "calendar-event-1",
            "--original-url",
            "https://www.google.com/calendar/event?eid=calendar-event-1",
            "--participant",
            "organizer:Alice Wyatt <alice@example.com>",
        ],
    );
    assert_eq!(second["isDuplicate"], true);
    assert_eq!(second["id"], first["id"]);

    let conn = Connection::open(&db).unwrap();
    let (occurred_at, ended_at, location, original_url): (
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    ) = conn
        .query_row(
            "SELECT occurred_at, ended_at, location, original_url
             FROM interactions
             WHERE id = ?1",
            [first["id"].as_str().unwrap()],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(occurred_at.as_deref(), Some("2026-07-09"));
    assert_eq!(ended_at.as_deref(), Some("2026-07-12"));
    assert_eq!(location.as_deref(), Some("Louma Country Shepherd's Hut"));
    assert_eq!(
        original_url.as_deref(),
        Some("https://www.google.com/calendar/event?eid=calendar-event-1")
    );

    let linked_alice: i64 = conn
        .query_row(
            "SELECT COUNT(*)
             FROM interaction_participants
             WHERE interaction_id = ?1
               AND person_id = ?2
               AND normalized_handle = 'alice@example.com'",
            (first["id"].as_str().unwrap(), alice_id),
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(linked_alice, 1);

    let unresolved_visitor: i64 = conn
        .query_row(
            "SELECT COUNT(*)
             FROM interaction_participants
             WHERE interaction_id = ?1
               AND person_id IS NULL
               AND normalized_handle = 'visitor@example.com'",
            [first["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(unresolved_visitor, 1);
}

#[test]
fn import_interaction_writes_structured_event_payload_and_metadata() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let metadata_path = dir.path().join("gcal-payload.json");
    let event_path = dir.path().join("event-payload.json");
    std::fs::write(
        &metadata_path,
        r#"{"provider":"google_calendar","html":"Full readable booking source"}"#,
    )
    .unwrap();
    std::fs::write(
        &event_path,
        r#"{
          "details": {
            "subtype": "flight",
            "status": "confirmed",
            "startLocalAt": "2026-07-09T09:00:00",
            "startTimezone": "Europe/London",
            "endLocalAt": "2026-07-09T15:20:00",
            "endTimezone": "America/Chicago",
            "venueName": "London Heathrow",
            "address": "Heathrow Airport",
            "providerName": "Google Calendar",
            "providerRecordKind": "calendar_event",
            "sourceCompleteness": "complete"
          },
          "booking": {
            "bookingType": "flight",
            "confirmationReference": "ABC123",
            "bookingChannel": "British Airways",
            "providerName": "BA",
            "partyCount": 1,
            "guestCount": 1,
            "contact": {"email":"support@example.com"},
            "cost": {"currency":"USD","total":1200},
            "cancellationPolicy": {"summary":"fare rules apply"}
          },
          "lodgingStay": {
            "propertyName": "Four Seasons Montreal",
            "checkInLocalAt": "2026-07-09T16:00:00",
            "checkOutLocalAt": "2026-07-12T11:00:00",
            "nights": 3,
            "roomCount": 1,
            "rooms": [{"name":"Premier King"}],
            "guests": [{"name":"Alex"}],
            "benefits": {"breakfast":true},
            "policies": {"deposit":"one night"},
            "arrivalNotes": "Late arrival requested"
          },
          "flightSegments": [{
            "segmentIndex": 0,
            "carrierName": "British Airways",
            "carrierCode": "BA",
            "flightNumber": "191",
            "serviceClass": "business",
            "originCode": "LHR",
            "originName": "London Heathrow",
            "originTimezone": "Europe/London",
            "destinationCode": "AUS",
            "destinationName": "Austin",
            "destinationTimezone": "America/Chicago",
            "departureLocalAt": "2026-07-09T09:00:00",
            "arrivalLocalAt": "2026-07-09T15:20:00",
            "departureAt": "2026-07-09T08:00:00Z",
            "arrivalAt": "2026-07-09T20:20:00Z",
            "durationMinutes": 740,
            "confirmationReference": "ABC123",
            "ticketNumbers": ["1250000000001"],
            "passengers": [{"name":"Alex"}]
          }]
        }"#,
    )
    .unwrap();
    let metadata_file = metadata_path.to_str().unwrap();
    let event_file = event_path.to_str().unwrap();

    let imported = run_json(
        &db,
        &[
            "--json",
            "import",
            "interaction",
            "--kind",
            "event",
            "--title",
            "Calendar: Flight: London Heathrow, LHR to AUS",
            "--text",
            "Full readable source: BA confirmation ABC123, LHR to AUS, Four Seasons Montreal.",
            "--source",
            "google_calendar",
            "--external-kind",
            "event",
            "--external-id",
            "calendar-event-structured-1",
            "--metadata-json-file",
            metadata_file,
            "--event-json-file",
            event_file,
        ],
    );
    assert_eq!(imported["isDuplicate"], false);
    assert!(imported["chunkCount"].as_i64().unwrap() > 0);
    let id = imported["id"].as_str().unwrap();

    let conn = Connection::open(&db).unwrap();
    let (body_text, metadata_json): (String, String) = conn
        .query_row(
            "SELECT body_text, metadata_json FROM interactions WHERE id = ?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert!(body_text.contains("Full readable source"));
    let metadata: Value = serde_json::from_str(&metadata_json).unwrap();
    assert_eq!(metadata["provider"], "google_calendar");
    assert_eq!(metadata["html"], "Full readable booking source");

    let (subtype, status, provider, completeness): (String, String, String, String) = conn
        .query_row(
            "SELECT subtype, status, provider_name, source_completeness
             FROM interaction_event_details
             WHERE interaction_id = ?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(subtype, "flight");
    assert_eq!(status, "confirmed");
    assert_eq!(provider, "Google Calendar");
    assert_eq!(completeness, "complete");

    let (confirmation, guest_count, cost_json): (String, i64, String) = conn
        .query_row(
            "SELECT confirmation_reference, guest_count, cost_json
             FROM interaction_event_bookings
             WHERE interaction_id = ?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(confirmation, "ABC123");
    assert_eq!(guest_count, 1);
    assert_eq!(
        serde_json::from_str::<Value>(&cost_json).unwrap()["total"],
        1200
    );

    let (property, nights, rooms_json): (String, i64, String) = conn
        .query_row(
            "SELECT property_name, nights, rooms_json
             FROM interaction_event_lodging_stays
             WHERE interaction_id = ?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(property, "Four Seasons Montreal");
    assert_eq!(nights, 3);
    assert_eq!(
        serde_json::from_str::<Value>(&rooms_json).unwrap()[0]["name"],
        "Premier King"
    );

    let (origin, destination, flight_number): (String, String, String) = conn
        .query_row(
            "SELECT origin_code, destination_code, flight_number
             FROM interaction_event_flight_segments
             WHERE interaction_id = ?1 AND segment_index = 0",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(origin, "LHR");
    assert_eq!(destination, "AUS");
    assert_eq!(flight_number, "191");

    let update_event_json = r#"{
      "details": {
        "subtype": "flight",
        "status": "schedule_updated",
        "startLocalAt": "2026-07-09T10:00:00",
        "startTimezone": "Europe/London",
        "providerName": "Google Calendar",
        "sourceCompleteness": "complete"
      },
      "booking": {
        "bookingType": "flight",
        "confirmationReference": "UPDATED",
        "providerName": "BA"
      },
      "flightSegments": [
        {"carrierCode":"BA","flightNumber":"193","originCode":"LHR","destinationCode":"ORD"},
        {"carrierCode":"AA","flightNumber":"1234","originCode":"ORD","destinationCode":"AUS"}
      ]
    }"#;
    let reimported = run_json(
        &db,
        &[
            "--json",
            "import",
            "interaction",
            "--kind",
            "event",
            "--title",
            "Calendar: Flight: London Heathrow, LHR to AUS",
            "--text",
            "Full readable source after airline schedule change.",
            "--source",
            "google_calendar",
            "--external-kind",
            "event",
            "--external-id",
            "calendar-event-structured-1",
            "--refresh",
            "--metadata-json",
            r#"{"provider":"google_calendar","version":2}"#,
            "--event-json",
            update_event_json,
        ],
    );
    assert_eq!(reimported["isDuplicate"], true);
    assert_eq!(reimported["id"], id);

    let (
        detail_rows,
        updated_status,
        preserved_venue,
        preserved_start_timezone,
        updated_confirmation,
        preserved_booking_type,
        preserved_cost_json,
        segment_count,
    ): (
        i64,
        String,
        String,
        String,
        String,
        String,
        String,
        i64,
    ) = conn
        .query_row(
            "SELECT
               (SELECT COUNT(*) FROM interaction_event_details WHERE interaction_id = ?1),
               (SELECT status FROM interaction_event_details WHERE interaction_id = ?1),
               (SELECT venue_name FROM interaction_event_details WHERE interaction_id = ?1),
               (SELECT start_timezone FROM interaction_event_details WHERE interaction_id = ?1),
               (SELECT confirmation_reference FROM interaction_event_bookings WHERE interaction_id = ?1),
               (SELECT booking_type FROM interaction_event_bookings WHERE interaction_id = ?1),
               (SELECT cost_json FROM interaction_event_bookings WHERE interaction_id = ?1),
               (SELECT COUNT(*) FROM interaction_event_flight_segments WHERE interaction_id = ?1)",
            [id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                    row.get(7)?,
                ))
            },
        )
        .unwrap();
    assert_eq!(detail_rows, 1);
    assert_eq!(updated_status, "schedule_updated");
    assert_eq!(preserved_venue, "London Heathrow");
    assert_eq!(preserved_start_timezone, "Europe/London");
    assert_eq!(updated_confirmation, "UPDATED");
    assert_eq!(preserved_booking_type, "flight");
    assert_eq!(
        serde_json::from_str::<Value>(&preserved_cost_json).unwrap()["total"],
        1200
    );
    assert_eq!(segment_count, 2);

    let updated_metadata: String = conn
        .query_row(
            "SELECT metadata_json FROM interactions WHERE id = ?1",
            [id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&updated_metadata).unwrap()["version"],
        2
    );

    let lodging_rows: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM interaction_event_lodging_stays WHERE interaction_id = ?1",
            [id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        lodging_rows, 1,
        "unsupplied lodgingStay section should not be deleted on reimport"
    );
}

#[test]
fn granola_interaction_reports_post_analysis_requirement() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    run_json(
        &db,
        &[
            "--json", "source", "ensure", "--slug", "granola", "--name", "Granola",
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
            "Granola transcript",
            "--text",
            "Raw transcript body.",
            "--summary",
            "Short summary.",
            "--source",
            "granola",
            "--external-id",
            "meeting-analysis-1",
        ],
    );

    assert_eq!(interaction["postAnalysisRequired"], true);
    let checklist = interaction["postAnalysisChecklist"].as_array().unwrap();
    assert!(checklist.iter().any(|item| item == "people"));
    assert!(checklist.iter().any(|item| item == "followUpTasks"));
}

#[test]
fn add_interaction_stores_bodyless_calendar_event_as_incomplete_evidence() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let first = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "event",
            "--title",
            "Calendar: Hotel stay",
            "--occurred-at",
            "2026-07-09",
            "--ended-at",
            "2026-07-12",
            "--location",
            "Louma Country Shepherd's Hut",
            "--source",
            "google_calendar",
            "--external-id",
            "calendar-event-no-body",
        ],
    );
    assert_eq!(first["isDuplicate"], false);
    assert_eq!(first["chunkCount"], 0);

    let second = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "event",
            "--title",
            "Calendar: Hotel stay",
            "--occurred-at",
            "2026-07-09",
            "--ended-at",
            "2026-07-12",
            "--location",
            "Louma Country Shepherd's Hut",
            "--source",
            "google_calendar",
            "--external-id",
            "calendar-event-no-body",
            "--original-url",
            "https://www.google.com/calendar/event?eid=calendar-event-no-body",
        ],
    );
    assert_eq!(second["isDuplicate"], true);
    assert_eq!(second["id"], first["id"]);

    let conn = Connection::open(&db).unwrap();
    let (body_text, content_hash, chunks, original_url): (
        Option<String>,
        Option<String>,
        i64,
        Option<String>,
    ) = conn
        .query_row(
            "SELECT body_text,
                    content_hash,
                    (SELECT COUNT(*) FROM content_chunks WHERE record_type = 'interaction' AND record_id = interactions.id),
                    original_url
             FROM interactions
             WHERE id = ?1",
            [first["id"].as_str().unwrap()],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(body_text, None);
    assert_eq!(content_hash, None);
    assert_eq!(chunks, 0);
    assert_eq!(
        original_url.as_deref(),
        Some("https://www.google.com/calendar/event?eid=calendar-event-no-body")
    );

    let event_ref = format!("interaction:{}", first["id"].as_str().unwrap());
    let finalized = run_json(
        &db,
        &["--json", "import", "finalize", "--record", &event_ref],
    );
    assert_eq!(finalized["complete"], false);
    let missing = finalized["missing"].as_array().unwrap();
    assert!(
        missing.iter().any(|item| item == "rawText"),
        "bodyless event imports must report missing rawText"
    );
    assert!(
        missing.iter().any(|item| item == "chunks"),
        "bodyless event imports must report missing chunks"
    );
}

#[test]
fn add_interaction_external_id_reimport_enriches_start_time() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let first = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "event",
            "--title",
            "Calendar: Needs start",
            "--source",
            "google_calendar",
            "--external-id",
            "calendar-event-start-later",
        ],
    );
    assert_eq!(first["isDuplicate"], false);

    let second = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "event",
            "--title",
            "Calendar: Needs start",
            "--occurred-at",
            "2026-07-09",
            "--source",
            "google_calendar",
            "--external-id",
            "calendar-event-start-later",
        ],
    );
    assert_eq!(second["isDuplicate"], true);
    assert_eq!(second["id"], first["id"]);

    let conn = Connection::open(&db).unwrap();
    let occurred_at: String = conn
        .query_row(
            "SELECT occurred_at FROM interactions WHERE id = ?1",
            [first["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(occurred_at, "2026-07-09");
}

#[test]
fn add_interaction_replace_body_rejects_empty_body() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    run_json(
        &db,
        &[
            "--json", "source", "ensure", "--slug", "granola", "--name", "Granola",
        ],
    );

    let out = run(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "meeting",
            "--title",
            "Granola meeting",
            "--text",
            "   ",
            "--source",
            "granola",
            "--external-id",
            "meeting-1",
            "--replace-body",
        ],
    );
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("body text"));
}

#[test]
fn add_interaction_self_participant_links_self_and_dedupes_roles() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    run_json(&db, &["--json", "status"]);
    let conn = Connection::open(&db).unwrap();
    conn.execute(
        "INSERT INTO people (id, full_name, is_self) VALUES ('self-test', 'You', 1)",
        [],
    )
    .unwrap();
    drop(conn);

    let interaction = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "meeting",
            "--title",
            "Calendar: Self marked",
            "--source",
            "google_calendar",
            "--external-id",
            "calendar-self-1",
            "--self-participant",
            "organizer:You <alex@maccaw.org>",
            "--self-participant",
            "attendee:You <alex@maccaw.org>",
        ],
    );
    let id = interaction["id"].as_str().unwrap();

    struct ParticipantRow {
        rows: i64,
        role: Option<String>,
        handle: Option<String>,
        normalized_handle: Option<String>,
        display_name: Option<String>,
        source_id: Option<String>,
    }

    let conn = Connection::open(&db).unwrap();
    let participant = conn
        .query_row(
            "SELECT COUNT(*), role, handle, normalized_handle, display_name, source_id
             FROM interaction_participants
             WHERE interaction_id = ?1 AND person_id = ?2",
            (id, "self-test"),
            |row| {
                Ok(ParticipantRow {
                    rows: row.get(0)?,
                    role: row.get(1)?,
                    handle: row.get(2)?,
                    normalized_handle: row.get(3)?,
                    display_name: row.get(4)?,
                    source_id: row.get(5)?,
                })
            },
        )
        .unwrap();
    assert_eq!(participant.rows, 1);
    assert_eq!(participant.role.as_deref(), Some("organizer"));
    assert_eq!(participant.handle.as_deref(), Some("alex@maccaw.org"));
    assert_eq!(
        participant.normalized_handle.as_deref(),
        Some("alex@maccaw.org")
    );
    assert_eq!(participant.display_name.as_deref(), Some("You"));
    assert_eq!(
        participant.source_id.as_deref(),
        Some("source_google_calendar")
    );
}

#[test]
fn add_interaction_self_participant_requires_self_row() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    run_json(&db, &["--json", "status"]);
    let conn = Connection::open(&db).unwrap();
    conn.execute("DELETE FROM people WHERE is_self = 1", [])
        .unwrap();
    drop(conn);

    let out = run(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--title",
            "Calendar: No self",
            "--self-participant",
            "attendee:You <alex@example.com>",
        ],
    );
    assert!(!out.status.success());
    assert!(out.stdout.is_empty());
    let error: Value = serde_json::from_slice(&out.stderr).unwrap();
    assert_eq!(error["error"]["kind"], "runtime");
    assert!(error["error"]["message"]
        .as_str()
        .unwrap()
        .contains("--self-participant requires an active self person"));
}

#[test]
fn add_interaction_reimport_resolves_existing_raw_participant() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let first = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "meeting",
            "--title",
            "Calendar: Dinner",
            "--text",
            "Calendar body",
            "--source",
            "google_calendar",
            "--external-id",
            "calendar-event-2",
            "--participant",
            "attendee:Alice Wyatt <alice@example.com>",
        ],
    );

    let alice = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Alice Wyatt",
            "--email",
            "alice@example.com",
        ],
    );
    let alice_id = alice["id"].as_str().unwrap();

    let second = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "meeting",
            "--title",
            "Calendar: Dinner",
            "--text",
            "Calendar body",
            "--source",
            "google_calendar",
            "--external-id",
            "calendar-event-2",
            "--participant",
            "attendee:Alice Wyatt <alice@example.com>",
        ],
    );
    assert_eq!(second["isDuplicate"], true);
    assert_eq!(second["id"], first["id"]);

    let conn = Connection::open(&db).unwrap();
    let (participant_rows, linked_rows): (i64, i64) = conn
        .query_row(
            "SELECT COUNT(*),
                    SUM(CASE WHEN person_id = ?2 THEN 1 ELSE 0 END)
             FROM interaction_participants
             WHERE interaction_id = ?1
               AND normalized_handle = 'alice@example.com'",
            (first["id"].as_str().unwrap(), alice_id),
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(participant_rows, 1);
    assert_eq!(linked_rows, 1);
}

#[test]
fn add_interaction_dedupes_by_external_id_and_enriches_provenance() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let person = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Sam Rivera",
            "--email",
            "sam@example.com",
        ],
    );
    let person_id = person["id"].as_str().unwrap();
    let link = format!("person:{person_id}");

    let first = run_json(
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
            "Thanks for the introduction.",
        ],
    );
    let second = run_json(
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
            "Thanks for the introduction.",
            "--external-id",
            "gmail:msg-1",
            "--original-url",
            "https://mail.google.com/mail/u/0/#inbox/msg-1",
            "--link",
            &link,
        ],
    );
    assert_eq!(second["isDuplicate"], true);
    assert_eq!(second["id"], first["id"]);

    let third = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Intro updated",
            "--text",
            "A later import has slightly different body text.",
            "--external-id",
            "gmail:msg-1",
            "--link",
            &link,
        ],
    );
    assert_eq!(third["isDuplicate"], true);
    assert_eq!(third["id"], first["id"]);

    let conn = Connection::open(&db).unwrap();
    let (external_id, original_url): (String, String) = conn
        .query_row(
            "SELECT external_id, original_url FROM interactions WHERE id = ?1",
            [first["id"].as_str().unwrap()],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(external_id, "gmail:msg-1");
    assert_eq!(
        original_url,
        "https://mail.google.com/mail/u/0/#inbox/msg-1"
    );
    let interactions: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM interactions WHERE external_id = 'gmail:msg-1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(interactions, 1);
    let participants: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM interaction_participants WHERE interaction_id = ?1 AND person_id = ?2",
            (first["id"].as_str().unwrap(), person_id),
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(participants, 1);
}

#[test]
fn add_interaction_external_id_dedupe_is_source_scoped() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    // Same upstream id under different sources must stay distinct: external ids
    // are only unique within a source.
    let gmail = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Gmail message",
            "--text",
            "Body from the Gmail copy.",
            "--source",
            "gmail",
            "--external-id",
            "shared-id-1",
        ],
    );
    assert_eq!(gmail["isDuplicate"], false);

    let zoom = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "meeting",
            "--title",
            "Zoom meeting",
            "--text",
            "A completely different Zoom transcript.",
            "--source",
            "zoom",
            "--external-id",
            "shared-id-1",
        ],
    );
    assert_eq!(zoom["isDuplicate"], false, "zoom must not merge into gmail");
    assert_ne!(zoom["id"], gmail["id"]);

    // An import that omits --source must not merge into either claimed record.
    let sourceless = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "note",
            "--title",
            "Sourceless",
            "--text",
            "Yet another body with the same external id.",
            "--external-id",
            "shared-id-1",
        ],
    );
    assert_eq!(sourceless["isDuplicate"], false);
    assert_ne!(sourceless["id"], gmail["id"]);
    assert_ne!(sourceless["id"], zoom["id"]);

    let conn = Connection::open(&db).unwrap();
    let count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM interactions WHERE external_id = 'shared-id-1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(count, 3);
}

#[test]
fn add_interaction_external_id_dedupe_matches_within_same_source() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let first = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "First",
            "--text",
            "First body.",
            "--source",
            "gmail",
            "--external-id",
            "same-source-1",
        ],
    );
    assert_eq!(first["isDuplicate"], false);

    // Different body, same source + external id → still the same record.
    let second = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "First (re-import)",
            "--text",
            "A slightly different body for the same Gmail message.",
            "--source",
            "gmail",
            "--external-id",
            "same-source-1",
        ],
    );
    assert_eq!(second["isDuplicate"], true);
    assert_eq!(second["id"], first["id"]);
}

#[test]
fn add_interaction_rejects_empty_bracket_participant() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    // `from:<>` carries no usable identity and would violate the
    // interaction_participants CHECK; the command must fail cleanly instead.
    let out = run(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Broken participant",
            "--text",
            "Body with a bad participant.",
            "--participant",
            "from:<>",
        ],
    );
    assert!(!out.status.success());
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stderr.contains("missing a name or handle"),
        "unexpected stderr: {stderr}"
    );

    let conn = Connection::open(&db).unwrap();
    let interactions: i64 = conn
        .query_row("SELECT COUNT(*) FROM interactions", [], |row| row.get(0))
        .unwrap();
    assert_eq!(interactions, 0, "interaction must roll back");
    let participants: i64 = conn
        .query_row("SELECT COUNT(*) FROM interaction_participants", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(participants, 0);
}

#[test]
fn add_interaction_keeps_name_only_participant() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    // A display name with empty brackets is still a valid participant.
    let interaction = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Name only",
            "--text",
            "Body with a name-only participant.",
            "--participant",
            "from:Casey Jordan <>",
        ],
    );
    let id = interaction["id"].as_str().unwrap();
    let conn = Connection::open(&db).unwrap();
    let (handle, display_name): (Option<String>, Option<String>) = conn
        .query_row(
            "SELECT handle, display_name FROM interaction_participants
             WHERE interaction_id = ?1 AND role = 'from'",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(handle, None);
    assert_eq!(display_name.as_deref(), Some("Casey Jordan"));
}

#[test]
fn add_interaction_reimport_does_not_duplicate_name_only_participant() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    // A name-only participant has no covering unique index, so a duplicate
    // interaction re-import must not append a second identical participant row.
    let first = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Name only",
            "--text",
            "First body for this upstream message.",
            "--source",
            "gmail",
            "--external-id",
            "gmail-msg-7",
            "--participant",
            "from:Casey Jordan <>",
        ],
    );
    assert_eq!(first["isDuplicate"], false);

    let second = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Name only again",
            "--text",
            "Different body from the same upstream message.",
            "--source",
            "gmail",
            "--external-id",
            "gmail-msg-7",
            "--participant",
            "from:Casey Jordan <>",
        ],
    );
    assert_eq!(second["isDuplicate"], true);
    assert_eq!(second["id"], first["id"]);

    let conn = Connection::open(&db).unwrap();
    let count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM interaction_participants
             WHERE interaction_id = ?1 AND role = 'from' AND display_name = 'Casey Jordan'",
            [first["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(count, 1);
}

#[test]
fn interaction_refresh_reports_body_changed_then_redigests() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    // gmail source is seeded by the schema; thread import is source-backed.
    let first = run_json(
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
            "--text",
            "first body",
        ],
    );
    assert_eq!(first["isDuplicate"], false);

    // Grown body, no --refresh: detected (bodyChanged) but not mutated.
    let changed = run_json(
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
            "--text",
            "first body and a new reply",
        ],
    );
    assert_eq!(changed["isDuplicate"], true);
    assert_eq!(changed["bodyChanged"], true);

    // With --refresh: re-digest, and the staleness flag is consumed.
    let refreshed = run_json(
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
            "--refresh",
            "--text",
            "first body and a new reply",
        ],
    );
    assert_eq!(refreshed["isDuplicate"], true);
    assert!(
        refreshed.get("bodyChanged").is_none(),
        "refresh re-digested, so no stale signal: {refreshed}"
    );
}
