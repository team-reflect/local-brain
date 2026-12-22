use crate::common::*;

#[test]
fn add_task_with_assignee_creates_role_row_and_json_includes_assignee_count() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let person = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Dana Scully",
            "--email",
            "dana@example.com",
        ],
    );
    let person_id = person["id"].as_str().unwrap();

    let task = run_json(
        &db,
        &[
            "--json",
            "add",
            "task",
            "--title",
            "Send the deck",
            "--assignee",
            person_id,
        ],
    );
    assert_eq!(task["kind"], "task");
    assert_eq!(task["assigneeCount"], 1);
    let task_id = task["id"].as_str().unwrap();

    let conn = Connection::open(&db).unwrap();
    let (role, linked_person_id): (String, String) = conn
        .query_row(
            "SELECT role, person_id FROM task_people WHERE task_id = ?1",
            [task_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(role, "assignee");
    assert_eq!(linked_person_id, person_id);
}

#[test]
fn add_task_assignee_and_person_link_same_person_yields_one_assignee_row() {
    // --link person:X and --assignee X for the same person must not create two
    // task_people rows. The assignee row (role='assignee') wins.
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let person = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Dana Scully",
            "--email",
            "dana@example.com",
        ],
    );
    let person_id = person["id"].as_str().unwrap();
    let link_arg = format!("person:{person_id}");

    let task = run_json(
        &db,
        &[
            "--json",
            "add",
            "task",
            "--title",
            "Send the deck",
            "--link",
            &link_arg,
            "--assignee",
            person_id,
        ],
    );
    assert_eq!(task["assigneeCount"], 1);
    let task_id = task["id"].as_str().unwrap();

    let conn = Connection::open(&db).unwrap();
    let row_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM task_people WHERE task_id = ?1",
            [task_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(row_count, 1, "expected exactly one task_people row");

    let role: String = conn
        .query_row(
            "SELECT role FROM task_people WHERE task_id = ?1",
            [task_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(role, "assignee");
}

#[test]
fn add_task_duplicate_person_and_organization_links_are_idempotent() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let person = run_json(&db, &["--json", "add", "person", "--full-name", "Ada"]);
    let organization = run_json(&db, &["--json", "add", "organization", "--name", "Acme"]);
    let person_link = format!("person:{}", person["id"].as_str().unwrap());
    let organization_link = format!("organization:{}", organization["id"].as_str().unwrap());

    let task = run_json(
        &db,
        &[
            "--json",
            "add",
            "task",
            "--title",
            "Send the deck",
            "--link",
            &person_link,
            "--link",
            &person_link,
            "--link",
            &organization_link,
            "--link",
            &organization_link,
        ],
    );

    let conn = Connection::open(&db).unwrap();
    let task_id = task["id"].as_str().unwrap();
    for table in ["task_people", "task_organizations"] {
        let count: i64 = conn
            .query_row(
                &format!("SELECT COUNT(*) FROM {table} WHERE task_id = ?1"),
                [task_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 1, "repeated links must produce one {table} row");
    }
}

#[test]
fn add_task_duplicate_assignee_flag_succeeds_and_inserts_once() {
    // Passing --assignee <id> twice must not fail with a UNIQUE constraint
    // violation; it should succeed and produce exactly one task_people row.
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let person = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Dana Scully",
            "--email",
            "dana@example.com",
        ],
    );
    let person_id = person["id"].as_str().unwrap();

    let task = run_json(
        &db,
        &[
            "--json",
            "add",
            "task",
            "--title",
            "Send the deck",
            "--assignee",
            person_id,
            "--assignee",
            person_id, // duplicate flag
        ],
    );
    assert_eq!(task["kind"], "task");
    assert_eq!(task["assigneeCount"], 1);
    let task_id = task["id"].as_str().unwrap();

    let conn = Connection::open(&db).unwrap();
    let row_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM task_people WHERE task_id = ?1",
            [task_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(row_count, 1, "expected exactly one task_people row");

    let role: String = conn
        .query_row(
            "SELECT role FROM task_people WHERE task_id = ?1",
            [task_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(role, "assignee");
}

#[test]
fn plan_day_json_includes_assignees() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let person = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Dana Scully",
            "--email",
            "dana@example.com",
        ],
    );
    let person_id = person["id"].as_str().unwrap();

    run_json(
        &db,
        &[
            "--json",
            "add",
            "task",
            "--title",
            "Send the deck",
            "--assignee",
            person_id,
        ],
    );

    let plan = run_json(&db, &["--json", "tasks", "plan-day"]);
    let tasks = plan["tasks"].as_array().unwrap();
    assert_eq!(tasks.len(), 1);
    let assignees = tasks[0]["assignees"].as_array().unwrap();
    assert_eq!(assignees.len(), 1);
    assert_eq!(assignees[0]["name"], "Dana Scully");
    assert_eq!(assignees[0]["id"], person_id);
}

