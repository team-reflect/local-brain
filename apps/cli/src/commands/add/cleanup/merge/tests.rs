use rusqlite::Connection;

use super::super::contacts::EMAIL;
use super::profile::ensure_external_identities_mergeable;
use super::relations::{
    apply_contact_decisions, classify_contact_moves, contact_stats, count_relation, move_relation,
    ContactAction, EVIDENCE_REFS,
};
use super::relationships::{move_person_relationships, plan_person_relationships};

#[test]
fn dry_run_preflight_detects_external_identity_owner_conflict() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE external_identities (
           id TEXT PRIMARY KEY,
           entity_type TEXT NOT NULL,
           entity_id TEXT NOT NULL,
           source_id TEXT NOT NULL,
           kind TEXT NOT NULL,
           external_id TEXT NOT NULL
         );",
    )
    .unwrap();
    conn.execute(
        "INSERT INTO external_identities
           (id, entity_type, entity_id, source_id, kind, external_id)
         VALUES
           ('source-identity', 'person', 'source-person', 'src', 'record', 'shared'),
           ('conflict-identity', 'person', 'other-person', 'src', 'record', 'shared')",
        [],
    )
    .unwrap();

    let err =
        ensure_external_identities_mergeable(&conn, "source-person", "target-person").unwrap_err();
    assert!(err
        .to_string()
        .contains("src:record:shared is already owned by person:other-person"));

    conn.execute(
        "UPDATE external_identities
         SET entity_id = 'target-person'
         WHERE id = 'conflict-identity'",
        [],
    )
    .unwrap();
    ensure_external_identities_mergeable(&conn, "source-person", "target-person").unwrap();
}

#[test]
fn evidence_refs_merge_dedupes_shared_citations_and_keeps_plan_in_step() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE evidence_refs (
           id TEXT PRIMARY KEY,
           subject_type TEXT NOT NULL,
           subject_id TEXT NOT NULL,
           chunk_id TEXT NOT NULL,
           quote_start INTEGER,
           quote_end INTEGER
         );",
    )
    .unwrap();
    conn.execute(
        "INSERT INTO evidence_refs
           (id, subject_type, subject_id, chunk_id, quote_start, quote_end)
         VALUES
           ('e1', 'person', 'source', 'chunk-a', 1, 5),
           ('e2', 'person', 'source', 'chunk-b', NULL, NULL),
           ('e3', 'person', 'target', 'chunk-a', 1, 5)",
        [],
    )
    .unwrap();

    let plan = count_relation(&conn, &EVIDENCE_REFS, "source", "target").unwrap();
    let applied = move_relation(&conn, &EVIDENCE_REFS, "source", "target").unwrap();
    assert_eq!((plan.moved, plan.merged), (applied.moved, applied.merged));
    assert_eq!((applied.moved, applied.merged), (1, 1));

    let target_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM evidence_refs WHERE subject_id = 'target'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(target_count, 2);
    let source_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM evidence_refs WHERE subject_id = 'source'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(source_count, 0);
}

#[test]
fn contact_merge_skips_handles_owned_by_a_third_active_person() {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE people (
           id TEXT PRIMARY KEY,
           archived_at TEXT,
           primary_email TEXT,
           primary_phone TEXT
         );
         CREATE TABLE person_emails (
           id TEXT PRIMARY KEY,
           person_id TEXT NOT NULL,
           normalized_email TEXT NOT NULL
         );",
    )
    .unwrap();
    conn.execute(
        "INSERT INTO people (id, archived_at) VALUES
           ('source', NULL), ('target', NULL), ('third', NULL)",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO person_emails (id, person_id, normalized_email) VALUES
           ('pe1', 'source', 'shared@example.com'),
           ('pe2', 'third', 'shared@example.com')",
        [],
    )
    .unwrap();

    let decisions = classify_contact_moves(&conn, &EMAIL, "source", "target").unwrap();
    assert_eq!(decisions.len(), 1);
    assert!(
        matches!(decisions[0].action, ContactAction::Skip(ref owner) if owner == "third"),
        "handle owned by a third active person should be skipped"
    );

    let (stats, warnings) = contact_stats(&decisions, EMAIL.noun);
    assert_eq!((stats.moved, stats.merged), (0, 0));
    assert_eq!(warnings.len(), 1);
    assert!(warnings[0].contains("shared@example.com"));
    assert!(warnings[0].contains("third"));

    apply_contact_decisions(&conn, &EMAIL, "target", &decisions).unwrap();
    let owner: String = conn
        .query_row(
            "SELECT person_id FROM person_emails
             WHERE normalized_email = 'shared@example.com' AND person_id <> 'third'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(owner, "source");
}

