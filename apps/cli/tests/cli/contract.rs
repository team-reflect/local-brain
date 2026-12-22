use crate::common::*;

#[test]
fn status_reports_schema_version() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let status = run_json(&db, &["--json", "status"]);
    assert_eq!(status["schemaVersion"], LATEST_SCHEMA_VERSION);
}

#[test]
fn brain_flag_derives_standard_folder_layout() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("Work");
    let status = run_brain_json(&root, &["--json", "status"]);
    let canonical = root.canonicalize().unwrap();
    assert_eq!(status["brainRoot"], canonical.display().to_string());
    assert_eq!(
        status["dbPath"],
        canonical.join("brain.sqlite").display().to_string()
    );
    assert_eq!(
        status["assetsPath"],
        canonical.join("assets").display().to_string()
    );
    assert!(root.join("brain.sqlite").is_file());
    assert!(root.join("assets").is_dir());
    assert!(root.join(".local-brain").join("meta.json").is_file());
}

#[test]
fn brain_root_env_derives_standard_folder_layout() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("EnvBrain");
    let out = Command::new(BIN)
        .args(["--json", "path"])
        .env_remove("BRAIN_DB")
        .env("BRAIN_ROOT", &root)
        .output()
        .expect("failed to run brain");
    assert!(
        out.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let value: Value = serde_json::from_slice(&out.stdout).unwrap();
    let canonical = root.canonicalize().unwrap();
    assert_eq!(
        value["dbPath"],
        canonical.join("brain.sqlite").display().to_string()
    );
    assert_eq!(
        value["assetsPath"],
        canonical.join("assets").display().to_string()
    );
}

#[test]
fn cli_without_target_fails_instead_of_using_app_data_fallback() {
    let out = Command::new(BIN)
        .args(["--json", "path"])
        .env_remove("BRAIN_DB")
        .env_remove("BRAIN_ROOT")
        .output()
        .expect("failed to run brain");
    assert!(!out.status.success());
    assert_eq!(out.status.code(), Some(4));
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stderr.contains("no brain selected"),
        "stderr should explain the missing target: {stderr}"
    );
}

#[test]
fn contract_reports_agent_cli_contract() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let contract = run_json(&db, &["--json", "contract"]);
    assert_eq!(contract["name"], "brain");
    assert_eq!(contract["output"]["stdout"], "data only");
    assert_eq!(
        contract["commands"]["addInteraction"]["calendarMapping"]["end"],
        "--ended-at"
    );
    assert_eq!(
        contract["commands"]["addInteraction"]["calendarMapping"]["selfAttendees"],
        "--self-participant"
    );
    assert!(contract["commands"]["addInteraction"]["usage"]
        .as_str()
        .unwrap()
        .contains("[--text <text>|--text-file <path|->]"));
    assert!(contract["commands"]["addInteraction"]["usage"]
        .as_str()
        .unwrap()
        .contains("[--metadata-json <json>|--metadata-json-file <path|->]"));
    assert!(contract["commands"]["addInteraction"]["usage"]
        .as_str()
        .unwrap()
        .contains("[--event-json <json>|--event-json-file <path|->]"));
    assert_eq!(
        contract["commands"]["addInteraction"]["eventJson"]["validOnlyWith"],
        "--kind event"
    );
    assert_eq!(
        contract["commands"]["addInteraction"]["calendarMapping"]["rawProviderPayload"],
        "--metadata-json or --metadata-json-file"
    );
    assert_eq!(
        contract["commands"]["retrieve"]["usage"],
        "brain --json retrieve [query] [--record-type <type>...] [--kind <interaction-kind>...] [--person <name-or-id>] [--project <name-or-id>] [--after <iso|date>] [--before <iso|date>] [--sort relevance|recency] [--limit 20] [--max-per-record <n>]"
    );
    assert_eq!(
        contract["commands"]["getRecords"]["usage"],
        "brain --json get-records <recordType:id>... [--chunk <chunk-id>...] [--max-chars 4000]"
    );
    assert!(contract["commands"]["addProject"]["usage"]
        .as_str()
        .unwrap()
        .contains("brain --json add project"));
    assert!(contract["commands"]["addRelationship"]["usage"]
        .as_str()
        .unwrap()
        .contains("brain --json add relationship"));
    assert!(contract["commands"]["intro"]["usage"]
        .as_str()
        .unwrap()
        .contains("brain --json intro"));
    assert!(contract["commands"]["today"]["returns"]
        .as_str()
        .unwrap()
        .contains("activeProjects"));
    assert!(contract["commands"]["reportDaily"]["returns"]
        .as_str()
        .unwrap()
        .contains("outside Tauri"));
    assert!(contract["commands"]["addProject"]["purpose"]
        .as_str()
        .unwrap()
        .contains("user sign-off"));
    assert!(contract["commands"]["suggest"]["purpose"]
        .as_str()
        .unwrap()
        .contains("not-yet-approved"));
    assert!(contract["commands"]["tasksUpdate"]["usage"]
        .as_str()
        .unwrap()
        .contains("brain --json tasks update"));
    assert_eq!(
        contract["commands"]["tasksUpdate"]["requiresEvidence"],
        true
    );
    assert!(contract["commands"]["tasksComplete"]["usage"]
        .as_str()
        .unwrap()
        .contains("brain --json tasks complete"));
    assert_eq!(
        contract["commands"]["tasksComplete"]["requiresEvidence"],
        true
    );
    assert!(contract["writeRules"]
        .as_array()
        .unwrap()
        .iter()
        .any(|rule| rule
            .as_str()
            .unwrap()
            .contains("typed fields over burying structure")));
    assert!(contract["writeRules"]
        .as_array()
        .unwrap()
        .iter()
        .any(|rule| rule.as_str().unwrap().contains("explicit user sign-off")));
    assert!(contract["writeRules"]
        .as_array()
        .unwrap()
        .iter()
        .any(|rule| rule
            .as_str()
            .unwrap()
            .contains("do not redact imported body text")));
    assert!(contract["writeRules"]
        .as_array()
        .unwrap()
        .iter()
        .any(|rule| rule.as_str().unwrap().contains("tasks update")));
}

