//! Integration tests for CLI import hygiene, idempotent AI notes, daily brief
//! commands, maintenance commands, and enriched today/report payloads.

use std::path::Path;
use std::process::Command;

use rusqlite::{params, Connection};
use serde_json::Value;
use tempfile::TempDir;

const BIN: &str = env!("CARGO_BIN_EXE_brain");

fn run_json(brain_root: &Path, args: &[&str]) -> Value {
    let out = Command::new(BIN)
        .arg("--brain")
        .arg(brain_root)
        .arg("--json")
        .args(args)
        .output()
        .expect("run brain cli");
    assert!(
        out.status.success(),
        "brain {:?} failed:\nstdout: {}\nstderr: {}",
        args,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr),
    );
    serde_json::from_slice(&out.stdout).expect("valid json stdout")
}

#[test]
fn ai_note_dedupes_exact_repeats_and_upserts_in_place() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("brain");

    let interaction = run_json(
        &root,
        &[
            "add",
            "interaction",
            "--kind",
            "meeting",
            "--title",
            "Quarterly Review",
            "--text",
            "Discussed roadmap and hiring plan.",
        ],
    );
    let interaction_id = interaction["id"].as_str().unwrap();

    let first = run_json(
        &root,
        &[
            "add",
            "ai-note",
            "--kind",
            "summary",
            "--interaction",
            interaction_id,
            "--title",
            "Meeting summary",
            "--text",
            "Agreed to hire two engineers in Q3.",
        ],
    );
    let note_id = first["id"].as_str().unwrap();

    // Identical write without --upsert returns no-op duplicate.
    let dup = run_json(
        &root,
        &[
            "add",
            "ai-note",
            "--kind",
            "summary",
            "--interaction",
            interaction_id,
            "--title",
            "Meeting summary",
            "--text",
            "Agreed to hire two engineers in Q3.  \r\n",
        ],
    );
    assert_eq!(dup["id"], note_id);
    assert_eq!(dup["duplicate"], true);

    // --upsert updates in place and refreshes content_chunks.
    let updated = run_json(
        &root,
        &[
            "add",
            "ai-note",
            "--kind",
            "summary",
            "--interaction",
            interaction_id,
            "--title",
            "Meeting summary",
            "--text",
            "Updated: hire three engineers in Q3.",
            "--model",
            "claude-sonnet-4",
            "--upsert",
        ],
    );
    assert_eq!(updated["id"], note_id);
    assert_eq!(updated["updated"], true);
    assert_eq!(updated["chunkCount"], 1);

    let conn = Connection::open(root.join("brain.sqlite")).unwrap();
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM ai_notes", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 1);
    let chunk_text: String = conn
        .query_row(
            "SELECT text FROM content_chunks WHERE record_type = 'ai_note' AND record_id = ?1",
            params![note_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(chunk_text, "Updated: hire three engineers in Q3.");
}

#[test]
fn brief_set_get_and_today_payload_stay_in_sync() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("brain");

    let created = run_json(
        &root,
        &[
            "brief",
            "set",
            "--date",
            "2026-06-21",
            "--text",
            "Morning brief v1",
            "--model",
            "agent-v1",
        ],
    );
    assert_eq!(created["updated"], false);
    assert_eq!(created["title"], "Daily brief - 2026-06-21");
    let brief_id = created["id"].as_str().unwrap();

    // Second set for same date upserts the exact same record.
    let updated = run_json(
        &root,
        &[
            "brief",
            "set",
            "--date",
            "2026-06-21",
            "--text",
            "Morning brief v2 with updated priorities",
        ],
    );
    assert_eq!(updated["id"], brief_id);
    assert_eq!(updated["updated"], true);

    let fetched = run_json(&root, &["brief", "get", "--date", "2026-06-21"]);
    assert_eq!(fetched["found"], true);
    assert_eq!(fetched["id"], brief_id);
    assert_eq!(
        fetched["content"],
        "Morning brief v2 with updated priorities"
    );

    // Verify Desktop Today compatibility (subject_type='daily_brief', subject_id=date).
    let conn = Connection::open(root.join("brain.sqlite")).unwrap();
    let (subject_type, subject_id): (String, String) = conn
        .query_row(
            "SELECT subject_type, subject_id FROM ai_notes WHERE id = ?1",
            params![brief_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(subject_type, "daily_brief");
    assert_eq!(subject_id, "2026-06-21");

    // Verify `today` and `report daily` include `latestDailyBrief` and `health`.
    for cmd in [&["today"][..], &["report", "daily"][..]] {
        let payload = run_json(&root, cmd);
        assert_eq!(payload["latestDailyBrief"]["id"], brief_id);
        assert_eq!(
            payload["latestDailyBrief"]["content"],
            "Morning brief v2 with updated priorities"
        );
        assert!(payload["health"]["unembeddedChunks"].is_number());
        assert!(payload["health"]["staleTasks30d"].is_number());
        assert!(payload["health"]["staleSources"].is_array());
        assert!(payload["counts"]["openTasks"].is_number());
    }
}

#[test]
fn strip_quoted_replies_flag_cleans_email_import_and_chunks() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("brain");

    let email_body = "\
Let's lock in Tuesday at 10am.

On Mon, Jun 19, 2026 at 4:15 PM Maya Chen <maya@example.com> wrote:
> Hi Alex,
> Could we meet Tuesday or Wednesday morning?
>
> -----Original Message-----
> From: Alex <alex@example.com>
> Sent: Mon, Jun 19, 2026 9:00 AM
> To: Maya <maya@example.com>
> Old thread noise that should not bloat chunks.";

    let imported = run_json(
        &root,
        &[
            "import",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Re: Tuesday sync",
            "--text",
            email_body,
            "--strip-quoted-replies",
            "--source",
            "gmail",
            "--external-id",
            "thread-quoted-1",
        ],
    );
    let id = imported["id"].as_str().unwrap();

    let conn = Connection::open(root.join("brain.sqlite")).unwrap();
    let body: String = conn
        .query_row(
            "SELECT body_text FROM interactions WHERE id = ?1",
            params![id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(body, "Let's lock in Tuesday at 10am.");
    let chunk: String = conn
        .query_row(
            "SELECT text FROM content_chunks WHERE record_type = 'interaction' AND record_id = ?1",
            params![id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(chunk, "Let's lock in Tuesday at 10am.");
}

#[test]
fn opaque_handles_relink_and_audit_filters_bots_and_groups() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("brain");

    let person = run_json(&root, &["add", "person", "--full-name", "Sam Patel"]);
    let person_id = person["id"].as_str().unwrap();

    for idx in 1..=2 {
        run_json(
            &root,
            &[
                "import",
                "interaction",
                "--kind",
                "message",
                "--title",
                &format!("Chat {idx}"),
                "--text",
                &format!("Message body {idx}"),
                "--source",
                "agent",
                "--external-id",
                &format!("msg-{idx}"),
                "--participant",
                "sender:Sam <262594334077110@lid>",
                "--participant",
                "group:Family <120363098765@g.us>",
                "--participant",
                "from:Stripe <receipts@stripe.com>",
                "--participant",
                "from:Concierge <concierge@hotel.com>",
                "--participant",
                "from:Alice Real <alice.real@company.com>",
            ],
        );
    }

    let audit = run_json(
        &root,
        &["import", "participants", "audit", "--min-count", "2"],
    );
    assert_eq!(audit["promoteCandidates"], 1);
    let participants = audit["participants"].as_array().unwrap();
    let rec_for = |h: &str| {
        participants
            .iter()
            .find(|p| p["handle"].as_str() == Some(h))
            .unwrap()["recommendation"]
            .as_str()
            .unwrap()
            .to_string()
    };
    assert_eq!(rec_for("262594334077110@lid"), "review");
    assert_eq!(rec_for("120363098765@g.us"), "skip");
    assert_eq!(rec_for("receipts@stripe.com"), "skip");
    assert_eq!(rec_for("concierge@hotel.com"), "skip");
    assert_eq!(rec_for("alice.real@company.com"), "promote");

    let relink = run_json(
        &root,
        &[
            "repair",
            "participants",
            "relink",
            "--handle",
            "262594334077110@lid",
            "--person",
            person_id,
        ],
    );
    assert_eq!(relink["participantsRelinked"], 2);
}

#[test]
fn maintenance_health_dedupe_stale_tasks_and_vacuum() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("brain");

    let project = run_json(&root, &["add", "project", "--name", "Alpha"]);
    let project_id = project["id"].as_str().unwrap();
    let interaction = run_json(
        &root,
        &[
            "import",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Alpha update",
            "--text",
            "Alpha body text.",
            "--source",
            "gmail",
            "--external-id",
            "alpha-1",
        ],
    );
    let interaction_id = interaction["id"].as_str().unwrap();

    // Manually seed duplicate AI notes + stale task to test maintenance tools.
    {
        let conn = Connection::open(root.join("brain.sqlite")).unwrap();
        conn.execute(
            "INSERT INTO ai_notes (id, kind, interaction_id, title, content, created_at, updated_at)
             VALUES ('n1', 'summary', ?1, 'Summary', 'Duplicate text', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
                    ('n2', 'summary', ?1, 'Summary', 'Duplicate text', '2026-01-05T00:00:00.000Z', '2026-01-05T00:00:00.000Z')",
            params![interaction_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO tasks (id, title, status, project_id, updated_at)
             VALUES ('t_stale', 'Old Alpha follow-up', 'open', ?1, '2025-01-01T00:00:00.000Z')",
            params![project_id],
        )
        .unwrap();
    }

    let health = run_json(&root, &["maintenance", "health"]);
    assert!(health["dbBytes"].as_u64().unwrap() > 0);
    assert_eq!(health["duplicateAiNotes"], 1);
    assert_eq!(health["staleTasks30d"], 1);
    assert_eq!(health["sources"][0]["slug"], "gmail");

    let dry = run_json(&root, &["maintenance", "dedupe-notes", "--dry-run"]);
    assert_eq!(dry["dryRun"], true);
    assert_eq!(dry["notesRemoved"], 1);

    let deduped = run_json(&root, &["maintenance", "dedupe-notes"]);
    assert_eq!(deduped["notesRemoved"], 1);
    assert_eq!(deduped["groups"][0]["keepId"], "n2");

    let stale = run_json(
        &root,
        &[
            "maintenance",
            "stale-tasks",
            "--older-than-days",
            "30",
            "--project",
            "Alpha",
            "--archive",
            "--reason",
            "no longer relevant",
        ],
    );
    assert_eq!(stale["count"], 1);
    assert_eq!(stale["archivedCount"], 1);

    let vac = run_json(&root, &["maintenance", "vacuum"]);
    assert!(vac["beforeBytes"].as_u64().unwrap() > 0);
    assert!(vac["afterBytes"].as_u64().unwrap() > 0);
    assert!(vac["savedBytes"].is_u64());
    let wal_len = std::fs::metadata(root.join("brain.sqlite-wal"))
        .map(|m| m.len())
        .unwrap_or(0);
    assert_eq!(wal_len, 0, "vacuum should truncate brain.sqlite-wal");

    // Re-running vacuum on an already-compacted WAL DB must not double size into `-wal`.
    let vac2 = run_json(&root, &["maintenance", "vacuum"]);
    assert!(
        vac2["afterBytes"].as_u64().unwrap() <= vac2["beforeBytes"].as_u64().unwrap(),
        "second vacuum must not inflate DB size: {vac2}"
    );
    let wal_len2 = std::fs::metadata(root.join("brain.sqlite-wal"))
        .map(|m| m.len())
        .unwrap_or(0);
    assert_eq!(
        wal_len2, 0,
        "second vacuum should leave brain.sqlite-wal truncated"
    );
}

#[test]
fn search_ranks_exact_person_above_daily_notes_and_show_resolves_by_name() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("brain");

    let person = run_json(
        &root,
        &[
            "add",
            "person",
            "--full-name",
            "Alice Wyatt",
            "--email",
            "alice@example.com",
            "--headline",
            "Partner",
        ],
    );
    let person_id = person["id"].as_str().unwrap();

    let org = run_json(
        &root,
        &[
            "add",
            "organization",
            "--name",
            "Picardo Health",
            "--domain",
            "picardo.health",
        ],
    );
    let org_id = org["id"].as_str().unwrap();

    let project = run_json(&root, &["add", "project", "--name", "House Renovation"]);
    let project_id = project["id"].as_str().unwrap();

    // Seed several recent documents that repeatedly mention "Alice Wyatt"
    for idx in 1..=3 {
        run_json(
            &root,
            &[
                "add",
                "document",
                "--title",
                &format!("Daily Note {idx} - Alice Wyatt"),
                "--text",
                "Alice Wyatt Alice Wyatt discussed weekend plans with Alice Wyatt.",
            ],
        );
    }

    let searched = run_json(&root, &["search", "Alice Wyatt", "--limit", "10"]);
    let results = searched["results"].as_array().unwrap();
    assert!(!results.is_empty());
    assert_eq!(
        results[0]["kind"], "person",
        "exact person name match must rank #1 over daily notes: {results:?}"
    );
    assert_eq!(results[0]["id"], person_id);

    // `brain show` resolves person, organization, and project by name (exact and prefix/substring)
    let shown_person = run_json(&root, &["show", "person", "alice wyatt"]);
    assert_eq!(shown_person["id"], person_id);
    assert_eq!(shown_person["title"], "Alice Wyatt");

    let shown_person_prefix = run_json(&root, &["show", "person", "Alice"]);
    assert_eq!(shown_person_prefix["id"], person_id);

    let shown_org = run_json(&root, &["show", "organization", "picardo health"]);
    assert_eq!(shown_org["id"], org_id);

    let shown_proj = run_json(&root, &["show", "project", "House"]);
    assert_eq!(shown_proj["id"], project_id);
}

#[test]
fn today_filters_future_recent_interactions_includes_upcoming_events_and_calendar_works() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("brain");

    let past = run_json(
        &root,
        &[
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Past contractor email",
            "--occurred-at",
            "2026-01-15T10:00:00Z",
            "--text",
            "Contractor sent the invoice.",
        ],
    );
    let past_id = past["id"].as_str().unwrap().to_string();

    // Seed future events relative to SQLite `now` so test is never date-sensitive.
    let conn = Connection::open(root.join("brain.sqlite")).unwrap();
    let in_2_days: String = conn
        .query_row("SELECT date('now', '+2 days') || 'T14:00:00Z'", [], |r| {
            r.get(0)
        })
        .unwrap();
    let in_5_days: String = conn
        .query_row("SELECT date('now', '+5 days') || 'T09:00:00Z'", [], |r| {
            r.get(0)
        })
        .unwrap();
    let far_future: String = conn
        .query_row("SELECT date('now', '+120 days') || 'T08:00:00Z'", [], |r| {
            r.get(0)
        })
        .unwrap();
    let after_day: String = conn
        .query_row("SELECT date('now', 'localtime')", [], |r| r.get(0))
        .unwrap();
    let before_day: String = conn
        .query_row("SELECT date('now', 'localtime', '+10 days')", [], |r| {
            r.get(0)
        })
        .unwrap();
    drop(conn);

    // Far-future workout should NOT appear in recentInteractions or next-14-day upcomingEvents.
    let workout = run_json(
        &root,
        &[
            "add",
            "interaction",
            "--kind",
            "event",
            "--title",
            "Future 2027 Workout",
            "--occurred-at",
            &far_future,
            "--text",
            "Scheduled future workout.",
        ],
    );
    let workout_id = workout["id"].as_str().unwrap().to_string();

    let meeting = run_json(
        &root,
        &[
            "add",
            "interaction",
            "--kind",
            "meeting",
            "--title",
            "Architect site walk",
            "--occurred-at",
            &in_2_days,
            "--location",
            "701 W Elizabeth St",
            "--text",
            "Review kitchen layout on site.",
        ],
    );
    let meeting_id = meeting["id"].as_str().unwrap().to_string();

    let event_json = serde_json::json!({
        "details": { "subtype": "lodging", "venueName": "Louma Country Hut" },
        "booking": { "bookingType": "lodging", "confirmationReference": "LOUMA-789" },
        "lodgingStay": { "propertyName": "Louma Country Hut", "nights": 3 }
    })
    .to_string();
    let stay = run_json(
        &root,
        &[
            "add",
            "interaction",
            "--kind",
            "event",
            "--title",
            "Stay at Louma",
            "--occurred-at",
            &in_5_days,
            "--location",
            "Dorset",
            "--event-json",
            &event_json,
            "--text",
            "Confirmation LOUMA-789 for weekend stay.",
        ],
    );
    let stay_id = stay["id"].as_str().unwrap().to_string();

    let today = run_json(&root, &["today"]);
    let recent = today["recentInteractions"].as_array().unwrap();
    assert_eq!(recent.len(), 1);
    assert_eq!(recent[0]["id"], past_id);
    assert!(
        !recent.iter().any(|r| r["id"] == workout_id),
        "future events must never leak into recentInteractions"
    );

    let upcoming = today["upcomingEvents"].as_array().unwrap();
    assert_eq!(upcoming.len(), 2);
    assert_eq!(upcoming[0]["id"], meeting_id);
    assert_eq!(upcoming[1]["id"], stay_id);
    assert_eq!(upcoming[1]["eventSubtype"], "lodging");
    assert_eq!(upcoming[1]["confirmationCode"], "LOUMA-789");
    assert_eq!(today["counts"]["upcomingEvents"], 2);

    // `brain calendar` returns chronological ascending events with structured booking/lodging metadata.
    let cal = run_json(
        &root,
        &[
            "calendar",
            "--after",
            &after_day,
            "--before",
            &before_day,
            "--limit",
            "10",
        ],
    );
    assert_eq!(cal["count"], 2);
    assert_eq!(cal["events"][0]["id"], meeting_id);
    assert_eq!(cal["events"][1]["id"], stay_id);
    assert_eq!(
        cal["events"][1]["booking"]["confirmationReference"],
        "LOUMA-789"
    );
    assert_eq!(
        cal["events"][1]["lodgingStay"]["propertyName"],
        "Louma Country Hut"
    );

    // `--query` filters calendar events.
    let cal_filtered = run_json(&root, &["calendar", "--query", "louma"]);
    assert_eq!(cal_filtered["count"], 1);
    assert_eq!(cal_filtered["events"][0]["id"], stay_id);
}

#[test]
fn stale_sources_ignores_non_recurring_lanes_and_tracks_live_calendar() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("brain");

    // Initialize DB via doctor, then seed sources with controlled timestamps.
    run_json(&root, &["doctor"]);
    let conn = Connection::open(root.join("brain.sqlite")).unwrap();
    let stale_ts: String = conn
        .query_row(
            "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-10 days')",
            [],
            |r| r.get(0),
        )
        .unwrap();
    let fresh_ts: String = conn
        .query_row(
            "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 hours')",
            [],
            |r| r.get(0),
        )
        .unwrap();

    for slug in [
        "manual",
        "daily_review",
        "google_drive",
        "apple_calendar",
        "gmail_gws",
        "reflect",
        "whatsapp",
    ] {
        conn.execute(
            "INSERT OR IGNORE INTO sources (id, slug, name) VALUES (?1, ?2, ?2)",
            params![format!("src-{slug}"), slug],
        )
        .unwrap();
    }

    let seed_ext = |slug: &str, idx: i64, ts: &str| {
        let iid = format!("int-{slug}-{idx}");
        conn.execute(
            "INSERT INTO interactions (id, kind, title, occurred_at, created_at)
             VALUES (?1, 'email', ?1, ?2, ?2)",
            params![iid, ts],
        )
        .unwrap();
        let sid: String = conn
            .query_row(
                "SELECT id FROM sources WHERE slug = ?1",
                params![slug],
                |r| r.get(0),
            )
            .unwrap();
        conn.execute(
            "INSERT INTO external_identities (id, entity_type, entity_id, source_id, kind, external_id)
             VALUES (?1, 'interaction', ?2, ?3, 'message', ?2)",
            params![format!("ei-{iid}"), iid, sid],
        )
        .unwrap();
    };

    // Non-recurring sources are stale -> must NOT trigger staleSources.
    seed_ext("manual", 1, &stale_ts);
    seed_ext("daily_review", 1, &stale_ts);
    seed_ext("google_drive", 1, &stale_ts);
    seed_ext("apple_calendar", 1, &stale_ts);

    // Fresh recurring sources.
    seed_ext("gmail_gws", 1, &fresh_ts);
    seed_ext("reflect", 1, &fresh_ts);

    // Active recurring lane `whatsapp` IS >2 days stale -> MUST be the ONLY staleSource!
    seed_ext("whatsapp", 1, &stale_ts);
    drop(conn);

    let health = run_json(&root, &["maintenance", "health"]);
    assert_eq!(health["liveCalendarEnabled"], false);
    let sources = health["sources"].as_array().unwrap();
    let find_src = |slug: &str| {
        sources
            .iter()
            .find(|s| s["slug"].as_str() == Some(slug))
            .unwrap()
    };
    assert_eq!(find_src("manual")["active"], false);
    assert_eq!(find_src("daily_review")["active"], false);
    assert_eq!(find_src("google_drive")["active"], false);
    assert_eq!(find_src("apple_calendar")["active"], false);
    assert_eq!(find_src("gmail_gws")["active"], true);
    assert_eq!(find_src("whatsapp")["active"], true);

    let today = run_json(&root, &["today"]);
    assert_eq!(today["health"]["staleSourceCount"], 1);
    assert_eq!(today["health"]["staleSources"][0]["slug"], "whatsapp");

    // Enabling live Apple Calendar flips `liveCalendarEnabled` to true.
    let conn = Connection::open(root.join("brain.sqlite")).unwrap();
    conn.execute(
        "INSERT INTO settings (key, value_json) VALUES ('calendar.v1', ?1)",
        params![r#"{"enabled":true,"selectedCalendarIds":["cal-1"]}"#],
    )
    .unwrap();
    drop(conn);

    let after = run_json(&root, &["maintenance", "health"]);
    assert_eq!(after["liveCalendarEnabled"], true);
}

#[test]
fn task_chunking_index_tasks_and_clean_quotes_maintenance() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("brain");

    // 1. Adding a task immediately chunks it so `brain retrieve` finds it.
    let task = run_json(
        &root,
        &[
            "add",
            "task",
            "--title",
            "Send Kyle a picture of the ADU lock",
        ],
    );
    let task_id = task["id"].as_str().unwrap();

    let retrieved = run_json(
        &root,
        &["retrieve", "ADU lock picture", "--record-type", "task"],
    );
    assert_eq!(retrieved["count"], 1);
    assert_eq!(retrieved["hits"][0]["recordId"], task_id);

    // 2. Backfilling legacy tasks that lack chunks via `maintenance index-tasks`.
    {
        let conn = Connection::open(root.join("brain.sqlite")).unwrap();
        conn.execute(
            "INSERT INTO tasks (id, title, description, status)
             VALUES ('t-legacy', 'Order brass hinges', 'Need 6 matte brass hinges for pantry door', 'open')",
            [],
        )
        .unwrap();
    }
    let idx_dry = run_json(&root, &["maintenance", "index-tasks", "--dry-run"]);
    assert_eq!(idx_dry["dryRun"], true);
    assert_eq!(idx_dry["indexedTasks"], 1);
    assert_eq!(idx_dry["chunksCreated"], 1);

    let idx_apply = run_json(&root, &["maintenance", "index-tasks"]);
    assert_eq!(idx_apply["dryRun"], false);
    assert_eq!(idx_apply["indexedTasks"], 1);
    assert_eq!(idx_apply["chunksCreated"], 1);

    let legacy_hit = run_json(
        &root,
        &["retrieve", "matte brass hinges", "--record-type", "task"],
    );
    assert_eq!(legacy_hit["count"], 1);
    assert_eq!(legacy_hit["hits"][0]["recordId"], "t-legacy");

    // 3. `maintenance clean-quotes` deletes deeply quoted email noise chunks
    //    while skipping chunks referenced by `evidence_refs`.
    {
        let conn = Connection::open(root.join("brain.sqlite")).unwrap();
        conn.execute(
            "INSERT INTO interactions (id, kind, title, body_text)
             VALUES ('i-email', 'email', 'Re: Floor plan', 'Fresh reply')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text, content_hash)
             VALUES
               ('c-fresh', 'interaction', 'i-email', 0, 'Fresh reply confirming dimensions.', 'h0'),
               ('c-noise', 'interaction', 'i-email', 1, '>>>> old line 1\n>>>> old line 2\n>>>> old line 3', 'h1'),
               ('c-cited-noise', 'interaction', 'i-email', 2, '>>>>>>>> cited quoted chain\n>>>>>>>> line 2', 'h2')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO evidence_refs (id, subject_type, subject_id, chunk_id)
             VALUES ('ev-1', 'task', ?1, 'c-cited-noise')",
            params![task_id],
        )
        .unwrap();
    }

    let clean_dry = run_json(&root, &["maintenance", "clean-quotes", "--dry-run"]);
    assert_eq!(clean_dry["dryRun"], true);
    assert_eq!(clean_dry["cleanedChunks"], 1);
    assert_eq!(clean_dry["affectedRecords"], 1);
    assert_eq!(clean_dry["skippedWithEvidence"], 1);

    let clean_apply = run_json(&root, &["maintenance", "clean-quotes"]);
    assert_eq!(clean_apply["dryRun"], false);
    assert_eq!(clean_apply["cleanedChunks"], 1);
    assert_eq!(clean_apply["affectedRecords"], 1);
    assert_eq!(clean_apply["skippedWithEvidence"], 1);

    let conn = Connection::open(root.join("brain.sqlite")).unwrap();
    let remaining: Vec<String> = {
        let mut stmt = conn
            .prepare(
                "SELECT id FROM content_chunks WHERE record_id = 'i-email' ORDER BY chunk_index",
            )
            .unwrap();
        stmt.query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    };
    assert_eq!(remaining, vec!["c-fresh", "c-cited-noise"]);
}

#[test]
fn archive_interaction_and_document_cleans_vectors_and_records_provenance() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("brain");

    let interaction = run_json(
        &root,
        &[
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Noisy duplicate thread",
            "--text",
            "Quarterly digest newsletter copy for archival check.",
        ],
    );
    let interaction_id = interaction["id"].as_str().unwrap();

    let document = run_json(
        &root,
        &[
            "add",
            "document",
            "--title",
            "Obsolete draft note",
            "--text",
            "Old draft policy document ready to archive.",
        ],
    );
    let document_id = document["id"].as_str().unwrap();

    // Seed fake embeddings + vectors for both records' chunks so we verify cleanup.
    {
        let conn = brain_schema::open_and_migrate(&root.join("brain.sqlite")).unwrap();
        let chunks: Vec<(String, String)> = {
            let mut stmt = conn
                .prepare("SELECT id, COALESCE(content_hash, 'h') FROM content_chunks")
                .unwrap();
            stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap()
        };
        assert_eq!(chunks.len(), 2);
        let vec_json = format!("[{}]", vec!["0.0"; brain_embed::VECTOR_DIM].join(","));
        for (chunk_id, hash) in chunks {
            conn.execute(
                "INSERT INTO chunk_embeddings (chunk_id, content_hash, model_id)
                 VALUES (?1, ?2, ?3)",
                params![chunk_id, hash, brain_embed::MODEL_ID],
            )
            .unwrap();
            let emb_id = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO chunk_vectors (rowid, embedding) VALUES (?1, ?2)",
                params![emb_id, vec_json],
            )
            .unwrap();
        }
    }

    // Archive interaction WITH --reason
    let arch_int = run_json(
        &root,
        &[
            "archive",
            "interaction",
            interaction_id,
            "--reason",
            "duplicate newsletter",
        ],
    );
    assert_eq!(arch_int["recordType"], "interaction");
    assert_eq!(arch_int["id"], interaction_id);
    assert_eq!(arch_int["archived"], true);
    assert_eq!(arch_int["embeddingsRemoved"], 1);
    assert_eq!(arch_int["chunksRemoved"], 1);

    // Archive document WITHOUT --reason (optional for document/interaction)
    let arch_doc = run_json(&root, &["archive", "document", document_id]);
    assert_eq!(arch_doc["recordType"], "document");
    assert_eq!(arch_doc["id"], document_id);
    assert_eq!(arch_doc["archived"], true);
    assert_eq!(arch_doc["embeddingsRemoved"], 1);
    assert_eq!(arch_doc["chunksRemoved"], 1);

    // Verify archived_at, provenance, vectors cleaned, and embed --status accurate.
    let conn = brain_schema::open_and_migrate(&root.join("brain.sqlite")).unwrap();
    let int_prov: String = conn
        .query_row(
            "SELECT metadata_json FROM record_provenance
             WHERE record_type = 'interaction' AND record_id = ?1 AND provenance_kind = 'archived'",
            params![interaction_id],
            |r| r.get(0),
        )
        .unwrap();
    assert!(int_prov.contains("\"action\":\"archive\""));
    assert!(int_prov.contains("duplicate newsletter"));

    let doc_prov: String = conn
        .query_row(
            "SELECT metadata_json FROM record_provenance
             WHERE record_type = 'document' AND record_id = ?1 AND provenance_kind = 'archived'",
            params![document_id],
            |r| r.get(0),
        )
        .unwrap();
    assert!(doc_prov.contains("\"action\":\"archive\""));

    let remaining_embs: i64 = conn
        .query_row("SELECT COUNT(*) FROM chunk_embeddings", [], |r| r.get(0))
        .unwrap();
    assert_eq!(remaining_embs, 0);
    drop(conn);

    let embed_status = run_json(&root, &["embed", "--status"]);
    assert_eq!(embed_status["totalChunks"], 0);
    assert_eq!(embed_status["pendingChunks"], 0);
    assert_eq!(embed_status["orphanEmbeddings"], 0);

    // Archived records do not show up in `retrieve`.
    let retrieved = run_json(&root, &["retrieve", "newsletter"]);
    assert_eq!(retrieved["count"], 0);
}

