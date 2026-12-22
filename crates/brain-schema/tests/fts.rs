use brain_schema::open_in_memory;
use rusqlite::Connection;

#[test]
fn fts_indexes_document_body_text() {
    let conn = open_in_memory().unwrap();
    conn.execute(
        "INSERT INTO documents (id, title, body_text) VALUES ('d1', 'Roadmap', 'quarterly planning notes')",
        [],
    )
    .unwrap();
    let id: String = conn
        .query_row(
            "SELECT d.id FROM documents_fts f JOIN documents d ON d.rowid = f.rowid \
             WHERE documents_fts MATCH 'planning'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(id, "d1");
}

#[test]
fn fts_indexes_interaction_and_document_summary() {
    let conn = open_in_memory().unwrap();
    // A transcript whose distinctive term lives ONLY in the summary, not the
    // raw body — it must still be findable (migration 0013).
    conn.execute(
        "INSERT INTO interactions (id, title, body_text, summary)
         VALUES ('i1', 'Kickoff', 'umm yeah so anyway', 'Decided to ship the Northwind pilot in Q3')",
        [],
    )
    .unwrap();
    let interaction: String = conn
        .query_row(
            "SELECT i.id FROM interactions_fts f JOIN interactions i ON i.rowid = f.rowid \
             WHERE interactions_fts MATCH 'northwind'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(interaction, "i1", "interaction summary is searchable");

    // The same for documents, and an UPDATE to the summary must re-index.
    conn.execute(
        "INSERT INTO documents (id, title, body_text) VALUES ('d1', 'Note', 'placeholder')",
        [],
    )
    .unwrap();
    conn.execute(
        "UPDATE documents SET summary = 'budget approved for the kitchen remodel' WHERE id = 'd1'",
        [],
    )
    .unwrap();
    let document: String = conn
        .query_row(
            "SELECT d.id FROM documents_fts f JOIN documents d ON d.rowid = f.rowid \
             WHERE documents_fts MATCH 'remodel'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        document, "d1",
        "document summary is searchable after update"
    );
}

#[test]
fn asset_search_indexes_metadata_links_and_text() {
    let conn = open_in_memory().unwrap();
    conn.execute(
        "INSERT INTO interactions (id, title, body_text) VALUES ('i1', 'Inbox import', 'email body')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO assets (
            id, kind, mime_type, byte_size, storage_path, content_hash,
            original_filename, original_url
        ) VALUES (
            'a1', 'pdf', 'application/pdf', 42, 'assets/receipt.pdf', 'sha256:asset',
            'Receipt-2446-0056.pdf', 'https://mail.example/message'
        )",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO asset_links (id, asset_id, record_type, record_id, caption)
         VALUES ('al1', 'a1', 'interaction', 'i1', 'signed invoice attachment')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO asset_texts (asset_id, text, text_source, content_hash)
         VALUES ('a1', 'durable imported receipt text', 'importer', 'sha256:text')",
        [],
    )
    .unwrap();

    for term in ["\"Receipt-2446-0056\"", "signed", "Inbox", "durable"] {
        let id: String = conn
            .query_row(
                "SELECT s.asset_id
                 FROM assets_fts f
                 JOIN asset_search s ON s.rowid = f.rowid
                 WHERE assets_fts MATCH ?1",
                [term],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(id, "a1", "asset search should find term: {term}");
    }

    conn.execute(
        "UPDATE asset_links SET caption = 'wire transfer confirmation' WHERE id = 'al1'",
        [],
    )
    .unwrap();
    let updated_link_id: String = conn
        .query_row(
            "SELECT s.asset_id
             FROM assets_fts f
             JOIN asset_search s ON s.rowid = f.rowid
             WHERE assets_fts MATCH 'wire'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(updated_link_id, "a1");

    conn.execute("DELETE FROM assets_fts", []).unwrap();
    conn.execute("INSERT INTO assets_fts(assets_fts) VALUES ('rebuild')", [])
        .unwrap();
    let rebuilt_id: String = conn
        .query_row(
            "SELECT s.asset_id
             FROM assets_fts f
             JOIN asset_search s ON s.rowid = f.rowid
             WHERE assets_fts MATCH 'imported'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(rebuilt_id, "a1");
}

fn asset_hits(conn: &Connection, term: &str) -> Vec<String> {
    conn.prepare(
        "SELECT s.asset_id FROM assets_fts f JOIN asset_search s ON s.rowid = f.rowid
         WHERE assets_fts MATCH ?1 ORDER BY s.asset_id",
    )
    .unwrap()
    .query_map([term], |row| row.get(0))
    .unwrap()
    .collect::<rusqlite::Result<_>>()
    .unwrap()
}

#[test]
fn asset_search_follows_linked_record_renames_and_archiving() {
    let conn = open_in_memory().unwrap();
    conn.execute(
        "INSERT INTO assets (id, kind, mime_type, byte_size, storage_path, content_hash)
         VALUES ('a1', 'pdf', 'application/pdf', 42, 'assets/a1.pdf', 'sha256:a1'),
                ('a2', 'pdf', 'application/pdf', 42, 'assets/a2.pdf', 'sha256:a2')",
        [],
    )
    .unwrap();

    for (table, record_type, column) in [
        ("people", "person", "full_name"),
        ("organizations", "organization", "name"),
        ("projects", "project", "name"),
        ("tasks", "task", "title"),
        ("documents", "document", "title"),
        ("interactions", "interaction", "title"),
    ] {
        conn.execute(
            &format!("INSERT INTO {table} (id, {column}) VALUES ('r1', 'smith')"),
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO asset_links (id, asset_id, record_type, record_id) VALUES ('l1', 'a1', ?1, 'r1')",
            [record_type],
        )
        .unwrap();
        assert_eq!(asset_hits(&conn, "smith"), ["a1"], "{table}");

        conn.execute(
            &format!("UPDATE {table} SET {column} = 'zebrowski' WHERE id = 'r1'"),
            [],
        )
        .unwrap();
        assert_eq!(asset_hits(&conn, "zebrowski"), ["a1"], "{table}");
        assert!(asset_hits(&conn, "smith").is_empty(), "{table}");

        conn.execute(
            &format!("UPDATE {table} SET archived_at = '2025-01-01T00:00:00Z' WHERE id = 'r1'"),
            [],
        )
        .unwrap();
        assert!(asset_hits(&conn, "zebrowski").is_empty(), "{table}");

        conn.execute(
            &format!("UPDATE {table} SET archived_at = NULL WHERE id = 'r1'"),
            [],
        )
        .unwrap();
        assert_eq!(asset_hits(&conn, "zebrowski"), ["a1"], "{table}");

        conn.execute("DELETE FROM asset_links", []).unwrap();
    }
    conn.execute(
        "INSERT INTO assets_fts(assets_fts, rank) VALUES ('integrity-check', 1)",
        [],
    )
    .unwrap();
}

#[test]
fn rewriting_an_unchanged_name_does_not_touch_linked_assets() {
    let conn = open_in_memory().unwrap();
    conn.execute_batch(
        "INSERT INTO assets (id, kind, mime_type, byte_size, storage_path, content_hash)
         VALUES ('a1', 'pdf', 'application/pdf', 42, 'assets/a1.pdf', 'sha256:a1');
         INSERT INTO people (id, full_name) VALUES ('p1', 'Smith');
         INSERT INTO asset_links (id, asset_id, record_type, record_id)
         VALUES ('l1', 'a1', 'person', 'p1');
         UPDATE asset_search SET updated_at = 'before';
         UPDATE people SET full_name = 'Smith', archived_at = NULL, notes = 're-imported';",
    )
    .unwrap();
    let updated_at: String = conn
        .query_row("SELECT updated_at FROM asset_search", [], |row| row.get(0))
        .unwrap();
    assert_eq!(updated_at, "before");
}