#[test]
fn json_errors_are_machine_readable_on_stderr() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let out = run(&db, &["--json", "add", "interaction", "--text", "   "]);
    assert!(!out.status.success());
    assert!(out.stdout.is_empty(), "errors must not write to stdout");
    let error: Value = serde_json::from_slice(&out.stderr).unwrap_or_else(|e| {
        panic!(
            "stderr was not JSON ({e}): {}",
            String::from_utf8_lossy(&out.stderr)
        )
    });
    assert_eq!(error["ok"], false);
    assert_eq!(error["error"]["kind"], "runtime");
    assert_eq!(error["error"]["exitCode"], 1);
    assert!(error["error"]["message"]
        .as_str()
        .unwrap()
        .contains("title or body"));
}

#[test]
fn source_ensure_is_idempotent() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let first = run_json(
        &db,
        &[
            "--json",
            "source",
            "ensure",
            "--slug",
            "newsletter",
            "--name",
            "Newsletter",
        ],
    );
    assert_eq!(first["kind"], "source");
    assert_eq!(first["slug"], "newsletter");
    assert_eq!(first["created"], true);

    let second = run_json(
        &db,
        &[
            "--json",
            "source",
            "ensure",
            "--slug",
            "newsletter",
            "--name",
            "Newsletter Import",
        ],
    );
    assert_eq!(second["created"], false);
    assert_eq!(second["id"], first["id"]);
}

#[test]
fn stdout_is_data_only_stderr_carries_diagnostics() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    // Non-JSON status: the schema line is data (stdout); the path is a diagnostic (stderr).
    let out = run(&db, &["status"]);
    assert!(out.status.success());
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stdout.contains("ok schema"), "stdout: {stdout}");
    assert!(
        !stdout.contains("database:"),
        "diagnostics leaked to stdout: {stdout}"
    );
    assert!(stderr.contains("database:"), "stderr: {stderr}");
}

#[test]
fn read_commands_fail_clearly_with_no_database() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir); // never created
    let out = run(&db, &["--json", "search", "anything"]);
    assert!(!out.status.success());
    assert_eq!(out.status.code(), Some(4)); // NoDatabase exit code
    assert!(String::from_utf8_lossy(&out.stderr).contains("no brain database"));
}

#[test]
fn a_file_that_is_not_a_database_reports_no_database() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    std::fs::write(
        &db,
        "just some text, long enough to not look empty\n".repeat(100),
    )
    .unwrap();
    let out = run(&db, &["--json", "search", "anything"]);
    assert_eq!(out.status.code(), Some(4));
    let error: Value = serde_json::from_slice(&out.stderr).unwrap();
    assert_eq!(error["error"]["kind"], "no_database");
}

#[test]
fn a_reader_that_closes_the_pipe_early_is_not_an_error() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    for args in [&["--json", "contract"][..], &["status"][..]] {
        let mut child = Command::new(BIN)
            .arg("--db")
            .arg(&db)
            .args(args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        // Closed before the command can have written anything it needs to flush.
        drop(child.stdout.take());
        let out = child.wait_with_output().unwrap();
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(out.status.success(), "{args:?}: {stderr}");
        assert!(!stderr.contains("panicked"), "{stderr}");
    }
}

#[test]
fn embed_rebuild_keeps_existing_vectors_when_the_model_cannot_load() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let conn = brain_schema::open_and_migrate(&db).unwrap();
    conn.execute_batch(
        "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash)
         VALUES ('c1', 'document', 'd1', 0, 'budget', 'h1');",
    )
    .unwrap();
    brain_embed::apply_chunks(
        &conn,
        &[brain_embed::EmbeddedChunk {
            chunk_id: "c1".into(),
            content_hash: "h1".into(),
            model_id: brain_embed::MODEL_ID.into(),
            vector: vec![0.5; brain_embed::VECTOR_DIM],
        }],
    )
    .unwrap();
    // A models directory below a regular file cannot be created, so loading fails
    // before any download starts.
    let blocker = dir.path().join("file");
    std::fs::write(&blocker, "").unwrap();
    let out = Command::new(BIN)
        .arg("--db")
        .arg(&db)
        .args(["embed", "--rebuild"])
        .env("HF_HOME", blocker.join("models"))
        .env("HF_ENDPOINT", "http://127.0.0.1:9")
        .output()
        .unwrap();
    assert!(!out.status.success());
    let rows: i64 = conn
        .query_row("SELECT COUNT(*) FROM chunk_embeddings", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(rows, 1);
}