#[test]
fn maintenance_refresh_recency_cli_and_exact_entity_search_floor() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("brain");

    let person = run_json(&root, &["add", "person", "--full-name", "Vince Garcia"]);
    let person_id = person["id"].as_str().unwrap();

    // Seed a very old last_interaction_at on Vince Garcia AND a brand-new document
    // mentioning Vince Garcia repeatedly.
    {
        let conn = Connection::open(root.join("brain.sqlite")).unwrap();
        conn.execute(
            "UPDATE people SET last_interaction_at = '2025-01-01T00:00:00Z', updated_at = '2025-01-01T00:00:00Z'
             WHERE id = ?1",
            params![person_id],
        )
        .unwrap();
    }
    run_json(
        &root,
        &[
            "add",
            "document",
            "--title",
            "Meeting notes about Vince Garcia",
            "--text",
            "Vince Garcia Vince Garcia discussed design updates today.",
        ],
    );

    // Even BEFORE refreshing recency, exact entity floor keeps person: Vince Garcia at #1!
    let search = run_json(&root, &["search", "Vince Garcia"]);
    assert_eq!(search["results"][0]["kind"], "person");
    assert_eq!(search["results"][0]["id"], person_id);
    assert!(
        search["results"][0]["score"].as_f64().unwrap() >= 0.96,
        "exact entity match must have score >= 0.96"
    );

    // Add a newer linked interaction for Vince Garcia and run `maintenance refresh-recency`.
    let interaction = run_json(
        &root,
        &[
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Follow up with Vince",
            "--occurred-at",
            "2026-11-07T12:00:00Z",
            "--text",
            "Quick sync on schedule.",
            "--link",
            &format!("person:{person_id}"),
        ],
    );
    assert!(interaction["id"].as_str().is_some());
    // Force stale cache to simulate historical drift.
    {
        let conn = Connection::open(root.join("brain.sqlite")).unwrap();
        conn.execute(
            "UPDATE people SET last_interaction_at = '2026-06-04T00:00:00Z' WHERE id = ?1",
            params![person_id],
        )
        .unwrap();
    }

    let dry = run_json(&root, &["maintenance", "refresh-recency", "--dry-run"]);
    assert_eq!(dry["dryRun"], true);
    assert_eq!(dry["updatedPeople"], 1);
    assert_eq!(
        dry["updates"][0]["previousLastInteractionAt"],
        "2026-06-04T00:00:00Z"
    );
    assert_eq!(
        dry["updates"][0]["newLastInteractionAt"],
        "2026-11-07T12:00:00Z"
    );

    let applied = run_json(&root, &["maintenance", "refresh-recency"]);
    assert_eq!(applied["dryRun"], false);
    assert_eq!(applied["updatedPeople"], 1);

    let rerun = run_json(&root, &["maintenance", "refresh-recency"]);
    assert_eq!(rerun["updatedPeople"], 0);
}

