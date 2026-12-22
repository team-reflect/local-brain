//! End-to-end stdio integration tests for `brain mcp`.

use std::collections::BTreeSet;
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

use serde_json::{json, Value};
use tempfile::TempDir;

const BIN: &str = env!("CARGO_BIN_EXE_brain");

struct McpClient {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: i64,
}

impl McpClient {
    fn spawn_with_brain(brain_root: &Path) -> Self {
        Self::spawn(
            Command::new(BIN)
                .arg("--brain")
                .arg(brain_root)
                .arg("mcp")
                .stderr(Stdio::piped()),
        )
    }

    fn spawn(command: &mut Command) -> Self {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("spawn brain mcp");
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        Self {
            child,
            stdin,
            stdout,
            next_id: 1,
        }
    }

    fn spawn_with_home_manifest(home_dir: &Path) -> Self {
        let mut child = Command::new(BIN)
            .arg("mcp")
            .env("HOME", home_dir)
            .env_remove("BRAIN_ROOT")
            .env_remove("BRAIN_DB")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn brain mcp via manifest");
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        Self {
            child,
            stdin,
            stdout,
            next_id: 1,
        }
    }

    fn notify(&mut self, method: &str, params: Value) {
        let msg = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        writeln!(self.stdin, "{msg}").unwrap();
        self.stdin.flush().unwrap();
    }

    fn request(&mut self, method: &str, params: Value) -> Value {
        let id = self.next_id;
        self.next_id += 1;
        let msg = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        writeln!(self.stdin, "{msg}").unwrap();
        self.stdin.flush().unwrap();

        let mut line = String::new();
        let n = self.stdout.read_line(&mut line).expect("read MCP response");
        assert!(n > 0, "MCP server closed stdout unexpectedly");
        let resp: Value = serde_json::from_str(line.trim()).expect("valid JSON-RPC response");
        assert_eq!(resp["jsonrpc"], "2.0");
        assert_eq!(resp["id"], id);
        resp
    }

    fn call_tool(&mut self, name: &str, arguments: Value) -> Value {
        let resp = self.request(
            "tools/call",
            json!({
                "name": name,
                "arguments": arguments,
            }),
        );
        assert!(resp.get("error").is_none(), "unexpected RPC error: {resp}");
        assert_eq!(
            resp["result"]["isError"], false,
            "tool {name} returned error: {resp}"
        );
        let text = resp["result"]["content"][0]["text"]
            .as_str()
            .expect("tool text content");
        serde_json::from_str(text).expect("tool JSON text")
    }

