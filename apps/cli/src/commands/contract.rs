//! Machine-readable CLI contract for local agents (`brain contract`).

use serde_json::{json, Value};

use crate::db::StoragePaths;
use crate::error::CliError;
use crate::output::print_json;

/// `brain contract` — a compact, machine-readable guide for local agents.
pub fn contract(storage: &StoragePaths, _json: bool) -> Result<(), CliError> {
    print_json(&json!({
        "name": "brain",
        "version": env!("CARGO_PKG_VERSION"),
        "purpose": "Agent interface to a Local Brain SQLite database.",
        "paths": {
            "brainRoot": storage.root_path.as_ref().map(|path| path.display().to_string()),
            "dbPath": storage.database_path.display().to_string(),
            "assetsPath": storage.assets_path.as_ref().map(|path| path.display().to_string()),
        },
        "output": {
            "stdout": "data only",
            "stderr": "diagnostics and errors only",
            "json": "Pass global --json for stable camelCase JSON on stdout. With --json, command errors are JSON on stderr.",
        },
        "exitCodes": [
            { "code": 0, "kind": "ok", "meaning": "success" },
            { "code": 1, "kind": "runtime", "meaning": "validation, SQL, IO, or unsupported operation failure" },
            { "code": 1, "kind": "external_identity_conflict", "meaning": "a person/org external identity matched an active record but conflicted with incoming email, domain, or normalized name" },
            { "code": 3, "kind": "not_found", "meaning": "requested record was not found" },
            { "code": 4, "kind": "no_database", "meaning": "database is missing or unusable" },
        ],
        "recordKinds": [
            "person",
            "organization",
            "project",
            "task",
            "document",
            "interaction",
            "asset",
            "memory",
            "interaction_transcript",
            "ai_note",
            "extracted_fact",
            "organization_profile",
        ],
        "linkSyntax": {
            "format": "kind:id",
            "acceptedKinds": ["person", "organization", "org", "project", "task", "document", "doc", "interaction"],
            "examples": ["person:01ABC", "project:01XYZ", "task:01TODO"],
        },
        "evidenceSyntax": {
            "format": "record_type:id#chunk_index or record_type:id~quote",
            "acceptedRecordTypes": ["person", "organization", "organization_profile", "project", "task", "document", "interaction", "interaction_transcript", "ai_note", "extracted_fact", "memory", "asset"],
            "aliases": { "doc": "document", "org": "organization" },
            "examples": ["document:01ABC#0", "interaction_transcript:01XYZ~\"ship the credential flow\""],
        },
        "sources": {
            "builtInSlugs": [
                "manual",
                "agent",
                "file",
                "gmail",
                "google_people",
                "google_calendar",
                "google_meet",
                "zoom",
                "granola",
                "reflect_notes",
                "public_web",
                "ai_extraction",
            ],
            "identityRule": "Use --source plus --external-id for idempotent provider imports. For people and organizations, --external-id must identify that person/org itself (for example contact id or stable org id), not a source email thread, message, meeting, event, or document id.",
        },
        "writeRules": [
            "Search before writing likely duplicates.",
            "Prefer typed fields over burying structure in notes/body text.",
            "Reuse and link existing people, organizations, projects, and tasks when possible.",
            "Projects are user-agreed structure: create them only after explicit user sign-off, otherwise link existing projects or suggest inferred candidates.",
            "Preserve provider provenance with --source, --external-id, and --original-url.",
            "Never reuse a source record id as a person/org --external-id. If no stable participant/org upstream id exists, omit --external-id and rely on email/domain/name dedupe.",
            "Do not create people for every raw sender or attendee; preserve unresolved handles with --participant.",
            "Before final backfill reporting, run import participants audit, promote recurring real people, and rerun it with --fail-on-promote-candidates.",
            "Use --text-file or --text-file - for large source bodies. Imported source records must store complete local readable evidence; do not redact imported body text.",
            "If a source record is too sensitive or not worth storing, skip the whole record and ledger it instead of importing a partial redaction.",
            "Concise summaries belong in summary or ai-note records, not as replacements for source body text.",
            "When a newer source clearly advances an existing task, use `tasks update` with evidence instead of leaving stale task wording. Create a new task for clear missing follow-ups; keep suggestions for uncertain task edits.",
        ],
        "commands": contract_commands(),
        "examples": contract_examples(),
    }))
}