fn texts(conn: &Connection, sql: &str) -> Vec<String> {
    let mut stmt = conn.prepare(sql).unwrap();
    let rows = stmt.query_map([], |row| row.get(0)).unwrap();
    rows.collect::<Result<_, _>>().unwrap()
}

#[test]
fn brief_set_without_a_date_uses_the_local_day() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("brain");
    // 25 hours apart, so at any moment these two zones are on different days.
    let dates = ["Pacific/Pago_Pago", "Pacific/Kiritimati"].map(|tz| {
        let out = Command::new(BIN)
            .env("TZ", tz)
            .arg("--brain")
            .arg(&root)
            .args(["--json", "brief", "set", "--text", "Evening brief"])
            .output()
            .unwrap();
        assert!(out.status.success());
        let brief: Value = serde_json::from_slice(&out.stdout).unwrap();
        brief["date"].as_str().unwrap().to_string()
    });
    assert!(dates[0] < dates[1], "{dates:?}");
}

#[test]
fn tag_ensure_never_renames_an_unrelated_tag() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("brain");
    let ensure = |name: &str| run_json(&root, &["tag", "ensure", "--name", name]);

    let travel = ensure("旅行");
    assert_eq!(travel["slug"], "旅行");
    assert_ne!(ensure("家族")["id"], travel["id"]);
    let cpp = ensure("C++");
    assert_eq!(cpp["slug"], "c");
    assert_eq!(ensure("C#")["slug"], "c-2");
    assert_eq!(ensure("🎉")["slug"], "tag");
    assert_eq!(ensure("❤")["slug"], "tag-2");

    // The same tag spelled another way is still the same tag.
    let crm = ensure("Friend CRM");
    assert_eq!(crm["slug"], "friend-crm");
    assert_eq!(ensure("friend-crm")["id"], crm["id"]);

    // Tags written by older versions: a non-ASCII letter dropped from the slug, and
    // no slug at all.
    let conn = Connection::open(root.join("brain.sqlite")).unwrap();
    conn.execute_batch(
        "INSERT INTO tags (id, name, slug) VALUES ('old-cafe', 'Café', 'caf'), ('old-ru', 'Семья', '');",
    )
    .unwrap();
    let cafe = ensure("café");
    assert_eq!(
        (&cafe["id"], &cafe["slug"]),
        (&"old-cafe".into(), &"caf".into())
    );
    let family = ensure("Семья");
    assert_eq!(
        (&family["id"], &family["slug"]),
        (&"old-ru".into(), &"семья".into())
    );
    assert_eq!(
        texts(
            &conn,
            "SELECT name FROM tags WHERE name IN ('旅行', 'C++') ORDER BY name"
        ),
        ["C++", "旅行"]
    );
}

