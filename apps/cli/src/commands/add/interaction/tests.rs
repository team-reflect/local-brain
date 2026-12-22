use super::participants::parse_raw_participant;
use super::*;

#[test]
fn parse_participant_rejects_empty_brackets() {
    let err = parse_raw_participant("from:<>").unwrap_err();
    assert!(matches!(err, CliError::Runtime(_)));
    let err = parse_raw_participant("from: <>").unwrap_err();
    assert!(matches!(err, CliError::Runtime(_)));
}

#[test]
fn parse_participant_keeps_named_and_handled() {
    // A display name alone is enough to satisfy the CHECK.
    let named = parse_raw_participant("from:Name <>").unwrap().unwrap();
    assert_eq!(named.display_name.as_deref(), Some("Name"));
    assert!(named.normalized_handle.is_none());

    let handled = parse_raw_participant("from:Robin <robin@example.com>")
        .unwrap()
        .unwrap();
    assert_eq!(handled.display_name.as_deref(), Some("Robin"));
    assert_eq!(
        handled.normalized_handle.as_deref(),
        Some("robin@example.com")
    );
}

#[test]
fn parse_participant_skips_blank() {
    assert!(parse_raw_participant("   ").unwrap().is_none());
}

fn interaction_args<'a>(
    body: &str,
    external_id: Option<&'a str>,
    allow_duplicate: bool,
) -> AddInteractionArgs<'a> {
    AddInteractionArgs {
        title: Some("Subject"),
        kind: "note",
        occurred_at: None,
        ended_at: None,
        location: None,
        source_slug: Some("manual"),
        external_kind: "record",
        external_id,
        original_url: None,
        summary: None,
        body: Some(body.to_string()),
        metadata_json: None,
        event_json: None,
        links: vec![],
        raw_participants: vec![],
        self_participants: vec![],
        allow_duplicate,
        replace_body: false,
        refresh: false,
        strip_quoted_replies: false,
    }
}

#[test]
fn body_changed_recomputes_from_body_text_ignoring_null_hash() {
    let conn = brain_schema::open_in_memory().unwrap();
    // A stored interaction with a body but NULL content_hash (e.g. written by
    // another writer or a legacy path).
    conn.execute(
        "INSERT INTO interactions (id, kind, title, body_text, content_hash)
         VALUES ('i1', 'email', 'T', 'shared body text', NULL)",
        [],
    )
    .unwrap();
    let same = content_hash(&normalize_text("shared body text"));
    assert!(
        !body_changed(&conn, "i1", Some(&same)).unwrap(),
        "a matching body must not report a change despite the null stored hash"
    );
    let different = content_hash(&normalize_text("a genuinely different body"));
    assert!(
        body_changed(&conn, "i1", Some(&different)).unwrap(),
        "a different body still reports a change"
    );
}

#[test]
fn refresh_redigests_a_changed_thread_body() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    // Seed a source-backed thread with an initial body.
    add_interaction(
        &mut conn,
        true,
        interaction_args("first body", Some("thr-1"), false),
    )
    .unwrap();
    let id: String = conn
        .query_row(
            "SELECT entity_id FROM external_identities WHERE external_id = 'thr-1'",
            [],
            |row| row.get(0),
        )
        .unwrap();

    // Re-import the same thread with a grown body and --refresh: the stored body
    // and chunks must be replaced.
    let mut grown = interaction_args("first body. and a new reply.", Some("thr-1"), false);
    grown.refresh = true;
    add_interaction(&mut conn, true, grown).unwrap();

    let stored_body: String = conn
        .query_row(
            "SELECT body_text FROM interactions WHERE id = ?1",
            params![id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(stored_body, "first body. and a new reply.");
    let chunk_has_reply: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM content_chunks
             WHERE record_type = 'interaction' AND record_id = ?1
               AND text LIKE '%new reply%'",
            params![id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(chunk_has_reply, 1, "refresh re-chunks the grown body");
}

#[test]
fn registered_self_email_auto_resolves_participant_without_self_flag() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    // Register the user's address on the self person.
    crate::commands::add::set_self(
        &mut conn,
        true,
        crate::commands::add::SetSelfArgs {
            full_name: Some("Alex MacCaw"),
            preferred_name: None,
            emails: vec!["alex@maccaw.org"],
            phones: vec![],
            headline: None,
            location: None,
        },
    )
    .unwrap();
    let self_id: String = conn
        .query_row("SELECT id FROM people WHERE is_self = 1", [], |row| {
            row.get(0)
        })
        .unwrap();

    // Import an interaction with the user as a *plain* --participant (no
    // --self-participant). Resolution by registered email must link it to self.
    let mut args = interaction_args("body text", Some("ext-self"), false);
    args.raw_participants = vec!["from:Alex MacCaw <alex@maccaw.org>"];
    add_interaction(&mut conn, true, args).unwrap();

    let resolved: Option<String> = conn
        .query_row(
            "SELECT person_id FROM interaction_participants
             WHERE normalized_handle = 'alex@maccaw.org'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        resolved.as_deref(),
        Some(self_id.as_str()),
        "a participant on a registered self address must resolve to the self person"
    );
}

#[test]
fn allow_duplicate_interaction_does_not_steal_external_identity() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    // First import: an interaction owning external id int-1.
    add_interaction(
        &mut conn,
        true,
        interaction_args("first body", Some("int-1"), false),
    )
    .unwrap();
    let original_id: String = conn
        .query_row(
            "SELECT entity_id FROM external_identities
             WHERE entity_type = 'interaction' AND external_id = 'int-1'",
            [],
            |row| row.get(0),
        )
        .unwrap();

    // A forced duplicate (distinct body, so find_duplicate_interaction would
    // not match on content) for the same external id must succeed and leave
    // the identity on the original interaction.
    add_interaction(
        &mut conn,
        true,
        interaction_args("a totally different body", Some("int-1"), true),
    )
    .unwrap();

    let interaction_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM interactions", [], |row| row.get(0))
        .unwrap();
    assert_eq!(
        interaction_count, 2,
        "allow-duplicate must fork a second interaction"
    );
    let identity_rows: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM external_identities
             WHERE entity_type = 'interaction' AND external_id = 'int-1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        identity_rows, 1,
        "the unique external identity stays a single row"
    );
    let identity_target: String = conn
        .query_row(
            "SELECT entity_id FROM external_identities
             WHERE entity_type = 'interaction' AND external_id = 'int-1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        identity_target, original_id,
        "a forced duplicate must not steal the original interaction's external identity"
    );
}

