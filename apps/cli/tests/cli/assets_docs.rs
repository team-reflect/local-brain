use crate::common::*;

#[test]
fn add_dedupes_identical_content() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let first = run_json(
        &db,
        &[
            "--json",
            "add",
            "document",
            "--title",
            "Note",
            "--text",
            "hello world",
        ],
    );
    assert_eq!(first["isDuplicate"], false);
    assert_eq!(first["chunkCount"], 1);

    let second = run_json(
        &db,
        &[
            "--json",
            "add",
            "document",
            "--title",
            "Note",
            "--text",
            "hello world",
        ],
    );
    assert_eq!(second["isDuplicate"], true);
    assert_eq!(second["id"], first["id"]); // points back at the original
    assert_eq!(second["chunkCount"], 1);
}

#[test]
fn add_document_rejects_empty_title_and_body() {
    // Parity with the core `validateNewDocument`: a record with neither a title
    // nor body text is unreadable/unsearchable and is rejected before insert.
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let out = run(
        &db,
        &[
            "--json", "add", "document", "--title", "   ", "--text", "   ",
        ],
    );
    assert!(!out.status.success());
    assert_eq!(out.status.code(), Some(1));
    assert!(out.stdout.is_empty(), "errors must not write to stdout");
    assert!(String::from_utf8_lossy(&out.stderr).contains("title or body"));

    let conn = Connection::open(&db).unwrap();
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM documents", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 0);
}