#[test]
fn tag_ensure_with_a_slug_renames_or_explains_the_conflict() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("brain");
    let beta = run_json(&root, &["tag", "ensure", "--name", "Beta"]);
    let renamed = run_json(
        &root,
        &["tag", "ensure", "--name", "Beta testers", "--slug", "beta"],
    );
    assert_eq!(renamed["id"], beta["id"]);
    // A name alone leaves a custom slug in place.
    assert_eq!(
        run_json(&root, &["tag", "ensure", "--name", "Beta testers"])["slug"],
        "beta"
    );

    run_json(&root, &["tag", "ensure", "--name", "Alpha"]);
    let out = Command::new(BIN)
        .arg("--brain")
        .arg(&root)
        .args(["tag", "ensure", "--name", "Alpha", "--slug", "beta"])
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("already belongs to tag 'Beta testers'"));
}

#[test]
fn dedupe_notes_moves_citations_and_links_to_the_kept_note() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("brain");
    run_json(&root, &["doctor"]);
    let conn = Connection::open(root.join("brain.sqlite")).unwrap();
    // `old` repeats `new`. `differs` shares only the title, and a memory cites it.
    conn.execute_batch(
        "INSERT INTO interactions (id, title) VALUES ('i', 'Sync');
         INSERT INTO memories (id, claim) VALUES ('m1', 'one'), ('m2', 'two');
         INSERT INTO ai_notes (id, interaction_id, title, content, updated_at) VALUES
           ('new', 'i', 'Summary', 'Same text', '2026-01-03'),
           ('old', 'i', 'Summary', 'Same text', '2026-01-02'),
           ('differs', 'i', 'Summary', 'Other text', '2026-01-01');
         INSERT INTO content_chunks (id, record_type, record_id, chunk_index, text) VALUES
           ('c-new', 'ai_note', 'new', 0, 'Same text'),
           ('c-old', 'ai_note', 'old', 0, 'Same text'),
           ('c-differs', 'ai_note', 'differs', 0, 'Other text'),
           ('c-src', 'interaction', 'i', 0, 'Source');
         INSERT INTO evidence_refs (id, subject_type, subject_id, chunk_id) VALUES
           ('e1', 'memory', 'm1', 'c-old'),
           ('e2', 'ai_note', 'old', 'c-src'),
           ('e3', 'memory', 'm2', 'c-differs'),
           ('e4', 'memory', 'm2', 'c-old'),
           ('e5', 'memory', 'm2', 'c-new');
         INSERT INTO tags (id, name, slug) VALUES ('tag', 'Tag', 'tag');
         INSERT INTO taggings (id, tag_id, record_type, record_id)
           VALUES ('g', 'tag', 'ai_note', 'old');
         INSERT INTO memory_links (id, memory_id, record_type, record_id)
           VALUES ('l', 'm1', 'ai_note', 'old');",
    )
    .unwrap();

    let args = ["maintenance", "dedupe-notes", "--all-matching-titles"];
    let mut dry = run_json(&root, &[&args[..], &["--dry-run"]].concat());
    assert_eq!(texts(&conn, "SELECT id FROM ai_notes").len(), 3);
    let applied = run_json(&root, &args);
    dry["dryRun"] = false.into();
    assert_eq!(dry, applied, "dry run must report what apply does");
    assert_eq!(applied["notesRemoved"], 1);
    assert_eq!(applied["notesKeptForCitations"], 1);
    assert_eq!(applied["evidenceRefsMoved"], 2);
    assert_eq!(applied["evidenceRefsRemoved"], 1);

    assert_eq!(
        texts(&conn, "SELECT id FROM ai_notes ORDER BY id"),
        ["differs", "new"]
    );
    assert_eq!(
        texts(
            &conn,
            "SELECT subject_id || ' ' || chunk_id FROM evidence_refs ORDER BY 1"
        ),
        ["m1 c-new", "m2 c-differs", "m2 c-new", "new c-src"]
    );
    assert_eq!(
        texts(
            &conn,
            "SELECT record_id FROM taggings UNION ALL SELECT record_id FROM memory_links"
        ),
        ["new", "new"]
    );
}