fn contract_commands() -> Value {
    let mut commands = serde_json::Map::new();
    let sections = [
        contract_commands_read(),
        contract_commands_write(),
        contract_commands_cleanup(),
        contract_commands_intelligence(),
    ];
    for section in sections {
        if let Value::Object(map) = section {
            commands.extend(map);
        }
    }
    Value::Object(commands)
}

fn contract_commands_read() -> Value {
    json!({
        "status": {
            "usage": "brain --json status",
            "returns": "database path, existence, and schema version",
        },
        "doctor": {
            "usage": "brain --json doctor",
            "returns": "database health and expected schema version",
        },
        "search": {
            "usage": "brain --json search <query> --limit 20",
            "returns": "ranked navigational records with kind, id, title, snippet, and score",
            "use": "Use for quick lookup/navigation. Use retrieve + get-records for grounded agent answer context.",
        },
        "embed": {
            "usage": "brain --json embed [--status] [--batch-size 64] [--limit <n>] [--rebuild]",
            "returns": "incremental local embedding backfill summary (modelId, embedded, skipped, pruned, remaining, totalChunks, coveragePct, elapsedMs) or read-only --status summary",
        },
        "retrieve": {
            "usage": "brain --json retrieve [query] [--record-type <type>...] [--kind <interaction-kind>...] [--person <name-or-id>] [--project <name-or-id>] [--after <iso|date>] [--before <iso|date>] [--sort relevance|recency] [--limit 20] [--max-per-record <n>]",
            "returns": "chunk-oriented hits with recordType, recordId, recordRef, chunkId, chunkIndex, title, date, snippet, score, mode (hybrid|lexical|browse), and semanticAvailable. Pass --lexical-only to force FTS5-only retrieval.",
            "use": "Agent grounding path over universal content_chunks. Supports per-record diversity capping, quote-normalized deduplication, stopword-aware relaxed lexical fallback, and --person/--project filtering. To list recent records, omit query and pass filters such as --record-type interaction --kind email --sort recency --after YYYY-MM-DD.",
        },
        "getRecords": {
            "usage": "brain --json get-records <recordType:id>... [--chunk <chunk-id>...] [--max-chars 4000]",
            "returns": "bounded record context: found, title, date, metadata object, chunks with text, and truncated",
            "use": "Call after retrieve. Pass chunk ids from retrieve to focus the returned context around matching chunks.",
        },
        "show": {
            "usage": "brain --json show <person|organization|project|task|asset> <id-or-name>",
            "returns": "core typed fields for one visible/top-level record (including explicit person relationships on `show person`). For person, organization, and project, accepts exact ID or case-insensitive name/prefix/substring lookup. This is not the universal agent grounding path.",
        },
        "intro": {
            "usage": "brain --json intro <target> [--kind person|organization] [--max-hops 2] [--limit 10]",
            "returns": "ranked warm-intro paths from self to a target person or organization (`selfId`, `target`, `maxHops`, `count`, `paths` with hop-by-hop tie strength scores and evidence).",
            "use": "Find direct contacts and 2-hop/3-hop warm introductions using explicit person relationships, small-group interactions, shared organizations, and shared projects.",
        },
    })
}

