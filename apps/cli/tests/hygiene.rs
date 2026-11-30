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
}