#[test]
fn today_json_includes_assignees() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let person = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Robin Spencer",
            "--email",
            "robin@example.com",
        ],
    );
    let person_id = person["id"].as_str().unwrap();

    run_json(
        &db,
        &[
            "--json",
            "add",
            "task",
            "--title",
            "Review the proposal",
            "--assignee",
            person_id,
        ],
    );

    let today = run_json(&db, &["--json", "today"]);
    // Collect all tasks from all buckets
    let open = today["tasks"]["open"].as_array().unwrap();
    let task = open
        .iter()
        .find(|t| t["title"] == "Review the proposal")
        .unwrap();
    let assignees = task["assignees"].as_array().unwrap();
    assert_eq!(assignees.len(), 1);
    assert_eq!(assignees[0]["name"], "Robin Spencer");
}

#[test]
fn today_relationship_context_ignores_cancelled_tasks() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let person = run_json(
        &db,
        &[
            "--json",
            "add",
            "person",
            "--full-name",
            "Casey Drift",
            "--email",
            "casey@example.com",
        ],
    );
    let person_id = person["id"].as_str().unwrap();

    run_json(
        &db,
        &[
            "--json",
            "add",
            "task",
            "--title",
            "No longer relevant",
            "--status",
            "cancelled",
            "--assignee",
            person_id,
        ],
    );

    let today = run_json(&db, &["--json", "today"]);
    assert!(!today["relationshipContext"]
        .as_array()
        .unwrap()
        .iter()
        .any(|context| context["name"] == "Casey Drift"));
}

#[test]
fn plan_day_buckets_overdue_first() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    run_json(
        &db,
        &[
            "--json",
            "add",
            "task",
            "--title",
            "Overdue",
            "--due-at",
            "2000-01-01",
        ],
    );
    let plan = run_json(&db, &["--json", "tasks", "plan-day"]);
    let tasks = plan["tasks"].as_array().unwrap();
    assert_eq!(tasks[0]["bucket"], "overdue");
    assert_eq!(tasks[0]["title"], "Overdue");
}

#[test]
fn show_task_returns_camelcase_fields() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let task = run_json(&db, &["--json", "add", "task", "--title", "Ship it"]);
    let id = task["id"].as_str().unwrap();
    let shown = run_json(&db, &["--json", "show", "task", id]);
    assert_eq!(shown["title"], "Ship it");
    assert_eq!(shown["id"], id);
}