#[test]
fn add_document_squishes_internal_title_whitespace() {
    // Parity with the core `squish`: internal whitespace runs collapse to single
    // spaces (not just trimmed ends) so the CLI and app store titles identically.
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let added = run_json(
        &db,
        &[
            "--json",
            "add",
            "document",
            "--title",
            "  Field   note\tdraft ",
            "--text",
            "body",
        ],
    );
    let conn = Connection::open(&db).unwrap();
    let title: String = conn
        .query_row(
            "SELECT title FROM documents WHERE id = ?1",
            [added["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(title, "Field note draft");
}

#[test]
fn add_asset_copies_file_and_links_to_interaction() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("AssetsBrain");
    let source = dir.path().join("invoice.txt");
    std::fs::write(&source, "attachment bytes").unwrap();

    let interaction = run_brain_json(
        &root,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Email with attachment",
            "--text",
            "Plain text email body.",
        ],
    );
    let interaction_id = interaction["id"].as_str().unwrap();
    let link = format!("interaction:{interaction_id}");
    let asset = run_brain_json(
        &root,
        &[
            "--json",
            "add",
            "asset",
            "--file",
            source.to_str().unwrap(),
            "--kind",
            "attachment",
            "--mime-type",
            "text/plain",
            "--link",
            &link,
        ],
    );
    assert_eq!(asset["kind"], "asset");
    assert_eq!(asset["isDuplicate"], false);
    assert_eq!(asset["linkCount"], 1);

    let conn = Connection::open(root.join("brain.sqlite")).unwrap();
    let storage_path: String = conn
        .query_row(
            "SELECT storage_path FROM assets WHERE id = ?1",
            [asset["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert!(root.join(&storage_path).is_file());
    let linked: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM asset_links WHERE asset_id = ?1 AND record_type = 'interaction' AND record_id = ?2",
            (asset["id"].as_str().unwrap(), interaction_id),
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(linked, 1);

    let duplicate = run_brain_json(
        &root,
        &[
            "--json",
            "add",
            "asset",
            "--file",
            source.to_str().unwrap(),
            "--link",
            &link,
        ],
    );
    assert_eq!(duplicate["isDuplicate"], true);
    assert_eq!(duplicate["id"], asset["id"]);
    assert_eq!(duplicate["linkCount"], 0);

    std::fs::remove_file(root.join(&storage_path)).unwrap();
    let restored = run_brain_json(
        &root,
        &[
            "--json",
            "add",
            "asset",
            "--file",
            source.to_str().unwrap(),
            "--link",
            &link,
        ],
    );
    assert_eq!(restored["isDuplicate"], true);
    assert_eq!(restored["id"], asset["id"]);
    assert!(root.join(&storage_path).is_file());

    std::fs::write(root.join(&storage_path), "truncated").unwrap();
    let repaired = run_brain_json(
        &root,
        &[
            "--json",
            "add",
            "asset",
            "--file",
            source.to_str().unwrap(),
            "--link",
            &link,
        ],
    );
    assert_eq!(repaired["isDuplicate"], true);
    assert_eq!(repaired["id"], asset["id"]);
    assert_eq!(
        std::fs::read_to_string(root.join(&storage_path)).unwrap(),
        "attachment bytes"
    );

    conn.execute(
        "UPDATE assets SET archived_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1",
        [asset["id"].as_str().unwrap()],
    )
    .unwrap();
    let reimported = run_brain_json(
        &root,
        &[
            "--json",
            "add",
            "asset",
            "--file",
            source.to_str().unwrap(),
            "--link",
            &link,
        ],
    );
    assert_eq!(reimported["isDuplicate"], false);
    assert_ne!(reimported["id"], asset["id"]);
    let reimported_storage_path: String = conn
        .query_row(
            "SELECT storage_path FROM assets WHERE id = ?1",
            [reimported["id"].as_str().unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert_ne!(reimported_storage_path, storage_path);
    assert!(root.join(reimported_storage_path).is_file());
}

#[test]
fn asset_search_finds_filename_links_and_text() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("AssetSearchBrain");
    let source = dir.path().join("receipt.pdf");
    std::fs::write(&source, b"%PDF fake binary bytes").unwrap();

    let interaction = run_brain_json(
        &root,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Gmail receipt thread",
            "--text",
            "Plain text email body mentions the Northwind order.",
        ],
    );
    let link = format!("interaction:{}", interaction["id"].as_str().unwrap());
    let asset = run_brain_json(
        &root,
        &[
            "--json",
            "add",
            "asset",
            "--file",
            source.to_str().unwrap(),
            "--kind",
            "attachment",
            "--mime-type",
            "application/pdf",
            "--original-filename",
            "Receipt-2446-0056.pdf",
            "--caption",
            "signed invoice attachment",
            "--link",
            &link,
            "--text",
            "Extracted importer receipt total and vendor text",
            "--text-source",
            "importer",
        ],
    );

    let filename_results = run_brain_json(&root, &["--json", "search", "Receipt-2446-0056"]);
    assert!(filename_results["results"]
        .as_array()
        .unwrap()
        .iter()
        .any(|hit| {
            hit["kind"] == "asset"
                && hit["id"] == asset["id"]
                && hit["title"] == "Receipt-2446-0056.pdf"
        }));

    let text_results = run_brain_json(&root, &["--json", "search", "vendor"]);
    assert!(text_results["results"]
        .as_array()
        .unwrap()
        .iter()
        .any(|hit| hit["kind"] == "asset" && hit["id"] == asset["id"]));

    let interaction_results = run_brain_json(&root, &["--json", "search", "Northwind"]);
    assert!(interaction_results["results"]
        .as_array()
        .unwrap()
        .iter()
        .any(|hit| hit["kind"] == "interaction" && hit["id"] == interaction["id"]));

    run_brain_json_stdin(
        &root,
        &[
            "--json",
            "asset",
            "text",
            "set",
            asset["id"].as_str().unwrap(),
            "--text-file",
            "-",
            "--source",
            "manual",
        ],
        "Corrected searchable asset text with reimbursable keyword.",
    );
    let updated_results = run_brain_json(&root, &["--json", "search", "reimbursable"]);
    assert!(updated_results["results"]
        .as_array()
        .unwrap()
        .iter()
        .any(|hit| hit["kind"] == "asset" && hit["id"] == asset["id"]));

    let shown = run_brain_json(
        &root,
        &["--json", "show", "asset", asset["id"].as_str().unwrap()],
    );
    assert_eq!(shown["title"], "Receipt-2446-0056.pdf");
    assert_eq!(shown["textSource"], "manual");
    assert_eq!(shown["linkedRecords"][0]["kind"], "interaction");
}

#[test]
fn add_asset_rolls_back_manifest_when_file_write_fails() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("BrokenAssetsBrain");
    let source = dir.path().join("blocked.txt");
    let bytes = b"blocked bytes";
    std::fs::write(&source, bytes).unwrap();

    run_brain_json(&root, &["--json", "status"]);
    let hash = sha256_hex(bytes);
    let prefix = &hash[0..2];
    let blocked_prefix = root.join("assets").join("objects").join(prefix);
    std::fs::create_dir_all(blocked_prefix.parent().unwrap()).unwrap();
    std::fs::write(&blocked_prefix, "not a directory").unwrap();

    let out = run_with_brain(
        &root,
        &["--json", "add", "asset", "--file", source.to_str().unwrap()],
    );
    assert!(!out.status.success());

    let conn = Connection::open(root.join("brain.sqlite")).unwrap();
    let count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM assets WHERE content_hash = ?1",
            [&hash],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(count, 0);
}