#[test]
fn clean_quotes_keeps_a_short_reply_above_a_long_quote() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("brain");
    run_json(
        &root,
        &[
            "add",
            "interaction",
            "--kind",
            "email",
            "--title",
            "Re: Budget",
            "--text",
            "Approved: go ahead with the 40k zeppelin budget.\n> one\n> two\n> three\n> four",
        ],
    );
    let cleaned = run_json(&root, &["maintenance", "clean-quotes"]);
    assert_eq!(cleaned["cleanedChunks"], 0);
}

#[test]
fn archiving_an_interaction_moves_participant_recency_back() {
    let dir = TempDir::new().unwrap();
    let root = dir.path().join("brain");
    run_json(&root, &["doctor"]);
    let conn = Connection::open(root.join("brain.sqlite")).unwrap();
    conn.execute_batch(
        "INSERT INTO people (id, full_name, last_interaction_at)
           VALUES ('p', 'Ann Lee', '2026-02-01T00:00:00Z');
         INSERT INTO interactions (id, title, occurred_at) VALUES
           ('early', 'One', '2026-01-01T00:00:00Z'), ('late', 'Two', '2026-02-01T00:00:00Z');
         INSERT INTO interaction_participants (id, interaction_id, person_id) VALUES
           ('ip1', 'early', 'p'), ('ip2', 'late', 'p');",
    )
    .unwrap();
    run_json(&root, &["archive", "interaction", "late"]);
    assert_eq!(
        texts(&conn, "SELECT last_interaction_at FROM people"),
        ["2026-01-01T00:00:00Z"]
    );
}
