//! Skill lint: every `brain` command the agent skill documents must be a real,
//! invokable CLI command. This guards against the skill doc drifting away from
//! the actual command surface (a stale skill would mislead an agent).

use std::process::Command;

const BIN: &str = env!("CARGO_BIN_EXE_brain");

/// Top-level and nested command paths the skill (skills/brain/SKILL.md) relies on.
const DOCUMENTED: &[&[&str]] = &[
    &["status"],
    &["path"],
    &["doctor"],
    &["contract"],
    &["add", "person"],
    &["add", "relationship"],
    &["add", "asset"],
    &["add", "document"],
    &["add", "interaction"],
    &["add", "organization"],
    &["add", "project"],
    &["add", "task"],
    &["add", "ai-note"],
    &["add", "fact"],
    &["import", "interaction"],
    &["import", "document"],
    &["import", "transcript"],
    &["import", "audit"],
    &["import", "finalize"],
    &["repair", "chunks", "dedupe-exact"],
    &["enrich", "person"],
    &["enrich", "organization"],
    &["promote", "fact"],
    &["tag", "ensure"],
    &["tag", "attach"],
    &["affiliate"],
    &["suggest", "project"],
    &["suggest", "organization"],
    &["suggest", "list"],
    &["suggest", "accept"],
    &["suggest", "dismiss"],
    &["remember"],
    &["self", "show"],
    &["self", "set"],
    &["search"],
    &["show"],
    &["today"],
    &["calendar"],
    &["brief", "get"],
    &["brief", "set"],
    &["archive", "person"],
    &["archive", "organization"],
    &["archive", "interaction"],
    &["archive", "document"],
    &["maintenance", "health"],
    &["maintenance", "dedupe-notes"],
    &["maintenance", "clean-quotes"],
    &["maintenance", "index-tasks"],
    &["maintenance", "refresh-recency"],
    &["maintenance", "stale-tasks"],
    &["maintenance", "vacuum"],
    &["mcp"],
    &["report", "daily"],
    &["tasks", "plan-day"],
    &["tasks", "update"],
    &["tasks", "complete"],
    &["changes"],
    &["import-context"],
    &["graph"],
    &["intro"],
];

#[test]
fn skill_documents_only_real_commands() {
    for path in DOCUMENTED {
        let mut args: Vec<&str> = path.to_vec();
        args.push("--help");
        let out = Command::new(BIN)
            .args(&args)
            .output()
            .expect("run brain --help");
        assert!(
            out.status.success(),
            "documented command `brain {}` is not valid: {}",
            path.join(" "),
            String::from_utf8_lossy(&out.stderr)
        );
    }
}

#[test]
fn skill_doc_exists_and_covers_the_nouns() {
    // The doc lives at the repo root, two levels up from apps/cli.
    let doc = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../skills/brain/SKILL.md");
    let text =
        std::fs::read_to_string(&doc).expect("SKILL.md should exist at skills/brain/SKILL.md");
    for noun in ["document", "interaction", "task", "memory", "person"] {
        assert!(
            text.contains(noun),
            "skill doc must explain the noun `{noun}`"
        );
    }
    assert!(
        text.contains("Query before you write"),
        "skill must teach query-before-write"
    );
    assert!(
        text.contains("stdout is data"),
        "skill must teach the stdout/stderr contract"
    );
    assert!(
        text.contains("brain --json contract") || text.contains("brain contract --json"),
        "skill must teach agents to discover the CLI contract"
    );
    assert!(
        text.contains("--ended-at")
            && text.contains("google_calendar")
            && text.contains("--self-participant")
            && text.contains("--metadata-json-file")
            && text.contains("--event-json-file"),
        "skill must teach structured calendar imports"
    );
    assert!(
        text.contains("complete readable source") && text.contains("Do not redact"),
        "skill must teach full readable source evidence and no-redaction imports"
    );
    assert!(
        text.contains("Use `event`") && text.contains("travel, lodging"),
        "skill must teach event-vs-meeting calendar guidance"
    );
    assert!(
        text.contains("brain --json add project") && text.contains("user has signed off"),
        "skill must teach user sign-off before project creation"
    );
    assert!(
        text.contains("brain suggest project"),
        "skill must keep project suggestions as the fallback"
    );
    assert!(
        text.contains("brain --json tasks update"),
        "skill must teach evidence-backed task updates"
    );
}