fn contract_commands_write() -> Value {
    json!({
        "addPerson": {
            "usage": "brain --json add person --full-name <name> [--email <email>...] [--phone <phone>...] [--source <slug> --external-id <id>]",
            "dedupe": "external identity, then email handle, then normalized name",
        },
        "addPersonFromEmail": {
            "usage": "brain --json add person-from-email --full-name <display> --email <email> --source gmail --external-id <message-id>",
            "purpose": "Safely create people from untrusted sender/display-name pairs; machine senders are skipped with reasonCodes.",
        },
        "addRelationship": {
            "usage": "brain --json add relationship --from <person> --to <person> --kind <kind> [--direction undirected|directed] [--strength 1..5] [--confidence 0..1] [--started-on YYYY-MM-DD] [--ended-on YYYY-MM-DD] [--notes <text>] [--source <slug>] [--evidence <record:id|chunk:id>]",
            "purpose": "Record or upsert an explicit durable person-to-person relationship (e.g. close_friend, friend, spouse, partner, family, cofounder, colleague, former_coworker, classmate, neighbor, advisor, investor, mentor, reports_to, introduced_by, knows). Undirected pairs are canonicalized (`from < to`) and upserted on `(from, to, kind)`. Directed conventions: introduced_by (introduced -> introducer), reports_to (subordinate -> manager), advisor (advisor -> advisee), investor (investor -> founder), mentor (mentor -> mentee).",
        },
        "addDocument": {
            "usage": "brain --json add document --title <title> (--text <text>|--text-file <path|->) [--source <slug> --external-kind <kind> --external-id <id>] [--original-path <path>] [--original-url <url>] [--link kind:id...]",
            "useFor": ["reference notes", "PDF text", "webpages", "receipts", "long-form material"],
        },
        "addInteraction": {
            "usage": "brain --json add interaction --kind <kind> --title <title> [--text <text>|--text-file <path|->] [--metadata-json <json>|--metadata-json-file <path|->] [--event-json <json>|--event-json-file <path|->] [--occurred-at <iso>] [--ended-at <iso>] [--location <label>] [--source <slug> --external-id <id>] [--original-url <url>] [--participant 'role:Name <email>'...] [--self-participant 'role:Name <email>'...] [--link kind:id...] [--replace-body|--refresh]",
            "kinds": ["note", "meeting", "call", "email", "message", "event"],
            "bodyText": "Imported source records need full readable body text when the source has readable content. Use import finalize --raw-text-unavailable only after a good-faith fetch proves raw text is unavailable.",
            "metadataJson": "Raw provider payload JSON stored on interactions.metadata_json. Do not duplicate the full payload in event child tables.",
            "eventJson": {
                "validOnlyWith": "--kind event",
                "sections": ["details", "booking", "lodgingStay", "flightSegments"],
                "detailsSubtype": ["flight", "lodging", "dining_reservation", "transport", "travel_block", "appointment", "generic"],
                "reimport": "On source-backed reimport, supplied details, booking, and lodgingStay sections are upserted; supplied flightSegments replace existing segments.",
            },
            "freshness": "On a source-backed re-import (e.g. a Gmail thread body), a matched record returns bodyChanged:true when the upstream body differs from the stored one. Pass --refresh to re-digest only when it changed (a no-op otherwise), or --replace-body to always re-chunk.",
            "kindGuidance": "Use event for travel, lodging, reservations, reminders, and all-day schedule blocks even if they have attendees. Use meeting for people-centered appointments.",
            "calendarMapping": {
                "start": "--occurred-at",
                "end": "--ended-at",
                "typedDetails": "--event-json or --event-json-file",
                "rawProviderPayload": "--metadata-json or --metadata-json-file",
                "venueOrAddress": "--location",
                "providerUrl": "--original-url",
                "attendees": "--participant",
                "selfAttendees": "--self-participant",
                "knownPeople": "--link person:<id> or matching participant email",
                "notes": "Calendar placeholders such as 'see Gmail for details' are incomplete unless the importer fetches the linked Gmail source or uses --raw-text-unavailable with a ledger note.",
            },
        },
        "importInteraction": {
            "usage": "brain --json import interaction <same args as add interaction>",
            "purpose": "Preferred source-led import alias for interactions.",
        },
        "importDocument": {
            "usage": "brain --json import document <same args as add document>",
            "purpose": "Preferred source-led import alias for documents.",
        },
        "importTranscript": {
            "usage": "brain --json import transcript --interaction <id> (--text <text>|--text-file <path|->) [--source <slug> --external-kind transcript --external-id <id>] [--language <code>] [--segments-json <json>]",
            "purpose": "Store full raw transcript text for an interaction and create universal retrieval chunks.",
        },
        "importFinalize": {
            "usage": "brain --json import finalize --record <kind:id> [--raw-text-unavailable] [--no-entities] [--no-project-or-task-link] [--no-derived-actions] [--no-extracted-facts]",
            "returns": "complete flag plus missing staged-import requirements; complete records get finalized provenance.",
        },
        "importAudit": {
            "usage": "brain --json import audit --limit 100",
            "returns": "recent incomplete documents/interactions and their missing stages.",
        },
        "importParticipantsAudit": {
            "usage": "brain --json import participants audit [--source <slug>] [--min-count <n>] [--limit <n>] [--fail-on-promote-candidates]",
            "returns": "unresolved interaction participant groups with counts, sources, first/latest interaction, sample titles, and recommendation promote|skip|review.",
        },
        "importParticipantsPromote": {
            "usage": "brain --json import participants promote --handle <email> --full-name <name> [--headline <text>] [--org <name>] [--org-domain <domain>] [--title <title>] [--current]",
            "purpose": "Create or reuse a person for a real participant, attach the email if safe, relink matching participant rows, and refresh relationship recency.",
        },
        "addAsset": {
            "usage": "brain --json add asset --file <path> --link <kind:id> [--role attachment|avatar|logo|screenshot|source_file]",
            "purpose": "Copy bytes into the managed assets directory and link them to a typed record.",
        },
        "addOrganization": {
            "usage": "brain --json add organization --name <name> [--domain <domain>] [--kind <kind>] [--headline <one-line>] [--website <url>] [--industry <industry>] [--location <loc>] [--source <slug> --external-id <id>]",
            "dedupe": "external identity, then normalized name, then normalized domain (www-stripped)",
        },
        "addProject": {
            "usage": "brain --json add project --name <name> [--status active|waiting|paused|done] [--kind <kind>] [--summary <summary>] [--source <slug> --external-id <id>] [--link kind:id...]",
            "purpose": "Create or enrich a durable project only after the user has explicitly agreed to the project boundary. Without user sign-off, link existing projects or use suggest project for inferred candidates.",
            "dedupe": "external identity, then normalized name",
        },
    })
}

