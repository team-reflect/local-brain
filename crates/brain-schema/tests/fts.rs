use brain_schema::open_in_memory;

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