#[test]
fn phone_participant_auto_resolves_to_matching_person_at_ingest() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("brain.sqlite");
    let mut conn = crate::db::open(&db_path).unwrap();
    let person_id = new_id();
    conn.execute(
        "INSERT INTO people (id, full_name, primary_phone) VALUES (?1, 'Ada Phone', '+1 (512) 555-0199')",
        params![person_id],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO person_phones (id, person_id, phone, normalized_phone, is_primary)
         VALUES (?1, ?2, '+1 (512) 555-0199', '15125550199', 1)",
        params![new_id(), person_id],
    )
    .unwrap();

    add_interaction(
        &mut conn,
        true,
        AddInteractionArgs {
            title: Some("SMS check-in"),
            kind: "message",
            occurred_at: Some("2026-06-01T12:00:00Z"),
            ended_at: None,
            location: None,
            source_slug: None,
            external_kind: "record",
            external_id: None,
            original_url: None,
            summary: None,
            body: Some("See you at 5pm".into()),
            metadata_json: None,
            event_json: None,
            links: vec![],
            raw_participants: vec!["from:Ada <+1-512-555-0199>"],
            self_participants: vec![],
            allow_duplicate: false,
            replace_body: false,
            refresh: false,
            strip_quoted_replies: false,
        },
    )
    .unwrap();

    let resolved: Option<String> = conn
        .query_row(
            "SELECT person_id FROM interaction_participants WHERE normalized_handle = '15125550199'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(resolved.as_deref(), Some(person_id.as_str()));
}

#[test]
fn parse_participant_keeps_usernames_apart_from_phones() {
    let handle = |raw: &str| {
        parse_raw_participant(raw)
            .unwrap()
            .unwrap()
            .normalized_handle
            .unwrap()
    };
    assert_eq!(handle("from:Alice <Alice1>"), "alice1");
    assert_eq!(handle("from:Bob <bob1>"), "bob1");
    assert_eq!(handle("from:Slack <U02AB>"), "u02ab");
    assert_eq!(handle("from:Ada <+1 (512) 555-0199>"), "15125550199");
    assert_eq!(handle("from:Ada <tel:+15125550199>"), "15125550199");
    assert_eq!(handle("from:Ada <whatsapp:+15125550199>"), "15125550199");
    assert_eq!(handle("from:Ada <512 555 0199 ext. 12>"), "512555019912");
    assert_eq!(handle("from:Gamer <12345xena9>"), "12345xena9");
}

fn event_args<'a>(occurred_at: Option<&'a str>, refresh: bool) -> AddInteractionArgs<'a> {
    AddInteractionArgs {
        title: None,
        occurred_at,
        ended_at: occurred_at,
        location: occurred_at,
        refresh,
        ..interaction_args("Quarterly review", Some("event-1"), false)
    }
}

fn schedule(conn: &Connection) -> (Option<String>, Option<String>, Option<String>) {
    conn.query_row(
        "SELECT occurred_at, ended_at, location FROM interactions",
        [],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )
    .unwrap()
}