    /// Call a tool that must fail, returning its error text.
    fn call_tool_error(&mut self, name: &str, arguments: Value) -> String {
        let resp = self.request(
            "tools/call",
            json!({ "name": name, "arguments": arguments }),
        );
        assert_eq!(resp["result"]["isError"], true, "{name}: {resp}");
        resp["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .to_string()
    }

    fn close(mut self) {
        drop(self.stdin);
        let status = self.child.wait().expect("wait on brain mcp");
        assert!(status.success(), "brain mcp exited with {status}");
    }
}

fn assert_read_only_tools(client: &mut McpClient, brain_root: &Path, person_id: &str) {
    let reads = [
        (
            "brain_get_records",
            json!({"records": [format!("person:{person_id}")]}),
        ),
        ("brain_search", json!({"query": "Maya"})),
        ("brain_show", json!({"kind": "person", "id": person_id})),
        ("brain_today", json!({})),
        ("brain_calendar", json!({"source": "db"})),
        ("brain_brief_get", json!({})),
        ("brain_health", json!({})),
        ("brain_tasks_list", json!({"status": "all"})),
        ("brain_intro_paths", json!({"target": "Maya Chen"})),
    ];
    let excluded = [
        "brain_retrieve", // Semantic retrieval can download and prune cached models.
        "brain_tasks_add",
        "brain_tasks_update",
        "brain_tasks_complete",
        "brain_remember",
        "brain_add_relationship",
    ];

    let response = client.request("tools/list", json!({}));
    let tools = response["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), reads.len() + excluded.len());
    for name in excluded {
        let tool = tools
            .iter()
            .find(|t| t["name"] == name)
            .unwrap_or_else(|| panic!("missing MCP tool {name}"));
        assert_ne!(tool["annotations"]["readOnlyHint"], true, "{name}");
        assert_ne!(tool["annotations"]["readOnly"], true, "{name}");
    }

    // Mirror Rocket's Codex filter. Neither spelling of a destructive hint may be true.
    let allowed: BTreeSet<_> = tools
        .iter()
        .filter(|tool| {
            let annotations = &tool["annotations"];
            annotations["readOnlyHint"] == true
                && annotations["destructiveHint"] != true
                && annotations["destructive"] != true
        })
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    let expected: BTreeSet<_> = reads.iter().map(|(name, _)| *name).collect();
    assert_eq!(allowed, expected);

    // A separate SQLite connection detects commits by the stdio server.
    let observer = rusqlite::Connection::open(brain_root.join("brain.sqlite")).unwrap();
    let version = || {
        observer
            .query_row("PRAGMA data_version", [], |row| row.get::<_, i64>(0))
            .unwrap()
    };
    let before = version();
    for (name, args) in reads {
        client.call_tool(name, args);
        assert_eq!(version(), before, "{name} changed the database");
    }
}

#[test]
fn mcp_stdio_lifecycle_tools_and_resources() {
    let dir = TempDir::new().unwrap();
    let brain_root = dir.path().join("my-brain");

    // Seed a project, person, and daily brief through the CLI.
    let seed = |args: &[&str]| -> Value {
        let out = Command::new(BIN)
            .arg("--brain")
            .arg(&brain_root)
            .arg("--json")
            .args(args)
            .output()
            .expect("run brain cli");
        assert!(
            out.status.success(),
            "cli failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        serde_json::from_slice(&out.stdout).expect("cli json")
    };

    let project = seed(&["add", "project", "--name", "House Renovation"]);
    let project_id = project["id"].as_str().unwrap().to_string();
    let person = seed(&[
        "add",
        "person",
        "--full-name",
        "Maya Chen",
        "--email",
        "maya@example.com",
    ]);
    let person_id = person["id"].as_str().unwrap().to_string();
    seed(&[
        "brief",
        "set",
        "--date",
        "2026-06-20",
        "--text",
        "## Focus\nFinalize lab credentials and house lighting plan.",
    ]);

    let mut client = McpClient::spawn_with_brain(&brain_root);

    // 1. initialize + notifications/initialized + ping
    let init = client.request(
        "initialize",
        json!({
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": { "name": "test-client", "version": "0.1.0" }
        }),
    );
    assert_eq!(init["result"]["protocolVersion"], "2024-11-05");
    assert_eq!(init["result"]["serverInfo"]["name"], "local-brain");
    assert!(init["result"]["capabilities"]["tools"].is_object());
    assert!(init["result"]["capabilities"]["resources"].is_object());

    client.notify("notifications/initialized", json!({}));
    let ping = client.request("ping", json!({}));
    assert_eq!(ping["result"], json!({}));

    // 2. tools/list and read-only client access
    assert_read_only_tools(&mut client, &brain_root, &person_id);

    // 3. brain_remember -> brain_retrieve -> brain_get_records
    let mem = client.call_tool(
        "brain_remember",
        json!({
            "kind": "preference",
            "claim": "Maya prefers quiet espresso meetings on Tuesday mornings.",
            "confidence": 0.9,
            "links": [format!("person:{person_id}")]
        }),
    );
    assert_eq!(mem["kind"], "memory");
    let mem_id = mem["id"].as_str().unwrap().to_string();

    let retrieved = client.call_tool(
        "brain_retrieve",
        json!({
            "query": "quiet espresso meetings",
            "recordTypes": ["memory"]
        }),
    );
    assert_eq!(retrieved["count"], 1);
    assert_eq!(
        retrieved["hits"][0]["recordRef"],
        format!("memory:{mem_id}")
    );
    let chunk_id = retrieved["hits"][0]["chunkId"]
        .as_str()
        .unwrap()
        .to_string();

    let records = client.call_tool(
        "brain_get_records",
        json!({
            "records": [format!("memory:{mem_id}")],
            "chunkIds": [chunk_id],
            "maxCharsPerRecord": 500
        }),
    );
    assert_eq!(records["count"], 1);
    assert_eq!(records["records"][0]["found"], true);
    assert!(records["records"][0]["chunks"][0]["text"]
        .as_str()
        .unwrap()
        .contains("espresso"));

    // 4. Tasks lifecycle over MCP (task is immediately chunked and retrievable!)
    let added = client.call_tool(
        "brain_tasks_add",
        json!({
            "title": "Review pendant lighting quote",
            "description": "Compare brass vs matte black fixtures",
            "priority": 1,
            "project": "House Renovation",
            "links": [format!("person:{person_id}")]
        }),
    );
    let task_id = added["id"].as_str().unwrap().to_string();
    assert_eq!(added["projectId"], project_id);

    // Retrieve task filtered by person AND project over MCP
    let task_retrieved = client.call_tool(
        "brain_retrieve",
        json!({
            "query": "matte black fixtures",
            "person": "Maya Chen",
            "project": "House Renovation",
            "maxPerRecord": 1
        }),
    );
    assert_eq!(task_retrieved["count"], 1);
    assert_eq!(
        task_retrieved["hits"][0]["recordRef"],
        format!("task:{task_id}")
    );

    // brain_show resolves person and project by name
    let shown_person =
        client.call_tool("brain_show", json!({ "kind": "person", "id": "maya chen" }));
    assert_eq!(shown_person["id"], person_id);
    let shown_project = client.call_tool(
        "brain_show",
        json!({ "kind": "project", "id": "House Renovation" }),
    );
    assert_eq!(shown_project["id"], project_id);

    // brain_calendar returns upcoming events chronologically
    let event_json = json!({
        "details": { "subtype": "appointment", "venueName": "Lighting Showroom" },
        "booking": { "confirmationReference": "SHOW-42" }
    })
    .to_string();
    let cal_event = seed(&[
        "add",
        "interaction",
        "--kind",
        "event",
        "--title",
        "Lighting showroom visit",
        "--occurred-at",
        "2026-12-05T15:00:00Z",
        "--location",
        "Austin Design District",
        "--event-json",
        &event_json,
        "--text",
        "Showroom appointment for brass pendant review.",
    ]);
    let cal_event_id = cal_event["id"].as_str().unwrap().to_string();
    let calendar = client.call_tool(
        "brain_calendar",
        json!({
            "after": "2026-12-01",
            "before": "2026-12-15",
            "query": "showroom"
        }),
    );
    assert_eq!(calendar["count"], 1);
    assert_eq!(calendar["events"][0]["id"], cal_event_id);
    assert_eq!(calendar["events"][0]["confirmationCode"], "SHOW-42");

    let listed = client.call_tool("brain_tasks_list", json!({ "project": "House Renovation" }));
    assert_eq!(listed["count"], 1);
    assert_eq!(listed["tasks"][0]["title"], "Review pendant lighting quote");
    assert_eq!(listed["tasks"][0]["people"][0]["name"], "Maya Chen");

    client.call_tool(
        "brain_tasks_update",
        json!({ "id": task_id, "status": "waiting" }),
    );
    let shown_task = client.call_tool("brain_show", json!({ "kind": "task", "id": task_id }));
    assert_eq!(shown_task["status"], "waiting");

    let completed = client.call_tool("brain_tasks_complete", json!({ "id": task_id }));
    assert_eq!(completed["status"], "done");

    // 5. brain_search (exact person name outranks daily note even with stale recency), brain_today, brain_brief_get, brain_health
    let stale_person = seed(&["add", "person", "--full-name", "Vince Garcia"]);
    let stale_person_id = stale_person["id"].as_str().unwrap().to_string();
    {
        let conn = rusqlite::Connection::open(brain_root.join("brain.sqlite")).unwrap();
        conn.execute(
            "UPDATE people SET last_interaction_at = '2025-01-01T00:00:00Z', updated_at = '2025-01-01T00:00:00Z'
             WHERE id = ?1",
            rusqlite::params![stale_person_id],
        )
        .unwrap();
    }
    seed(&[
        "add",
        "document",
        "--title",
        "Daily note mentioning Vince Garcia",
        "--text",
        "Vince Garcia Vince Garcia caught up on project status.",
    ]);
    let searched_vince = client.call_tool("brain_search", json!({ "query": "Vince Garcia" }));
    assert!(searched_vince["count"].as_u64().unwrap() >= 2);
    assert_eq!(searched_vince["results"][0]["kind"], "person");
    assert_eq!(searched_vince["results"][0]["id"], stale_person_id);
    assert!(searched_vince["results"][0]["score"].as_f64().unwrap() >= 0.96);

    seed(&[
        "add",
        "document",
        "--title",
        "Daily note mentioning Maya Chen",
        "--text",
        "Maya Chen Maya Chen caught up on project status.",
    ]);
    let searched = client.call_tool("brain_search", json!({ "query": "Maya Chen" }));
    assert!(searched["count"].as_u64().unwrap() >= 2);
    assert_eq!(searched["results"][0]["kind"], "person");
    assert_eq!(searched["results"][0]["id"], person_id);

    let today = client.call_tool("brain_today", json!({}));
    assert_eq!(
        today["latestDailyBrief"]["title"],
        "Daily brief - 2026-06-20"
    );
    assert!(today["health"]["unembeddedChunks"].is_number());

    let brief = client.call_tool("brain_brief_get", json!({ "date": "2026-06-20" }));
    assert_eq!(brief["found"], true);
    assert!(brief["content"]
        .as_str()
        .unwrap()
        .contains("house lighting"));

    let health = client.call_tool("brain_health", json!({}));
    assert!(health["dbBytes"].as_u64().unwrap() > 0);
    assert!(health["embeddings"]["totalChunks"].as_u64().unwrap() >= 2);

    // 5b. brain_add_relationship + brain_intro_paths over MCP
    seed(&[
        "self",
        "set",
        "--full-name",
        "Alex Self",
        "--email",
        "alex@example.com",
    ]);
    let target_person = seed(&[
        "add",
        "person",
        "--full-name",
        "Sarah Lin",
        "--email",
        "sarah@example.com",
    ]);
    let target_person_id = target_person["id"].as_str().unwrap().to_string();

    let rel_self = client.call_tool(
        "brain_add_relationship",
        json!({
            "from": "self",
            "to": "Maya Chen",
            "kind": "close_friend",
            "notes": "Known for years"
        }),
    );
    assert_eq!(rel_self["created"], true);
    assert_eq!(rel_self["effectiveStrength"], 5);

    let rel_maya = client.call_tool(
        "brain_add_relationship",
        json!({
            "from": "Maya Chen",
            "to": "Sarah Lin",
            "kind": "cofounder",
            "strength": 5
        }),
    );
    assert_eq!(rel_maya["created"], true);

    let intros = client.call_tool(
        "brain_intro_paths",
        json!({
            "target": "Sarah Lin",
            "maxHops": 2,
            "limit": 5
        }),
    );
    assert_eq!(intros["target"]["id"], target_person_id);
    assert_eq!(intros["count"], 1);
    assert_eq!(intros["paths"][0]["connectors"][0]["id"], person_id);
    assert_eq!(intros["paths"][0]["overallScore"], 77);

    // 6. resources/list & resources/read
    let res_list = client.request("resources/list", json!({}));
    let uris: Vec<&str> = res_list["result"]["resources"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["uri"].as_str().unwrap())
        .collect();
    assert_eq!(
        uris,
        vec!["brain://today", "brain://projects", "brain://health"]
    );

    for uri in ["brain://today", "brain://projects", "brain://health"] {
        let res = client.request("resources/read", json!({ "uri": uri }));
        assert!(res.get("error").is_none(), "resource {uri} failed: {res}");
        let text = res["result"]["contents"][0]["text"].as_str().unwrap();
        let parsed: Value = serde_json::from_str(text).unwrap();
        assert!(parsed.is_object(), "resource {uri} must return JSON object");
    }

    client.close();
}

#[test]
fn mcp_resolves_active_brain_from_brains_json_manifest() {
    let dir = TempDir::new().unwrap();
    let home_dir = dir.path().join("home");
    let inactive_brain = dir.path().join("inactive-brain");
    let active_brain = dir.path().join("active-brain");
    std::fs::create_dir_all(home_dir.join(".agents/skills/brain")).unwrap();
    std::fs::create_dir_all(&inactive_brain).unwrap();
    std::fs::create_dir_all(&active_brain).unwrap();

    let manifest = json!({
        "version": 1,
        "updatedAtMs": 1700000000000_u64,
        "brains": [
            {
                "rootPath": inactive_brain.display().to_string(),
                "isActive": false
            },
            {
                "rootPath": active_brain.display().to_string(),
                "isActive": true
            }
        ]
    });
    std::fs::write(
        home_dir.join(".agents/skills/brain/brains.json"),
        serde_json::to_string_pretty(&manifest).unwrap(),
    )
    .unwrap();

    let mut client = McpClient::spawn_with_home_manifest(&home_dir);
    let init = client.request("initialize", json!({ "protocolVersion": "2024-11-05" }));
    assert_eq!(init["result"]["serverInfo"]["name"], "local-brain");
    let health = client.call_tool("brain_health", json!({}));
    assert!(health["dbBytes"].as_u64().unwrap() > 0);
    client.close();

    assert!(active_brain.join("brain.sqlite").is_file());
    assert!(!inactive_brain.join("brain.sqlite").is_file());
}

#[test]
fn tool_arguments_of_the_wrong_type_are_errors() {
    let dir = TempDir::new().unwrap();
    let mut client = McpClient::spawn_with_brain(&dir.path().join("brain"));

    for (tool, arguments, name) in [
        (
            "brain_tasks_add",
            json!({"title": "T", "priority": "1"}),
            "priority",
        ),
        (
            "brain_tasks_add",
            json!({"title": "T", "priority": 1.5}),
            "priority",
        ),
        (
            "brain_tasks_add",
            json!({"title": "T", "dueAt": 20260601}),
            "dueAt",
        ),
        (
            "brain_tasks_add",
            json!({"title": "T", "due_at": "2026-06-01"}),
            "due_at",
        ),
        (
            "brain_remember",
            json!({"claim": "c", "confidence": "0.4"}),
            "confidence",
        ),
        ("brain_tasks_list", json!({"limit": "5"}), "limit"),
        ("brain_tasks_list", json!({"limit": -5}), "limit"),
        (
            "brain_tasks_list",
            json!("{\"status\":\"done\"}"),
            "arguments",
        ),
        (
            "brain_retrieve",
            json!({"query": "x", "lexicalOnly": "yes"}),
            "lexicalOnly",
        ),
        (
            "brain_retrieve",
            json!({"query": "x", "after": "yesterday"}),
            "after",
        ),
        (
            "brain_calendar",
            json!({"source": "db", "before": "soon"}),
            "before",
        ),
    ] {
        let message = client.call_tool_error(tool, arguments.clone());
        assert!(
            message.contains(&format!("'{name}'")),
            "{arguments}: {message}"
        );
    }
    let listed = client.call_tool("brain_tasks_list", json!({"status": "all"}));
    assert_eq!(listed["count"], 0, "a rejected call must not write");

    // Null means absent, whole floats are integers, and reads ignore extra names.
    client.call_tool(
        "brain_tasks_add",
        json!({"title": "T", "priority": 2.0, "dueAt": null, "note": null}),
    );
    client.call_tool("brain_tasks_add", json!({"title": "U"}));
    let listed = client.call_tool("brain_tasks_list", json!({"limit": 1.0, "extra": true}));
    assert_eq!(listed["count"], 1);
    let listed = client.call_tool("brain_tasks_list", Value::Null);
    assert_eq!(listed["count"], 2);
    assert!(listed["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .any(|task| task["title"] == "T" && task["priority"] == 2));
    client.close();
}

#[test]
fn stale_days_never_returns_closed_tasks() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("brain");
    let mut client = McpClient::spawn_with_brain(&root);
    client.call_tool("brain_tasks_add", json!({"title": "Open"}));
    client.call_tool(
        "brain_tasks_add",
        json!({"title": "Done", "status": "done"}),
    );
    rusqlite::Connection::open(root.join("brain.sqlite"))
        .unwrap()
        .execute(
            "UPDATE tasks SET updated_at = '2020-01-01T00:00:00.000Z'",
            [],
        )
        .unwrap();
    let listed = client.call_tool(
        "brain_tasks_list",
        json!({"status": "all", "staleDays": 30}),
    );
    assert_eq!(listed["count"], 1);
    assert_eq!(listed["tasks"][0]["title"], "Open");
    client.close();
}

#[test]
fn a_line_that_is_not_utf8_gets_a_parse_error_and_serving_continues() {
    let dir = TempDir::new().unwrap();
    let mut client = McpClient::spawn_with_brain(&dir.path().join("brain"));
    client.stdin.write_all(b"{\"id\": \"\xff\xfe\"}\n").unwrap();
    let mut line = String::new();
    client.stdout.read_line(&mut line).unwrap();
    let response: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(response["error"]["code"], -32700);
    assert_eq!(client.request("ping", json!({}))["result"], json!({}));
    client.close();
}

#[test]
fn initialize_answers_with_a_version_the_server_implements() {
    let dir = TempDir::new().unwrap();
    let mut client = McpClient::spawn_with_brain(&dir.path().join("brain"));
    for (requested, answered) in [
        (json!("2025-06-18"), "2025-06-18"),
        (json!("2025-11-25"), "2025-11-25"),
        // Requires batches, which the server rejects.
        (json!("2025-03-26"), "2024-11-05"),
        (json!("1999-01-01"), "2024-11-05"),
        (json!("2999-01-01"), "2025-11-25"),
        (Value::Null, "2024-11-05"),
    ] {
        let response = client.request("initialize", json!({"protocolVersion": requested}));
        assert_eq!(
            response["result"]["protocolVersion"], answered,
            "{requested}"
        );
    }
    client.close();
}

#[test]
fn a_failed_model_load_is_not_retried_on_every_search() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("brain");
    std::fs::create_dir_all(&root).unwrap();
    {
        let conn = brain_schema::open_and_migrate(&root.join("brain.sqlite")).unwrap();
        conn.execute_batch(
            "INSERT INTO documents (id, title) VALUES ('d1', 'Budget');
             INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash)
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
    }
    // A models directory below a regular file cannot be created, so loading fails
    // before any download starts.
    let blocker = dir.path().join("file");
    std::fs::write(&blocker, "").unwrap();
    let stderr_path = dir.path().join("stderr");
    let mut client = McpClient::spawn(
        Command::new(BIN)
            .arg("--brain")
            .arg(&root)
            .arg("mcp")
            .env("HF_HOME", blocker.join("models"))
            .env("HF_ENDPOINT", "http://127.0.0.1:9")
            .stderr(std::fs::File::create(&stderr_path).unwrap()),
    );
    for _ in 0..3 {
        let found = client.call_tool("brain_retrieve", json!({"query": "budget"}));
        assert_eq!(found["mode"], "lexical");
        assert_eq!(found["count"], 1);
    }
    client.close();
    let stderr = std::fs::read_to_string(&stderr_path).unwrap();
    assert_eq!(stderr.matches("lexical").count(), 1, "{stderr}");
}
