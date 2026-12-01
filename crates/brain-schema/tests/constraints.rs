use brain_schema::open_in_memory;

#[test]
fn affiliations_enforce_a_single_current_employer() {
    let conn = open_in_memory().unwrap();
    conn.execute(
        "INSERT INTO people (id, full_name) VALUES ('p1', 'Ada')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO organizations (id, name) VALUES ('o1', 'A')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO organizations (id, name) VALUES ('o2', 'B')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO affiliations (id, person_id, organization_id, is_current) VALUES ('a1','p1','o1',1)",
        [],
    )
    .unwrap();
    // A second *current* affiliation for the same person violates the index.
    let second = conn.execute(
        "INSERT INTO affiliations (id, person_id, organization_id, is_current) VALUES ('a2','p1','o2',1)",
        [],
    );
    assert!(
        second.is_err(),
        "a second current affiliation must violate the unique index"
    );
    // A non-current second affiliation is allowed.
    conn.execute(
        "INSERT INTO affiliations (id, person_id, organization_id, is_current) VALUES ('a3','p1','o2',0)",
        [],
    )
    .unwrap();
}

#[test]
fn relationship_strength_is_a_select_only_view() {
    let conn = open_in_memory().unwrap();
    let people_column_count: i64 = conn
        .query_row(
            "SELECT count(*) FROM pragma_table_info('people') WHERE name = 'relationship_strength'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        people_column_count, 0,
        "relationship strength must not be writable people state"
    );

    let view_count: i64 = conn
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE type = 'view' AND name = 'relationship_strengths'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(view_count, 1, "missing relationship_strengths view");

    conn.execute(
        "INSERT INTO people (id, full_name) VALUES ('p1', 'Ada Lovelace')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO tasks (id, title) VALUES ('t1', 'Follow up')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO task_people (id, task_id, person_id) VALUES ('tp1', 't1', 'p1')",
        [],
    )
    .unwrap();

    let strength: i64 = conn
        .query_row(
            "SELECT relationship_strength FROM relationship_strengths WHERE person_id = 'p1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(strength, 1);

    conn.execute(
        "UPDATE people SET archived_at = '2026-06-01T00:00:00.000Z' WHERE id = 'p1'",
        [],
    )
    .unwrap();
    let archived_strength: i64 = conn
        .query_row(
            "SELECT relationship_strength FROM relationship_strengths WHERE person_id = 'p1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(archived_strength, 1);

    let update = conn.execute(
        "UPDATE relationship_strengths SET relationship_strength = 5 WHERE person_id = 'p1'",
        [],
    );
    assert!(
        update.is_err(),
        "relationship_strengths must stay select-only"
    );
}

#[test]
fn foreign_keys_are_enforced() {
    let conn = open_in_memory().unwrap();
    let result = conn.execute(
        "INSERT INTO affiliations (id, person_id, organization_id) VALUES ('a1', 'nope', 'nope')",
        [],
    );
    assert!(result.is_err(), "expected a foreign-key violation");
}

#[test]
fn event_detail_tables_cascade_from_interaction() {
    let conn = open_in_memory().unwrap();
    conn.execute(
        "INSERT INTO interactions (id, kind, title) VALUES ('i1', 'event', 'Trip')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO interaction_event_details (interaction_id, subtype)
         VALUES ('i1', 'flight')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO interaction_event_bookings (interaction_id, booking_type)
         VALUES ('i1', 'flight')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO interaction_event_lodging_stays (interaction_id, property_name)
         VALUES ('i1', 'Four Seasons')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO interaction_event_flight_segments
         (interaction_id, segment_index, origin_code, destination_code)
         VALUES ('i1', 0, 'LHR', 'AUS')",
        [],
    )
    .unwrap();

    conn.execute("DELETE FROM interactions WHERE id = 'i1'", [])
        .unwrap();
    for table in [
        "interaction_event_details",
        "interaction_event_bookings",
        "interaction_event_lodging_stays",
        "interaction_event_flight_segments",
    ] {
        let count: i64 = conn
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(count, 0, "{table} should cascade with interaction delete");
    }
}

#[test]
fn event_detail_one_row_constraints_hold() {
    let conn = open_in_memory().unwrap();
    conn.execute(
        "INSERT INTO interactions (id, kind, title) VALUES ('i1', 'event', 'Stay')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO interaction_event_details (interaction_id, subtype)
         VALUES ('i1', 'lodging')",
        [],
    )
    .unwrap();
    let duplicate_detail = conn.execute(
        "INSERT INTO interaction_event_details (interaction_id, subtype)
         VALUES ('i1', 'generic')",
        [],
    );
    assert!(
        duplicate_detail.is_err(),
        "details are one row per interaction"
    );

    conn.execute(
        "INSERT INTO interaction_event_bookings (interaction_id, booking_type)
         VALUES ('i1', 'lodging')",
        [],
    )
    .unwrap();
    let duplicate_booking = conn.execute(
        "INSERT INTO interaction_event_bookings (interaction_id, booking_type)
         VALUES ('i1', 'lodging')",
        [],
    );
    assert!(
        duplicate_booking.is_err(),
        "bookings are one row per interaction"
    );

    conn.execute(
        "INSERT INTO interaction_event_lodging_stays (interaction_id, property_name)
         VALUES ('i1', 'FORESTIS')",
        [],
    )
    .unwrap();
    let duplicate_lodging = conn.execute(
        "INSERT INTO interaction_event_lodging_stays (interaction_id, property_name)
         VALUES ('i1', 'FORESTIS')",
        [],
    );
    assert!(
        duplicate_lodging.is_err(),
        "lodging stays are one row per interaction"
    );
}

#[test]
fn flight_segment_uniqueness_and_subtype_checks_hold() {
    let conn = open_in_memory().unwrap();
    conn.execute(
        "INSERT INTO interactions (id, kind, title) VALUES ('i1', 'event', 'Flight')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO interaction_event_flight_segments
         (interaction_id, segment_index, origin_code, destination_code)
         VALUES ('i1', 0, 'LHR', 'AUS')",
        [],
    )
    .unwrap();
    let duplicate_segment = conn.execute(
        "INSERT INTO interaction_event_flight_segments
         (interaction_id, segment_index, origin_code, destination_code)
         VALUES ('i1', 0, 'AUS', 'LAX')",
        [],
    );
    assert!(
        duplicate_segment.is_err(),
        "segment_index is unique per interaction"
    );

    let invalid_subtype = conn.execute(
        "INSERT INTO interaction_event_details (interaction_id, subtype)
         VALUES ('i1', 'concert')",
        [],
    );
    assert!(
        invalid_subtype.is_err(),
        "event subtype is intentionally constrained"
    );
}

#[test]
fn at_most_one_self_person() {
    let conn = open_in_memory().unwrap();
    conn.execute(
        "INSERT INTO people (id, full_name, is_self) VALUES ('p1', 'Me', 1)",
        [],
    )
    .unwrap();
    let second = conn.execute(
        "INSERT INTO people (id, full_name, is_self) VALUES ('p2', 'Also Me', 1)",
        [],
    );
    assert!(
        second.is_err(),
        "expected the self-row unique index to fire"
    );
}