fn contract_commands_cleanup() -> Value {
    json!({
        "repairPersonEmailMove": {
            "usage": "brain --json repair person-email move --email <email> --from <person-id> --to <person-id> [--relink-participants]",
            "purpose": "Move an email handle between existing people and optionally relink matching participant rows.",
        },
        "repairPersonPhoneMove": {
            "usage": "brain --json repair person-phone move --phone <phone> --from <person-id> --to <person-id> [--relink-participants]",
            "purpose": "Move a phone handle between existing people and optionally relink matching phone-like participant rows.",
        },
        "repairParticipantsRelink": {
            "usage": "brain --json repair participants relink --handle <email|phone> --person <person-id> [--from-person <person-id>] [--force]",
            "purpose": "Relink unresolved participant rows for one handle to an existing person. Use --from-person to move rows from a wrong person; add --force only when the target is already linked and duplicate participant rows must be merged.",
        },
        "repairChunksDedupeExact": {
            "usage": "brain --json repair chunks dedupe-exact [--record <kind:id>...] [--apply]",
            "purpose": "Preview by default, or transactionally remove later byte-identical content chunks while preserving durable source bodies, repointing citations to the earliest exact chunk, retaining unique chunk ids, and pruning duplicate embeddings.",
            "safety": "Back up the whole brain folder before --apply. Re-running --apply is a no-op once exact duplicates and stale hashes are repaired.",
        },
        "mergePerson": {
            "usage": "brain --json merge person --from <source-person-id> --to <target-person-id> [--dry-run] [--reason <text>]",
            "purpose": "Move duplicate person links and handles onto the canonical target, then archive the source. --dry-run reports the merge plan without writes.",
        },
        "archive": {
            "usage": "brain --json archive person <id> --reason <text> | brain --json archive organization <id> --reason <text> | brain --json archive interaction <id> [--reason <text>] | brain --json archive document <id> [--reason <text>]",
            "purpose": "Soft-archive mistaken person, organization, interaction, or document records and write archive provenance. Organization archive blocks while current active affiliations remain; interaction/document archive also cleans chunk embeddings/vectors.",
        },
        "unlink": {
            "usage": "brain --json unlink <kind:id> <kind:id> --reason <text> [--kind <relationship-kind>] [--relationship-id <id>]",
            "purpose": "Remove a typed relationship, such as a mistaken person-person relationship (pass --kind or --relationship-id when multiple relationships exist between the pair), person-organization affiliation, or wrong person/document/task/project link.",
        },
        "personMaintenance": {
            "usage": "brain --json person rename <id> --full-name <name> | brain --json person email add|remove <id> --email <email> | brain --json person phone add|remove <id> --phone <phone>",
            "purpose": "Maintain an existing person after dedupe finds a canonical record.",
        },
        "enrichPerson": {
            "usage": "brain --json enrich person <id> [--headline <headline>] [--summary <summary>] [--city <city>] [--timezone <tz>] [--current-title <title>] [--role-family <family>] [--seniority <level>]",
            "purpose": "Update rich person profile fields and regenerate person chunks.",
        },
        "enrichOrganization": {
            "usage": "brain --json enrich organization <id> [--headline <headline>] [--summary <summary>] [--website <url>] [--industry <industry>] [--one-line-description <text>] [--why-it-matters <text>] [--source-urls-json <json>]",
            "purpose": "Update organization profile fields and optionally write an organization_profiles enrichment row.",
        },
        "addPersonAffiliation": {
            "usage": "brain --json add person --full-name <name> --org <org-name> [--org-domain <domain>] [--title <title>] [--current]",
            "purpose": "On person create/enrich, find-or-create the employer org and upsert an affiliation. --current marks the single current employer and sets people.current_organization_id. person-from-email accepts the same --org/--org-domain/--title/--current plus --headline/--phone/--location.",
        },
        "affiliate": {
            "usage": "brain --json affiliate --person <person-id> --org <org-id> [--title <title>] [--department <dept>] [--role <role>] [--role-family <family>] [--seniority <level>] [--current] [--primary]",
            "purpose": "Link an existing person to an existing organization; deduped by (person, org).",
        },
        "suggest": {
            "usage": "brain --json suggest project --title <name> [--rationale <r>] [--link interaction:<id>...] | suggest organization --title <name> [--domain <d>] | suggest list [--status open] | suggest accept <id> | suggest dismiss <id>",
            "purpose": "Durable curation queue for inferred or not-yet-approved structure, such as a possible project boundary or high-impact organization. Accepting performs the typed write and relinks the cited records; dismissals persist so a proposal is never re-raised.",
            "kinds": ["create_project", "create_organization"],
        },
    })
}