#[test]
fn add_task_links_to_origin_interaction_and_project() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let interaction = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "meeting",
            "--title",
            "Transcript",
            "--text",
            "Discussed a follow-up task.",
        ],
    );
    let project = run_json(
        &db,
        &["--json", "add", "project", "--name", "Transcript Follow-up"],
    );
    let interaction_link = format!("interaction:{}", interaction["id"].as_str().unwrap());
    let interaction_evidence = format!("{}#0", interaction_link);
    let project_link = format!("project:{}", project["id"].as_str().unwrap());
    let task = run_json(
        &db,
        &[
            "--json",
            "add",
            "task",
            "--title",
            "Do the follow-up",
            "--link",
            &interaction_link,
            "--link",
            &project_link,
            "--evidence",
            &interaction_evidence,
        ],
    );
    assert_eq!(task["evidence"], 1);
    let task_id = task["id"].as_str().unwrap();
    let conn = Connection::open(&db).unwrap();
    let (project_id, origin_interaction_id): (String, String) = conn
        .query_row(
            "SELECT project_id, origin_interaction_id FROM tasks WHERE id = ?1",
            [task_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(project_id, project["id"].as_str().unwrap());
    assert_eq!(origin_interaction_id, interaction["id"].as_str().unwrap());

    let task_interactions: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM task_interactions WHERE task_id = ?1 AND interaction_id = ?2",
            (task_id, interaction["id"].as_str().unwrap()),
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(task_interactions, 1);
    let evidence_refs: i64 = conn
        .query_row(
            "SELECT COUNT(*)
             FROM evidence_refs er
             JOIN content_chunks cc ON cc.id = er.chunk_id
             WHERE er.subject_type = 'task'
               AND er.subject_id = ?1
               AND cc.record_type = 'interaction'
               AND cc.record_id = ?2
               AND cc.chunk_index = 0",
            (task_id, interaction["id"].as_str().unwrap()),
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(evidence_refs, 1);
}

#[test]
fn tasks_update_changes_fields_and_bumps_updated_at() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let interaction = seeded_interaction(
        &db,
        "Janine can get an Asset in Motion quote after receiving luggage details.",
    );
    let interaction_id = interaction["id"].as_str().unwrap();
    let task = run_json(
        &db,
        &[
            "--json",
            "add",
            "task",
            "--title",
            "Coordinate luggage plan",
        ],
    );
    let task_id = task["id"].as_str().unwrap();
    let conn = Connection::open(&db).unwrap();
    conn.execute(
        "UPDATE tasks SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?1",
        [task_id],
    )
    .unwrap();
    drop(conn);

    let evidence = format!("interaction:{interaction_id}#0");
    let updated = run_json(
        &db,
        &[
            "--json",
            "tasks",
            "update",
            task_id,
            "--title",
            "Confirm Asset in Motion luggage quote and transfer plan with Janine",
            "--description",
            "Waiting for Janine to confirm the quote after Alex sent luggage details.",
            "--status",
            "waiting",
            "--evidence",
            &evidence,
        ],
    );
    assert_eq!(updated["kind"], "task");
    assert_eq!(updated["id"], task_id);
    assert_eq!(updated["evidence"], 1);

    let conn = Connection::open(&db).unwrap();
    let (title, description, status, updated_at): (String, String, String, String) = conn
        .query_row(
            "SELECT title, description, status, updated_at FROM tasks WHERE id = ?1",
            [task_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(
        title,
        "Confirm Asset in Motion luggage quote and transfer plan with Janine"
    );
    assert_eq!(
        description,
        "Waiting for Janine to confirm the quote after Alex sent luggage details."
    );
    assert_eq!(status, "waiting");
    assert_ne!(updated_at, "2000-01-01T00:00:00.000Z");
}

#[test]
fn tasks_update_links_interaction_project_and_evidence() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let interaction = seeded_interaction(&db, "Alex sent the four suitcase details to Janine.");
    let interaction_id = interaction["id"].as_str().unwrap();
    let project = run_json(&db, &["--json", "add", "project", "--name", "SA Travel"]);
    let project_id = project["id"].as_str().unwrap();
    let task = run_json(&db, &["--json", "add", "task", "--title", "Plan luggage"]);
    let task_id = task["id"].as_str().unwrap();
    let interaction_link = format!("interaction:{interaction_id}");
    let project_link = format!("project:{project_id}");
    let evidence = format!("{interaction_link}~\"four suitcase details\"");

    let updated = run_json(
        &db,
        &[
            "--json",
            "tasks",
            "update",
            task_id,
            "--link",
            &interaction_link,
            "--link",
            &project_link,
            "--evidence",
            &evidence,
        ],
    );
    assert_eq!(updated["links"], 2);
    assert_eq!(updated["evidence"], 1);

    let conn = Connection::open(&db).unwrap();
    let (stored_project_id, origin_interaction_id): (String, String) = conn
        .query_row(
            "SELECT project_id, origin_interaction_id FROM tasks WHERE id = ?1",
            [task_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(stored_project_id, project_id);
    assert_eq!(origin_interaction_id, interaction_id);
    let task_interactions: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM task_interactions WHERE task_id = ?1 AND interaction_id = ?2",
            (task_id, interaction_id),
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(task_interactions, 1);
    let evidence_refs: i64 = conn
        .query_row(
            "SELECT COUNT(*)
             FROM evidence_refs er
             JOIN content_chunks cc ON cc.id = er.chunk_id
             WHERE er.subject_type = 'task'
               AND er.subject_id = ?1
               AND cc.record_type = 'interaction'
               AND cc.record_id = ?2",
            (task_id, interaction_id),
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(evidence_refs, 1);
}

#[test]
fn tasks_complete_sets_done_completed_at_and_evidence() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let interaction = seeded_interaction(&db, "Janine confirmed that the transfer was handled.");
    let interaction_id = interaction["id"].as_str().unwrap();
    let task = run_json(
        &db,
        &["--json", "add", "task", "--title", "Confirm transfer"],
    );
    let task_id = task["id"].as_str().unwrap();
    let evidence = format!("interaction:{interaction_id}~\"transfer was handled\"");

    let completed = run_json(
        &db,
        &[
            "--json",
            "tasks",
            "complete",
            task_id,
            "--evidence",
            &evidence,
        ],
    );
    assert_eq!(completed["status"], "done");
    assert_eq!(completed["evidence"], 1);

    let conn = Connection::open(&db).unwrap();
    let (status, completed_at): (String, Option<String>) = conn
        .query_row(
            "SELECT status, completed_at FROM tasks WHERE id = ?1",
            [task_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(status, "done");
    assert!(completed_at.is_some());
    let evidence_refs: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM evidence_refs WHERE subject_type = 'task' AND subject_id = ?1",
            [task_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(evidence_refs, 1);
}

#[test]
fn tasks_update_status_done_stamps_completed_at_and_non_done_clears_it() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let done_interaction = seeded_interaction(&db, "Janine confirmed the plan is done.");
    let waiting_interaction = seeded_interaction(&db, "Janine reopened the quote wait.");
    let done_evidence = format!(
        "interaction:{}~\"plan is done\"",
        done_interaction["id"].as_str().unwrap()
    );
    let waiting_evidence = format!(
        "interaction:{}~\"quote wait\"",
        waiting_interaction["id"].as_str().unwrap()
    );
    let task = run_json(&db, &["--json", "add", "task", "--title", "Confirm quote"]);
    let task_id = task["id"].as_str().unwrap();

    run_json(
        &db,
        &[
            "--json",
            "tasks",
            "update",
            task_id,
            "--status",
            "done",
            "--evidence",
            &done_evidence,
        ],
    );
    let conn = Connection::open(&db).unwrap();
    let completed_at: Option<String> = conn
        .query_row(
            "SELECT completed_at FROM tasks WHERE id = ?1",
            [task_id],
            |row| row.get(0),
        )
        .unwrap();
    assert!(completed_at.is_some());
    drop(conn);

    run_json(
        &db,
        &[
            "--json",
            "tasks",
            "update",
            task_id,
            "--status",
            "waiting",
            "--evidence",
            &waiting_evidence,
        ],
    );
    let conn = Connection::open(&db).unwrap();
    let completed_at: Option<String> = conn
        .query_row(
            "SELECT completed_at FROM tasks WHERE id = ?1",
            [task_id],
            |row| row.get(0),
        )
        .unwrap();
    assert!(completed_at.is_none());
}

#[test]
fn add_task_accepts_the_canonical_lifecycle_and_rejects_scheduled_as_a_status() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);

    for status in [
        "open",
        "in_progress",
        "waiting",
        "blocked",
        "done",
        "cancelled",
    ] {
        let created = run_json(
            &db,
            &[
                "--json", "add", "task", "--title", status, "--status", status,
            ],
        );
        let id = created["id"].as_str().unwrap();
        let conn = Connection::open(&db).unwrap();
        let stored: String = conn
            .query_row("SELECT status FROM tasks WHERE id = ?1", [id], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(stored, status);
    }

    let rejected = run(
        &db,
        &[
            "--json",
            "add",
            "task",
            "--title",
            "Legacy",
            "--status",
            "scheduled",
        ],
    );
    assert!(!rejected.status.success());
    assert!(String::from_utf8_lossy(&rejected.stderr).contains("invalid task status"));
}

#[test]
fn tasks_update_rolls_back_when_quote_evidence_is_missing() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let interaction = seeded_interaction(&db, "The source contains only an available quote.");
    let interaction_id = interaction["id"].as_str().unwrap();
    let task = run_json(&db, &["--json", "add", "task", "--title", "Check quote"]);
    let task_id = task["id"].as_str().unwrap();
    let evidence = format!("interaction:{interaction_id}~\"missing phrase\"");

    let out = run(
        &db,
        &[
            "--json",
            "tasks",
            "update",
            task_id,
            "--status",
            "waiting",
            "--evidence",
            &evidence,
        ],
    );
    assert!(!out.status.success());
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stderr.contains("could not find a interaction"),
        "stderr should mention missing quote evidence: {stderr}"
    );

    let conn = Connection::open(&db).unwrap();
    let status: String = conn
        .query_row("SELECT status FROM tasks WHERE id = ?1", [task_id], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(status, "open");
}

#[test]
fn remember_can_cite_source_interaction_chunk() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let interaction = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "meeting",
            "--title",
            "Transcript",
            "--text",
            "Alex prefers transcript-backed memories.",
        ],
    );
    let interaction_link = format!("interaction:{}", interaction["id"].as_str().unwrap());
    let interaction_evidence = format!("{}#0", interaction_link);

    let memory = run_json(
        &db,
        &[
            "--json",
            "remember",
            "--kind",
            "preference",
            "--claim",
            "Alex prefers transcript-backed memories.",
            "--link",
            &interaction_link,
            "--evidence",
            &interaction_evidence,
        ],
    );

    assert_eq!(memory["links"], 1);
    assert_eq!(memory["evidence"], 1);
    let conn = Connection::open(&db).unwrap();
    let evidence_refs: i64 = conn
        .query_row(
            "SELECT COUNT(*)
             FROM evidence_refs er
             JOIN content_chunks cc ON cc.id = er.chunk_id
             WHERE er.subject_type = 'memory'
               AND er.subject_id = ?1
               AND cc.record_type = 'interaction'
               AND cc.record_id = ?2
               AND cc.chunk_index = 0",
            (
                memory["id"].as_str().unwrap(),
                interaction["id"].as_str().unwrap(),
            ),
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(evidence_refs, 1);
}

#[test]
fn today_and_changes_emit_valid_json() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    run_json(
        &db,
        &[
            "--json",
            "self",
            "set",
            "--full-name",
            "Alex MacCaw",
            "--preferred-name",
            "Alex",
        ],
    );
    run_json(
        &db,
        &[
            "--json",
            "add",
            "project",
            "--name",
            "Picardo Launch",
            "--kind",
            "work",
            "--summary",
            "Launch readiness and credentialing.",
            "--target-date",
            "2026-07-01",
        ],
    );
    let task = run_json(&db, &["--json", "add", "task", "--title", "A task"]);
    let task_id = task["id"].as_str().unwrap();
    Connection::open(&db)
        .unwrap()
        .execute(
            "UPDATE tasks SET updated_at = '2999-01-01T00:00:00.000Z' WHERE id = ?1",
            [task_id],
        )
        .unwrap();
    run_json(
        &db,
        &[
            "--json",
            "add",
            "task",
            "--title",
            "Waiting task",
            "--status",
            "waiting",
        ],
    );
    run_json(
        &db,
        &[
            "--json", "source", "ensure", "--slug", "gmail", "--name", "Gmail",
        ],
    );
    let email = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Gmail: Partner launch update",
            "--summary",
            "Maya sent launch timing and credential readiness updates.",
            "--text",
            "Maya says the launch window is Thursday, credentials are ready, and Alex should review the revised onboarding note before the check-in.",
            "--occurred-at",
            "2026-06-21T18:00:00Z",
            "--source",
            "gmail",
            "--external-id",
            "thr-1",
            "--participant",
            "from:Maya Chen <maya@example.com>",
        ],
    );
    let email_id = email["id"].as_str().unwrap();

    let today = run_json(&db, &["--json", "today"]);
    assert_eq!(today["userName"], "Alex");
    assert!(today["generatedAt"].as_str().unwrap().ends_with('Z'));
    let launch_project = today["activeProjects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|project| project["name"] == "Picardo Launch")
        .expect("expected active project context");
    assert_eq!(launch_project["status"], "active");
    assert_eq!(launch_project["kind"], "work");
    assert_eq!(
        launch_project["summary"],
        "Launch readiness and credentialing."
    );
    assert_eq!(launch_project["targetDate"], "2026-07-01");
    assert!(today["counts"]["openTasks"].as_i64().unwrap() >= 1);
    assert_eq!(today["counts"]["waitingItems"].as_i64().unwrap(), 1);
    assert!(today["waitingItems"]
        .as_array()
        .unwrap()
        .iter()
        .any(|task| task["title"] == "Waiting task"));
    assert!(!today["recentChanges"]
        .as_array()
        .unwrap()
        .iter()
        .any(|change| change["id"] == task_id));
    let email_context = today["recentInteractions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|interaction| interaction["id"] == email_id)
        .expect("expected imported email in recentInteractions");
    assert_eq!(email_context["source"]["slug"], "gmail");
    assert!(email_context["excerpt"]
        .as_str()
        .unwrap()
        .contains("credentials are ready"));
    assert!(email_context["participants"]
        .as_array()
        .unwrap()
        .iter()
        .any(|participant| participant["name"] == "Maya Chen"));
    let changes = run_json(
        &db,
        &["--json", "changes", "--since", "2000-01-01T00:00:00Z"],
    );
    assert!(changes["changes"]
        .as_array()
        .unwrap()
        .iter()
        .any(|c| c["title"] == "A task"));
}

#[test]
fn remember_evidence_by_quote_resolves_chunk() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let interaction = run_json(
        &db,
        &[
            "--json",
            "add",
            "interaction",
            "--kind",
            "note",
            "--title",
            "T",
            "--text",
            "intro line. the Powder Bathroom sink decision and lead times.",
        ],
    );
    let iid = interaction["id"].as_str().unwrap();
    let link = format!("interaction:{iid}");
    let good = format!("interaction:{iid}~Powder Bathroom sink");
    let memory = run_json(
        &db,
        &[
            "--json",
            "remember",
            "--kind",
            "fact",
            "--claim",
            "Order the sink soon",
            "--link",
            &link,
            "--evidence",
            &good,
        ],
    );
    assert_eq!(memory["kind"], "memory");
    assert_eq!(memory["evidence"], 1);

    let bad = format!("interaction:{iid}~a phrase that is not present");
    let out = run(
        &db,
        &[
            "--json",
            "remember",
            "--kind",
            "fact",
            "--claim",
            "x",
            "--link",
            &link,
            "--evidence",
            &bad,
        ],
    );
    assert!(!out.status.success(), "an unmatched quote must error");
}