#[test]
fn person_relationships_merge_drops_self_loops_recanonicalizes_and_dedupes() {
    let conn = brain_schema::open_in_memory().unwrap();
    // Choose IDs so source ('p-a') < third ('p-m') < target ('p-z'),
    // forcing undirected re-canonicalization when moving 'p-a' -> 'p-z'.
    conn.execute_batch(
        "INSERT INTO people (id, full_name) VALUES
           ('p-a', 'Source Duplicate'),
           ('p-m', 'Middle Friend'),
           ('p-n', 'Other Friend'),
           ('p-z', 'Target Canonical');
         -- 1. Self-loop between source and target -> must be dropped
         INSERT INTO person_relationships (id, from_person_id, to_person_id, kind, direction, strength)
           VALUES ('r-self', 'p-a', 'p-z', 'friend', 'undirected', 4);
         -- 2. Undirected edge (p-a, p-m, colleague) -> must move and re-canonicalize to (p-m, p-z, colleague)
         INSERT INTO person_relationships (id, from_person_id, to_person_id, kind, direction, strength, notes)
           VALUES ('r-move-undir', 'p-a', 'p-m', 'colleague', 'undirected', 3, 'Worked at Acme');
         -- 3. Undirected edge (p-a, p-n, friend) conflicts with existing (p-n, p-z, friend) -> must merge keeping higher strength + notes
         INSERT INTO person_relationships (id, from_person_id, to_person_id, kind, direction, strength, notes)
           VALUES ('r-dup-src', 'p-a', 'p-n', 'friend', 'undirected', 5, 'Met in Austin'),
                  ('r-dup-tgt', 'p-n', 'p-z', 'friend', 'undirected', 3, NULL);
         -- 4. Directed edge (p-a -> p-m, mentor) -> must move keeping direction (p-z -> p-m)
         INSERT INTO person_relationships (id, from_person_id, to_person_id, kind, direction, strength)
           VALUES ('r-dir', 'p-a', 'p-m', 'mentor', 'directed', 4);",
    )
    .unwrap();

    let plan = plan_person_relationships(&conn, "p-a", "p-z").unwrap();
    let applied = move_person_relationships(&conn, "p-a", "p-z").unwrap();
    assert_eq!(plan, applied);
    assert_eq!((applied.moved, applied.merged, applied.dropped), (2, 1, 1));

    // No rows remain referencing p-a.
    let remaining_source: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM person_relationships WHERE from_person_id = 'p-a' OR to_person_id = 'p-a'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(remaining_source, 0);

    // Undirected colleague edge was re-canonicalized to (p-m, p-z).
    let (from_col, to_col): (String, String) = conn
        .query_row(
            "SELECT from_person_id, to_person_id FROM person_relationships WHERE id = 'r-move-undir'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!((from_col.as_str(), to_col.as_str()), ("p-m", "p-z"));

    // Duplicate friend edge kept target row with max strength (5) and preserved notes.
    let (strength, notes): (Option<i64>, Option<String>) = conn
        .query_row(
            "SELECT strength, notes FROM person_relationships WHERE id = 'r-dup-tgt'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(strength, Some(5));
    assert_eq!(notes.as_deref(), Some("Met in Austin"));

    // Directed mentor edge kept direction (p-z -> p-m).
    let (dir_from, dir_to): (String, String) = conn
        .query_row(
            "SELECT from_person_id, to_person_id FROM person_relationships WHERE id = 'r-dir'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!((dir_from.as_str(), dir_to.as_str()), ("p-z", "p-m"));
}

#[test]
fn merge_appends_different_notes_and_leaves_equal_or_blank_ones_alone() {
    for (source, target, expected) in [
        (
            Some(" Likes tea "),
            Some(" Met in Austin "),
            Some("Met in Austin\n\nMerged from src:\nLikes tea"),
        ),
        (Some(" Same "), Some("Same"), Some("Same")),
        (Some("  "), Some(" Kept "), Some(" Kept ")),
        (Some(" Likes tea "), Some(" "), Some("Likes tea")),
        (None, None, None),
    ] {
        let mut conn = brain_schema::open_in_memory().unwrap();
        conn.execute(
            "INSERT INTO people (id, full_name, notes) VALUES ('src', 'A', ?1), ('dst', 'B', ?2)",
            [source, target],
        )
        .unwrap();
        crate::commands::add::merge_person(
            &mut conn,
            true,
            crate::commands::add::MergePersonArgs {
                from_person_id: "src",
                to_person_id: "dst",
                dry_run: false,
                reason: None,
            },
        )
        .unwrap();
        let notes: Option<String> = conn
            .query_row("SELECT notes FROM people WHERE id = 'dst'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(notes.as_deref(), expected, "{source:?} into {target:?}");
    }
}
