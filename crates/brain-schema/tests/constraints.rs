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

#[test]
fn person_relationships_constraints_and_cascades_hold() {
    let conn = open_in_memory().unwrap();
    conn.execute(
        "INSERT INTO people (id, full_name, is_self) VALUES ('p_self', 'Alex', 1)",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO people (id, full_name) VALUES ('p_alice', 'Alice')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO people (id, full_name) VALUES ('p_bob', 'Bob')",
        [],
    )
    .unwrap();

    // Valid insert with defaults.
    conn.execute(
        "INSERT INTO person_relationships (id, from_person_id, to_person_id, kind, strength, confidence, notes)
         VALUES ('pr1', 'p_self', 'p_alice', 'friend', 4, 0.9, 'College friend')",
        [],
    )
    .unwrap();

    let direction: String = conn
        .query_row(
            "SELECT direction FROM person_relationships WHERE id = 'pr1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(direction, "undirected");

    // Self-loop CHECK rejection.
    let self_loop = conn.execute(
        "INSERT INTO person_relationships (id, from_person_id, to_person_id, kind)
         VALUES ('pr_loop', 'p_alice', 'p_alice', 'friend')",
        [],
    );
    assert!(self_loop.is_err(), "self-loop must be rejected");

    // UNIQUE (from_person_id, to_person_id, kind) rejection.
    let duplicate = conn.execute(
        "INSERT INTO person_relationships (id, from_person_id, to_person_id, kind)
         VALUES ('pr_dup', 'p_self', 'p_alice', 'friend')",
        [],
    );
    assert!(
        duplicate.is_err(),
        "duplicate (from_person_id, to_person_id, kind) must be rejected"
    );

    // Different kind between the same pair is allowed.
    conn.execute(
        "INSERT INTO person_relationships (id, from_person_id, to_person_id, kind, direction)
         VALUES ('pr2', 'p_self', 'p_alice', 'reports_to', 'directed')",
        [],
    )
    .unwrap();

    // Strength CHECK (1..5 or NULL).
    for invalid_strength in [0, 6, -1] {
        let res = conn.execute(
            "INSERT INTO person_relationships (id, from_person_id, to_person_id, kind, strength)
             VALUES ('pr_bad_str', 'p_alice', 'p_bob', 'friend', ?1)",
            [invalid_strength],
        );
        assert!(
            res.is_err(),
            "strength {invalid_strength} must violate CHECK constraint"
        );
    }

    // Confidence CHECK (0.0..=1.0 or NULL).
    for invalid_conf in [-0.1_f64, 1.1_f64] {
        let res = conn.execute(
            "INSERT INTO person_relationships (id, from_person_id, to_person_id, kind, confidence)
             VALUES ('pr_bad_conf', 'p_alice', 'p_bob', 'friend', ?1)",
            [invalid_conf],
        );
        assert!(
            res.is_err(),
            "confidence {invalid_conf} must violate CHECK constraint"
        );
    }

    // Direction CHECK ('undirected' | 'directed').
    let bad_direction = conn.execute(
        "INSERT INTO person_relationships (id, from_person_id, to_person_id, kind, direction)
         VALUES ('pr_bad_dir', 'p_alice', 'p_bob', 'friend', 'bidirectional')",
        [],
    );
    assert!(
        bad_direction.is_err(),
        "invalid direction must violate CHECK constraint"
    );

    // NULL id must be rejected.
    let null_id = conn.execute(
        "INSERT INTO person_relationships (id, from_person_id, to_person_id, kind)
         VALUES (NULL, 'p_alice', 'p_bob', 'friend')",
        [],
    );
    assert!(null_id.is_err(), "NULL id must be rejected");

    // Fractional strength (REAL) must be rejected by typeof(strength) = 'integer'.
    let frac_strength = conn.execute(
        "INSERT INTO person_relationships (id, from_person_id, to_person_id, kind, strength)
         VALUES ('pr_frac', 'p_alice', 'p_bob', 'friend', 2.5)",
        [],
    );
    assert!(
        frac_strength.is_err(),
        "fractional strength 2.5 must violate integer CHECK constraint"
    );

    // Reversed undirected duplicate must be rejected, while reciprocal directed rows succeed.
    conn.execute(
        "INSERT INTO person_relationships (id, from_person_id, to_person_id, kind, direction)
         VALUES ('pr_undir_1', 'p_alice', 'p_bob', 'friend', 'undirected')",
        [],
    )
    .unwrap();
    let rev_undir = conn.execute(
        "INSERT INTO person_relationships (id, from_person_id, to_person_id, kind, direction)
         VALUES ('pr_undir_rev', 'p_bob', 'p_alice', 'friend', 'undirected')",
        [],
    );
    assert!(
        rev_undir.is_err(),
        "reversed undirected duplicate (B, A) must violate partial unique index"
    );
    conn.execute(
        "INSERT INTO person_relationships (id, from_person_id, to_person_id, kind, direction)
         VALUES ('pr_dir_1', 'p_alice', 'p_bob', 'mentor', 'directed')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO person_relationships (id, from_person_id, to_person_id, kind, direction)
         VALUES ('pr_dir_2', 'p_bob', 'p_alice', 'mentor', 'directed')",
        [],
    )
    .unwrap();

    // ON DELETE CASCADE when either endpoint person is deleted.
    conn.execute(
        "INSERT INTO person_relationships (id, from_person_id, to_person_id, kind)
         VALUES ('pr3', 'p_alice', 'p_bob', 'colleague')",
        [],
    )
    .unwrap();
    conn.execute("DELETE FROM people WHERE id = 'p_alice'", [])
        .unwrap();
    let remaining: i64 = conn
        .query_row("SELECT COUNT(*) FROM person_relationships", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(
        remaining, 0,
        "deleting a person must cascade-delete incident person_relationships"
    );
}

#[test]
fn relationship_strengths_view_uses_explicit_self_relationships_and_filters_cancelled_and_future() {
    let conn = open_in_memory().unwrap();
    conn.execute(
        "INSERT INTO people (id, full_name, is_self) VALUES ('p_self', 'Alex', 1)",
        [],
    )
    .unwrap();
    for (id, name) in [
        ("p_spouse", "Spouse Default"),
        ("p_override", "Friend Explicit Override"),
        ("p_reverse", "Reverse Direction Friend"),
        ("p_ended", "Ended Relationship"),
        ("p_other_a", "Other A"),
        ("p_other_b", "Other B"),
        ("p_cancelled", "Cancelled Task Only"),
        ("p_future", "Future Event Only"),
        ("p_floor", "Explicit Floor Over Task"),
        ("p_unknown_kind", "Unknown Kind Default"),
    ] {
        conn.execute(
            "INSERT INTO people (id, full_name) VALUES (?1, ?2)",
            [id, name],
        )
        .unwrap();
    }

    // 1. Kind-default fallback: spouse -> 5 (from_person_id = self).
    conn.execute(
        "INSERT INTO person_relationships (id, from_person_id, to_person_id, kind)
         VALUES ('pr_spouse', 'p_self', 'p_spouse', 'spouse')",
        [],
    )
    .unwrap();

    // 2. Explicit strength overrides kind default: friend default is 4, explicit is 2.
    conn.execute(
        "INSERT INTO person_relationships (id, from_person_id, to_person_id, kind, strength)
         VALUES ('pr_override', 'p_self', 'p_override', 'friend', 2)",
        [],
    )
    .unwrap();

    // 3. Reverse direction (to_person_id = self): friend default -> 4, plus weaker knows -> MAX = 4.
    conn.execute(
        "INSERT INTO person_relationships (id, from_person_id, to_person_id, kind)
         VALUES ('pr_rev1', 'p_reverse', 'p_self', 'friend'),
                ('pr_rev2', 'p_self', 'p_reverse', 'knows')",
        [],
    )
    .unwrap();

    // 4. Ended relationship (ended_on IS NOT NULL) is ignored -> NULL.
    conn.execute(
        "INSERT INTO person_relationships (id, from_person_id, to_person_id, kind, strength, ended_on)
         VALUES ('pr_ended', 'p_self', 'p_ended', 'spouse', 5, '2024-01-01')",
        [],
    )
    .unwrap();

    // 5. Non-self person-to-person relationship does not affect either person's self strength -> NULL.
    conn.execute(
        "INSERT INTO person_relationships (id, from_person_id, to_person_id, kind, strength)
         VALUES ('pr_other', 'p_other_a', 'p_other_b', 'spouse', 5)",
        [],
    )
    .unwrap();

    // 6. Cancelled task is excluded from open_tasks -> NULL.
    conn.execute(
        "INSERT INTO tasks (id, title, status) VALUES ('t_cancel', 'Dropped', 'cancelled')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO task_people (id, task_id, person_id) VALUES ('tp_cancel', 't_cancel', 'p_cancelled')",
        [],
    )
    .unwrap();

    // 7. Future interaction is excluded from last_interaction_at and recent_interactions -> NULL.
    conn.execute(
        "INSERT INTO interactions (id, kind, title, occurred_at)
         VALUES ('i_future', 'meeting', 'Future sync', '2099-01-01T12:00:00Z')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO interaction_participants (id, interaction_id, person_id)
         VALUES ('ip_future', 'i_future', 'p_future')",
        [],
    )
    .unwrap();

    // 8. Computed strength (1 from 1 open task) floored by explicit close_friend (5) -> 5.
    conn.execute(
        "INSERT INTO tasks (id, title, status) VALUES ('t_open', 'Active', 'open')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO task_people (id, task_id, person_id) VALUES ('tp_open', 't_open', 'p_floor')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO person_relationships (id, from_person_id, to_person_id, kind)
         VALUES ('pr_floor', 'p_self', 'p_floor', 'close_friend')",
        [],
    )
    .unwrap();

    // 9. Unknown kind falls back to ELSE 3.
    conn.execute(
        "INSERT INTO person_relationships (id, from_person_id, to_person_id, kind)
         VALUES ('pr_unknown', 'p_self', 'p_unknown_kind', 'neighbor')",
        [],
    )
    .unwrap();

    let query_strength = |person_id: &str| -> Option<i64> {
        conn.query_row(
            "SELECT relationship_strength FROM relationship_strengths WHERE person_id = ?1",
            [person_id],
            |row| row.get(0),
        )
        .unwrap()
    };

    assert_eq!(query_strength("p_spouse"), Some(5));
    assert_eq!(query_strength("p_override"), Some(2));
    assert_eq!(query_strength("p_reverse"), Some(4));
    assert_eq!(query_strength("p_ended"), None);
    assert_eq!(query_strength("p_other_a"), None);
    assert_eq!(query_strength("p_other_b"), None);
    assert_eq!(query_strength("p_cancelled"), None);
    assert_eq!(query_strength("p_future"), None);
    assert_eq!(query_strength("p_floor"), Some(5));
    assert_eq!(query_strength("p_unknown_kind"), Some(3));

    // Also verify future-only person has NULL last_interaction_at and 0 recent_interactions.
    let (last_at, recent, days): (Option<String>, i64, Option<i64>) = conn
        .query_row(
            "SELECT last_interaction_at, recent_interactions, days_since_last
             FROM relationship_strengths WHERE person_id = 'p_future'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(last_at, None);
    assert_eq!(recent, 0);
    assert_eq!(days, None);
}
