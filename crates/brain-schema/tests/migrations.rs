use std::sync::Barrier;
use std::thread;

use brain_schema::{
    migrate, migrate_to_version, open_and_migrate, open_in_memory, register_sqlite_vec,
    schema_version, validate_migrations, EMBEDDING_DIMS, LATEST_SCHEMA_VERSION,
};
use rusqlite::Connection;

#[test]
fn migrations_are_well_formed() {
    // 0003 creates a vec0 virtual table, so the extension must be registered
    // before the migration set can replay during validation.
    register_sqlite_vec().unwrap();
    assert!(validate_migrations().is_ok());
}

#[test]
fn chunk_embeddings_tables_exist() {
    let conn = open_in_memory().unwrap();
    for table in ["chunk_embeddings", "chunk_vectors"] {
        let count: i64 = conn
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE name = ?1",
                [table],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 1, "missing embeddings table: {table}");
    }
}

#[test]
fn vec0_knn_orders_by_cosine_distance() {
    let conn = open_in_memory().unwrap();
    // A tiny 256-dim space: one basis vector and its near/far neighbours.
    let mut unit = vec![0.0f32; EMBEDDING_DIMS];
    unit[0] = 1.0;
    let mut near = vec![0.0f32; EMBEDDING_DIMS];
    near[0] = 0.9;
    near[1] = 0.1;
    let mut far = vec![0.0f32; EMBEDDING_DIMS];
    far[1] = 1.0; // orthogonal to the query

    let to_json = |v: &[f32]| {
        let parts: Vec<String> = v.iter().map(|x| x.to_string()).collect();
        format!("[{}]", parts.join(","))
    };

    for (rowid, vec) in [(1i64, &unit), (2, &near), (3, &far)] {
        conn.execute(
            "INSERT INTO chunk_vectors(rowid, embedding) VALUES (?1, ?2)",
            rusqlite::params![rowid, to_json(vec)],
        )
        .unwrap();
    }

    // Query closest to `unit`: expect unit (0 distance) then near then far.
    let ordered: Vec<i64> = conn
        .prepare(
            "SELECT rowid FROM chunk_vectors \
             WHERE embedding MATCH ?1 AND k = 3 ORDER BY distance",
        )
        .unwrap()
        .query_map(rusqlite::params![to_json(&unit)], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(
        ordered,
        vec![1, 2, 3],
        "cosine KNN should rank by closeness"
    );
}

#[test]
fn migrates_empty_database() {
    let conn = open_in_memory().unwrap();
    let value: String = conn
        .query_row(
            "SELECT value FROM schema_meta WHERE key = 'app'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(value, "local-brain");
}

#[test]
fn latest_version_matches_migrations() {
    register_sqlite_vec().unwrap();
    let mut conn = Connection::open_in_memory().unwrap();
    migrate(&mut conn).unwrap();
    let version = schema_version(&conn).unwrap();
    assert_eq!(version, LATEST_SCHEMA_VERSION as i64);
}

#[test]
fn migrate_is_idempotent() {
    register_sqlite_vec().unwrap();
    let mut conn = Connection::open_in_memory().unwrap();
    migrate(&mut conn).unwrap();
    migrate(&mut conn).unwrap();
    let count: i64 = conn
        .query_row("SELECT count(*) FROM schema_meta", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 1);
}

#[test]
fn task_status_migration_normalizes_legacy_ui_values() {
    register_sqlite_vec().unwrap();
    let mut conn = Connection::open_in_memory().unwrap();
    migrate_to_version(&mut conn, 5).unwrap();
    for (id, status) in [
        ("t1", "scheduled"),
        ("t2", "canceled"),
        ("t3", "in progress"),
        ("t4", "waiting"),
    ] {
        conn.execute(
            "INSERT INTO tasks (id, title, status, updated_at) VALUES (?1, ?1, ?2, '2025-01-01T00:00:00.000Z')",
            rusqlite::params![id, status],
        )
        .unwrap();
    }

    migrate(&mut conn).unwrap();

    let statuses: Vec<(String, String)> = conn
        .prepare("SELECT id, status FROM tasks WHERE id LIKE 't%' ORDER BY id")
        .unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(
        statuses,
        vec![
            ("t1".into(), "open".into()),
            ("t2".into(), "cancelled".into()),
            ("t3".into(), "in_progress".into()),
            ("t4".into(), "waiting".into()),
        ]
    );
    let changed_timestamps: i64 = conn
        .query_row(
            "SELECT count(*) FROM tasks WHERE id LIKE 't%' AND updated_at != '2025-01-01T00:00:00.000Z'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        changed_timestamps, 0,
        "status normalization must not create artificial recent activity"
    );
}

#[test]
fn embedding_gemma_migration_clears_old_vectors_and_preserves_durable_chunks() {
    register_sqlite_vec().unwrap();
    let mut conn = Connection::open_in_memory().unwrap();
    migrate_to_version(&mut conn, 6).unwrap();

    conn.execute(
        "INSERT INTO documents (id, title, body_text) VALUES ('d1', 'Spec', 'Durable content')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash)
         VALUES ('c1', 'document', 'd1', 0, 'Durable content', 'hash-1')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO chunk_embeddings (chunk_id, content_hash, model_id)
         VALUES ('c1', 'hash-1', 'all-MiniLM-L6-v2')",
        [],
    )
    .unwrap();
    let old_id = conn.last_insert_rowid();
    let old_vec_json = format!("[{}]", vec!["0.0"; 384].join(","));
    conn.execute(
        "INSERT INTO chunk_vectors (rowid, embedding) VALUES (?1, ?2)",
        rusqlite::params![old_id, old_vec_json],
    )
    .unwrap();

    migrate(&mut conn).unwrap();

    assert_eq!(schema_version(&conn).unwrap(), LATEST_SCHEMA_VERSION as i64);
    let chunk_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM content_chunks WHERE id = 'c1'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        chunk_count, 1,
        "durable content_chunks must survive migration"
    );

    let emb_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM chunk_embeddings", [], |r| r.get(0))
        .unwrap();
    assert_eq!(emb_count, 0, "old chunk_embeddings must be cleared");

    let vec_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM chunk_vectors", [], |r| r.get(0))
        .unwrap();
    assert_eq!(vec_count, 0, "old chunk_vectors must be cleared");

    // The recreated vec0 table accepts 256-dim vectors and rejects 384-dim vectors.
    let new_vec_json = format!("[{}]", vec!["0.0"; EMBEDDING_DIMS].join(","));
    conn.execute(
        "INSERT INTO chunk_vectors (rowid, embedding) VALUES (1, ?1)",
        rusqlite::params![new_vec_json],
    )
    .unwrap();
    let stale_dim_insert = conn.execute(
        "INSERT INTO chunk_vectors (rowid, embedding) VALUES (2, ?1)",
        rusqlite::params![old_vec_json],
    );
    assert!(
        stale_dim_insert.is_err(),
        "recreated chunk_vectors must reject legacy 384-dim vectors"
    );
}

#[test]
fn person_relationships_migration_upgrades_from_v7_and_updates_view() {
    register_sqlite_vec().unwrap();
    let mut conn = Connection::open_in_memory().unwrap();
    migrate_to_version(&mut conn, 7).unwrap();

    conn.execute(
        "INSERT INTO people (id, full_name, is_self) VALUES ('p_self', 'Alex', 1)",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO people (id, full_name) VALUES ('p_friend', 'Sam')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO tasks (id, title, status) VALUES ('t_cancel', 'Dropped', 'cancelled')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO task_people (id, task_id, person_id) VALUES ('tp_1', 't_cancel', 'p_friend')",
        [],
    )
    .unwrap();

    // On v7, cancelled tasks were still counted as open_tasks (status != 'done').
    let v7_strength: Option<i64> = conn
        .query_row(
            "SELECT relationship_strength FROM relationship_strengths WHERE person_id = 'p_friend'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(v7_strength, Some(1));

    migrate(&mut conn).unwrap();
    assert_eq!(schema_version(&conn).unwrap(), LATEST_SCHEMA_VERSION as i64);

    // On v8, cancelled tasks are excluded -> NULL until an explicit edge is added.
    let v8_before: Option<i64> = conn
        .query_row(
            "SELECT relationship_strength FROM relationship_strengths WHERE person_id = 'p_friend'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(v8_before, None);

    conn.execute(
        "INSERT INTO person_relationships (id, from_person_id, to_person_id, kind)
         VALUES ('pr_1', 'p_self', 'p_friend', 'friend')",
        [],
    )
    .unwrap();
    let v8_after: Option<i64> = conn
        .query_row(
            "SELECT relationship_strength FROM relationship_strengths WHERE person_id = 'p_friend'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(v8_after, Some(4));
}

#[test]
fn search_and_affiliation_sync_migration_upgrades_a_populated_v8_database() {
    register_sqlite_vec().unwrap();
    let mut conn = Connection::open_in_memory().unwrap();
    conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
    migrate_to_version(&mut conn, 8).unwrap();
    conn.execute_batch(
        "INSERT INTO organizations (id, name) VALUES ('o1', 'Acme');
         INSERT INTO people (id, full_name) VALUES ('p1', 'Jon Smith'), ('p2', 'Mia Untouched');
         INSERT INTO affiliations (id, person_id, organization_id, title, is_current)
         VALUES ('af1', 'p1', 'o1', 'Engineer', 1);
         INSERT INTO assets (id, kind, mime_type, byte_size, storage_path, content_hash)
         VALUES ('a1', 'pdf', 'application/pdf', 1, 'assets/a1.pdf', 'sha256:a1'),
                ('a2', 'pdf', 'application/pdf', 1, 'assets/a2.pdf', 'sha256:a2');
         INSERT INTO asset_links (id, asset_id, record_type, record_id)
         VALUES ('l1', 'a1', 'person', 'p1'), ('l2', 'a2', 'person', 'p2');
         UPDATE asset_search SET updated_at = 'before';
         UPDATE people SET full_name = 'Jon Zebrowski', updated_at = 'before' WHERE id = 'p1';",
    )
    .unwrap();
    let hits = |conn: &Connection, term: &str| -> Vec<String> {
        conn.prepare(
            "SELECT s.asset_id FROM assets_fts f JOIN asset_search s ON s.rowid = f.rowid
             WHERE assets_fts MATCH ?1",
        )
        .unwrap()
        .query_map([term], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
    };
    assert_eq!(hits(&conn, "smith"), ["a1"], "v8 keeps the stale name");

    migrate(&mut conn).unwrap();

    assert_eq!(schema_version(&conn).unwrap(), LATEST_SCHEMA_VERSION as i64);
    assert!(hits(&conn, "smith").is_empty());
    assert_eq!(hits(&conn, "zebrowski"), ["a1"]);
    assert_eq!(hits(&conn, "untouched"), ["a2"]);
    let fresh: String = conn
        .query_row(
            "SELECT updated_at FROM asset_search WHERE asset_id = 'a2'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(fresh, "before", "only stale rows are rewritten");

    // Durable rows are left alone, and the replacement triggers are live.
    let person: (String, String) = conn
        .query_row(
            "SELECT current_title, updated_at FROM people WHERE id = 'p1'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(person, ("Engineer".into(), "before".into()));
    conn.execute("UPDATE affiliations SET is_current = 0", [])
        .unwrap();
    let title: Option<String> = conn
        .query_row(
            "SELECT current_title FROM people WHERE id = 'p1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(title, None);
}

/// The desktop app and an agent's CLI both open the brain right after an update.
#[test]
fn concurrent_opens_all_migrate_successfully() {
    const OPENERS: usize = 4;
    register_sqlite_vec().unwrap();
    for start_version in [None, Some(6), Some(7), Some(8)] {
        for round in 0..5 {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("brain.sqlite");
            if let Some(version) = start_version {
                let mut conn = Connection::open(&path).unwrap();
                conn.execute_batch("PRAGMA journal_mode = WAL;").unwrap();
                migrate_to_version(&mut conn, version).unwrap();
                conn.execute(
                    "INSERT INTO people (id, full_name) VALUES ('p1', 'Ada')",
                    [],
                )
                .unwrap();
            }
            let barrier = Barrier::new(OPENERS);
            thread::scope(|scope| {
                let openers: Vec<_> = (0..OPENERS)
                    .map(|_| {
                        scope.spawn(|| {
                            barrier.wait();
                            let conn = open_and_migrate(&path).map_err(|err| err.to_string())?;
                            Ok::<_, String>(schema_version(&conn).unwrap())
                        })
                    })
                    .collect();
                for opener in openers {
                    assert_eq!(
                        opener.join().unwrap(),
                        Ok(LATEST_SCHEMA_VERSION as i64),
                        "from {start_version:?}, round {round}"
                    );
                }
            });
            if start_version.is_some() {
                let conn = open_and_migrate(&path).unwrap();
                let people: i64 = conn
                    .query_row("SELECT count(*) FROM people", [], |row| row.get(0))
                    .unwrap();
                assert_eq!(people, 1);
            }
        }
    }
}

#[test]
fn a_real_migration_failure_is_reported_and_rolled_back() {
    register_sqlite_vec().unwrap();
    let mut conn = Connection::open_in_memory().unwrap();
    migrate_to_version(&mut conn, 7).unwrap();
    conn.execute_batch("CREATE TABLE person_relationships (unexpected TEXT);")
        .unwrap();

    let err = migrate(&mut conn).unwrap_err().to_string();

    assert!(err.contains("already exists"), "{err}");
    assert_eq!(schema_version(&conn).unwrap(), 7);
}

/// Every durable product table named in docs/launch-schema.md exists.
#[test]
fn durable_tables_exist() {
    let conn = open_in_memory().unwrap();
    let durable = [
        "people",
        "organizations",
        "affiliations",
        "projects",
        "tasks",
        "interactions",
        "documents",
        "content_chunks",
        "memories",
        "memory_links",
        "evidence_refs",
        "tags",
        "taggings",
        "settings",
        "sources",
        "external_identities",
        "person_emails",
        "person_phones",
        "person_relationships",
        "assets",
        "asset_links",
        "asset_texts",
        "asset_search",
        "record_provenance",
        "organization_profiles",
        "interaction_transcripts",
        "ai_notes",
        "extracted_facts",
        "chat_conversations",
        "chat_messages",
        "suggestions",
        "suggestion_links",
        "interaction_event_details",
        "interaction_event_bookings",
        "interaction_event_lodging_stays",
        "interaction_event_flight_segments",
    ];
    for table in durable {
        let count: i64 = conn
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
                [table],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 1, "missing durable table: {table}");
    }
}

#[test]
fn seeded_sources_exist() {
    let conn = open_in_memory().unwrap();
    for slug in [
        "manual",
        "agent",
        "gmail",
        "google_people",
        "google_calendar",
        "google_meet",
        "zoom",
        "granola",
        "file",
        "reflect_notes",
        "public_web",
        "ai_extraction",
    ] {
        let count: i64 = conn
            .query_row(
                "SELECT count(*) FROM sources WHERE slug = ?1",
                [slug],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 1, "missing seeded source: {slug}");
    }
}