#[test]
fn refresh_moves_a_rescheduled_event_and_fills_a_blank_title() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    let all = |value: &str| {
        let value = Some(value.to_string());
        (value.clone(), value.clone(), value)
    };
    let (first, second) = ("2026-01-10T10:00:00Z", "2026-02-11T14:00:00Z");
    add_interaction(&mut conn, true, event_args(Some(first), false)).unwrap();

    add_interaction(&mut conn, true, event_args(Some(second), false)).unwrap();
    assert_eq!(schedule(&conn), all(first), "a plain re-import only fills");

    add_interaction(&mut conn, true, event_args(Some(second), true)).unwrap();
    assert_eq!(schedule(&conn), all(second));

    let titled = AddInteractionArgs {
        title: Some("Real title"),
        ..event_args(None, true)
    };
    add_interaction(&mut conn, true, titled).unwrap();
    assert_eq!(schedule(&conn), all(second), "omitted fields are kept");
    let title: Option<String> = conn
        .query_row("SELECT title FROM interactions", [], |row| row.get(0))
        .unwrap();
    assert_eq!(title.as_deref(), Some("Real title"));

    let third = "2026-03-12T09:00:00Z";
    let start_only = AddInteractionArgs {
        ended_at: None,
        location: None,
        ..event_args(Some(third), true)
    };
    add_interaction(&mut conn, true, start_only).unwrap();
    let (occurred_at, ended_at, _) = schedule(&conn);
    assert_eq!(occurred_at.as_deref(), Some(third));
    assert_eq!(ended_at, None, "the old end precedes the new start");
}

fn participant_rows(conn: &Connection) -> Vec<(Option<String>, Option<String>, Option<String>)> {
    let mut stmt = conn
        .prepare(
            "SELECT person_id, normalized_handle, display_name
             FROM interaction_participants ORDER BY normalized_handle",
        )
        .unwrap();
    let rows = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
        .unwrap();
    rows.collect::<rusqlite::Result<_>>().unwrap()
}

#[test]
fn reimport_restores_a_username_stored_as_digits() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    let import = |conn: &mut Connection| {
        let args = AddInteractionArgs {
            raw_participants: vec!["from:Alice <alice1>", "from:Bob <bob1>"],
            ..interaction_args("hi", Some("chat-1"), false)
        };
        add_interaction(conn, true, args).unwrap();
    };
    import(&mut conn);
    // The old format: Alice reduced to her digits, Bob dropped as the same handle.
    conn.execute_batch(
        "DELETE FROM interaction_participants WHERE handle = 'bob1';
         UPDATE interaction_participants SET normalized_handle = '1';",
    )
    .unwrap();

    import(&mut conn);
    let handles: Vec<_> = participant_rows(&conn)
        .into_iter()
        .map(|(_, handle, _)| handle.unwrap())
        .collect();
    assert_eq!(handles, ["alice1", "bob1"]);
}

#[test]
fn self_participant_absorbs_its_own_unresolved_row() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    conn.execute_batch(
        "UPDATE people SET is_self = 0;
         INSERT INTO people (id, full_name, is_self) VALUES ('me', 'You', 1);",
    )
    .unwrap();
    let first = AddInteractionArgs {
        links: vec![crate::commands::parse_link("person:me").unwrap()],
        raw_participants: vec!["attendee:You <me@x.com>"],
        ..interaction_args("hi", Some("event-1"), false)
    };
    add_interaction(&mut conn, true, first).unwrap();
    assert_eq!(participant_rows(&conn).len(), 2);

    let second = AddInteractionArgs {
        self_participants: vec!["attendee:<me@x.com>"],
        ..interaction_args("hi", Some("event-1"), false)
    };
    add_interaction(&mut conn, true, second).unwrap();
    let expected = [Some("me"), Some("me@x.com"), Some("You")].map(|v| v.map(str::to_string));
    let [person, handle, name] = expected;
    assert_eq!(participant_rows(&conn), [(person, handle, name)]);
}

#[test]
fn import_updates_recency_for_linked_people() {
    let mut conn = brain_schema::open_in_memory().unwrap();
    conn.execute(
        "INSERT INTO people (id, full_name) VALUES ('p1', 'Ada')",
        [],
    )
    .unwrap();
    let import = |conn: &mut Connection, occurred_at| {
        let args = AddInteractionArgs {
            links: vec![crate::commands::parse_link("person:p1").unwrap()],
            ..event_args(Some(occurred_at), true)
        };
        add_interaction(conn, true, args).unwrap();
        conn.query_row(
            "SELECT last_interaction_at FROM people WHERE id = 'p1'",
            [],
            |row| row.get::<_, Option<String>>(0),
        )
        .unwrap()
    };
    for occurred_at in ["2026-01-10T10:00:00Z", "2026-02-11T14:00:00Z"] {
        assert_eq!(import(&mut conn, occurred_at).as_deref(), Some(occurred_at));
    }
}