#[test]
fn remember_rejects_blank_claim_and_is_immediately_retrievable() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);

    let blank = run(&db, &["--json", "remember", "--claim", "   \t\n  "]);
    assert!(
        !blank.status.success(),
        "blank memory claim must be rejected"
    );

    let created = run_json(
        &db,
        &[
            "--json",
            "remember",
            "--kind",
            "preference",
            "--claim",
            "Prefers quartz countertop samples before Friday.",
        ],
    );
    let memory_id = created["id"].as_str().unwrap();

    let retrieved = run_json(
        &db,
        &[
            "--json",
            "retrieve",
            "quartz countertop",
            "--record-type",
            "memory",
            "--lexical-only",
        ],
    );
    let hits = retrieved["hits"].as_array().unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["recordType"], "memory");
    assert_eq!(hits[0]["recordId"], memory_id);
}

#[test]
fn add_task_normalizes_fields_like_update() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let blank = run(&db, &["--json", "add", "task", "--title", "  "]);
    assert!(!blank.status.success());
    assert!(String::from_utf8_lossy(&blank.stderr).contains("title cannot be blank"));

    run_json(
        &db,
        &[
            "--json",
            "add",
            "task",
            "--title",
            "  Send   deck ",
            "--due-at",
            "",
        ],
    );
    let conn = Connection::open(&db).unwrap();
    let row: (String, Option<String>) = conn
        .query_row("SELECT title, due_at FROM tasks", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap();
    assert_eq!(row, ("Send deck".to_string(), None));
}