fn contract_commands_intelligence() -> Value {
    json!({
        "addTask": {
            "usage": "brain --json add task --title <title> [--due-at <iso>] [--link kind:id...] [--evidence record_type:id#0] [--assignee <person-id>...]",
            "assigneeFlag": "Use --assignee <person-id> (repeatable) to mark someone as responsible for the task. Creates a task_people row with role='assignee'. Distinct from generic --link person:<id> which creates a generic person link.",
        },
        "tasksUpdate": {
            "usage": "brain --json tasks update <task-id> [--title <title>] [--description <text>] [--status open|in_progress|waiting|blocked|done|cancelled] [--due-at <iso>] [--scheduled-for <date>] [--link kind:id...] --evidence record_type:id#0",
            "purpose": "Evidence-backed maintenance for existing tasks when an imported source clearly advances the task state. Interaction links also fill origin_interaction_id when blank.",
            "requiresEvidence": true,
        },
        "tasksComplete": {
            "usage": "brain --json tasks complete <task-id> --evidence record_type:id#0",
            "purpose": "Mark an existing task done with source evidence and a completed_at timestamp.",
            "requiresEvidence": true,
        },
        "addAiNote": {
            "usage": "brain --json add ai-note --kind <summary|action_items|decisions|risks|highlights|coaching|other> (--interaction <id>|--document <id>|--subject <kind:id>) (--text <text>|--text-file <path|->) [--upsert] [--evidence record_type:id#0]",
            "purpose": "Store narrative AI artifacts separately from raw evidence. Identical anchor+kind+title+content repeats are no-op duplicates; pass --upsert to update matching anchor+kind+title in place.",
        },
        "brief": {
            "usage": "brain --json brief get [--date YYYY-MM-DD] | brain --json brief set (--text <text>|--text-file <path|->) [--date YYYY-MM-DD] [--title <title>] [--model <model>]",
            "purpose": "Read or upsert the daily_brief AI note keyed by YYYY-MM-DD so headless automations update the exact record shown on Desktop Today.",
        },
        "maintenance": {
            "usage": "brain --json maintenance health | dedupe-notes [--dry-run] [--all-matching-titles] | stale-tasks [--older-than-days 30] [--include-with-due] [--project <name>] [--archive --reason <text>] [--dry-run] | clean-quotes [--dry-run] | index-tasks [--dry-run] | refresh-recency [--dry-run] | vacuum",
            "purpose": "Inspect DB health, source freshness, embedding coverage, remove duplicate AI notes or deeply quoted email noise chunks, backfill task chunks, recalculate people.last_interaction_at caches, triage stale tasks, and reclaim SQLite space.",
        },
        "mcp": {
            "usage": "brain [--brain <dir>] mcp",
            "purpose": "Run a native stdio MCP (Model Context Protocol) JSON-RPC 2.0 server exposing Local Brain tools and resources.",
        },
        "addFact": {
            "usage": "brain --json add fact --subject <kind:id> --key <key> (--value-text <text>|--value-json <json>) [--source-record <kind:id>] [--source <slug> --external-kind <kind> --external-id <id> [--refresh]] [--confidence <0..1>] [--evidence record_type:id~\"quote\"]",
            "purpose": "Append a structured claim without automatically promoting it to memory. Source-keyed facts are idempotent; pass --refresh to update that same imported fact.",
        },
        "promoteFact": {
            "usage": "brain --json promote fact <fact-id> --memory-kind <kind>",
            "purpose": "Promote a selected extracted fact into a curated hidden memory using the fact value as the memory claim.",
        },
        "tag": {
            "usage": "brain --json tag ensure --name <name> [--slug <slug>] | brain --json tag attach --tag <id|slug|name> --record <kind:id>",
            "purpose": "Ensure tags and attach them to typed records.",
        },
        "remember": {
            "usage": "brain --json remember --kind <fact|preference|decision|commitment|instruction|risk|idea> --claim <atomic claim> --link kind:id... [--evidence record_type:<id>#<chunk>|record_type:<id>~\"quote\"]",
            "rule": "Memories should be atomic and linked to visible evidence records.",
            "evidence": "Cite a universal content chunk by index (#0) or by a quote substring (~\"a phrase\") resolved against the record's chunks at write time, so you need not know chunk boundaries. Works for `remember`, `add task`, `tasks update`, `tasks complete`, `add ai-note`, and `add fact`.",
        },
        "self": {
            "usage": "brain --json self show | brain --json self set --full-name <name> [--email <email>...] [--phone <phone>...]",
            "purpose": "Show or set the single is_self person and its known handles. Registered emails/phones auto-resolve the user as an interaction participant without --self-participant.",
        },
        "today": {
            "usage": "brain --json today",
            "returns": "AI-ready daily brief context: generatedAt, date, userName, task buckets, waitingItems, recentInteractions (<= now), upcomingEvents (next 14 days), recentChanges, relationshipContext, activeProjects, latestDailyBrief, health, and counts",
        },
        "calendar": {
            "usage": "brain --json calendar [--after YYYY-MM-DD] [--before YYYY-MM-DD] [--limit 30] [--query <substring>] [--source auto|live|db] | brain --json calendar calendars",
            "returns": "chronological ascending events and meetings (live macOS EventKit when enabled & authorized, else SQLite database fallback) with calendarSource, location, start/end, CRM-resolved participants, summary/excerpt, and structured booking/lodging/flight metadata",
        },
        "reportDaily": {
            "usage": "brain --json report daily",
            "returns": "Same AI-ready daily brief context as `brain --json today`; use this from external agents that want to generate the narrative brief outside Tauri.",
        },
        "tasksPlanDay": {
            "usage": "brain --json tasks plan-day --limit 25",
            "returns": "prioritized open task list",
        },
        "changes": {
            "usage": "brain --json changes --since <iso> --limit 50",
            "returns": "recently updated visible records",
        },
        "importContext": {
            "usage": "brain --json import-context [--limit 50]",
            "returns": "one-call read-first context for an import: self (with `configured` flag), sources, existing projects and organizations to link (capped by --limit), openSuggestions, per-source import watermarks (imports[].latestAt), and counts",
            "use": "Run this first when importing. Honors query-before-write: link existing projects/orgs instead of forking, skip re-proposing open suggestions, and resume incrementally from imports[].latestAt.",
        },
        "graph": {
            "usage": "brain --json graph --center self",
            "returns": "typed user-centered graph nodes (with `relationshipStrength` on person nodes) and edges (including explicit `relationship` edges from `person_relationships` and non-broadcast interaction edges)",
        },
    })
}

fn contract_examples() -> Value {
    json!([
        {
            "name": "calendarEvent",
            "command": "brain --json add interaction --kind event --title 'Calendar: Stay at Louma' --occurred-at 2026-07-09 --ended-at 2026-07-12 --location 'Louma Country Shepherds Hut' --source google_calendar --external-id 3p20rd --original-url 'https://www.google.com/calendar/event?eid=...' --participant 'organizer:Alice Wyatt <alice@example.com>' --self-participant 'attendee:You <alex@example.com>'",
        },
        {
            "name": "email",
            "command": "brain --json add interaction --kind email --title 'Email from Maya' --occurred-at 2026-06-19T10:00:00Z --source gmail --external-id msg-123 --participant 'from:Maya Chen <maya@example.com>' --text-file body.txt",
        },
        {
            "name": "dailyAutomation",
            "commands": [
                "brain --json today",
                "brain --json tasks plan-day --limit 25",
            ],
        },
    ])
}