#[test]
fn add_task_rejects_links_to_missing_or_archived_people() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    run_json(&db, &["--json", "doctor"]);
    let conn = Connection::open(&db).unwrap();
    conn.execute_batch(
        "INSERT INTO people (id, full_name, archived_at)
         VALUES ('gone', 'Archived Person', '2026-01-01T00:00:00Z');",
    )
    .unwrap();
    for flags in [
        ["--assignee", "gone"],
        ["--link", "person:gone"],
        ["--link", "document:nope"],
    ] {
        let out = run(
            &db,
            &[
                &["--json", "add", "task", "--title", "Send deck"][..],
                &flags,
            ]
            .concat(),
        );
        assert!(!out.status.success(), "{flags:?} must be rejected");
        assert!(String::from_utf8_lossy(&out.stderr).contains("not found"));
    }
    let tasks: i64 = conn
        .query_row("SELECT COUNT(*) FROM tasks", [], |r| r.get(0))
        .unwrap();
    assert_eq!(tasks, 0);
}

#[test]
fn repeating_evidence_does_not_duplicate_the_citation() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    let interaction = seeded_interaction(&db, "Please send the deck by Friday.");
    let evidence = format!("interaction:{}#0", interaction["id"].as_str().unwrap());
    let task = run_json(
        &db,
        &[
            "--json",
            "add",
            "task",
            "--title",
            "Send deck",
            "--evidence",
            &evidence,
        ],
    );
    let task_id = task["id"].as_str().unwrap();
    for _ in 0..2 {
        run_json(
            &db,
            &[
                "--json",
                "tasks",
                "update",
                task_id,
                "--evidence",
                &evidence,
            ],
        );
    }
    let refs: i64 = Connection::open(&db)
        .unwrap()
        .query_row("SELECT COUNT(*) FROM evidence_refs", [], |r| r.get(0))
        .unwrap();
    assert_eq!(refs, 1);
}

#[test]
fn parallel_project_and_fact_imports_do_not_fork_records() {
    let dir = TempDir::new().unwrap();
    let db = db_path(&dir);
    run_json(&db, &["--json", "doctor"]);
    let conn = Connection::open(&db).unwrap();
    conn.execute_batch("INSERT INTO people (id, full_name) VALUES ('p', 'Ann Lee');")
        .unwrap();
    let commands: [&[&str]; 2] = [
        &["--json", "add", "project", "--name", "Garden"],
        &[
            "--json",
            "add",
            "fact",
            "--subject",
            "person:p",
            "--key",
            "likes",
            "--value-text",
            "tea",
            "--source",
            "manual",
            "--external-id",
            "f1",
        ],
    ];
    // Hold the write lock while both copies of each command start, so neither can
    // finish before the other has looked for duplicates.
    conn.execute_batch("BEGIN IMMEDIATE").unwrap();
    let children: Vec<_> = commands
        .iter()
        .flat_map(|args| [args, args])
        .map(|args| {
            Command::new(BIN)
                .arg("--db")
                .arg(&db)
                .args(*args)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap()
        })
        .collect();
    std::thread::sleep(std::time::Duration::from_millis(700));
    conn.execute_batch("COMMIT").unwrap();
    for child in children {
        let out = child.wait_with_output().unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
    for table in ["projects", "extracted_facts"] {
        let count: i64 = conn
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1, "{table}");
    }
}
