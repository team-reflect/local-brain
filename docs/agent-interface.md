# Agent Interface

Local Brain is primarily operated by local agents through the `brain` CLI and
local agent skill. The desktop UI is for browsing, correction, inspection, Chat,
and demonstration; agents should not scrape it.

The CLI is provider-neutral. Gmail, Granola, Reflect notes, Calendar, contacts,
and other upstream systems are fetched by external tools or agent code, then
translated into generic Local Brain commands.

## Bundled Skills And Onboarding

The desktop app's guided onboarding flow (and **Settings -> CLI & agents**)
installs the `brain` CLI into `~/.local/bin/brain`, installs four managed agent
skills into `~/.agents/skills`, and helps users configure recurring sync:

- [`brain`](../skills/brain/SKILL.md): core CLI read, retrieval, staged import,
  entity enrichment, citation, and repair playbook (plus auto-synced
  `brains.json`).
- [`brain-backfill`](../skills/brain-backfill/SKILL.md): source-led first-run
  and historical import workflow with auditable pass ledgers and participant
  normalization.
- [`brain-sync`](../skills/brain-sync/SKILL.md): recurring two-stage daily sync
  playbook covering incremental delta ingest, local embeddings, focused
  synthesis, task reconciliation, brief persistence, and scheduler setup.
- [`brain-task-review`](../skills/brain-task-review/SKILL.md): full-backlog
  task reconciliation with evidence-backed closures and readback coverage
  audits.

## Guided imports and daily reports

Onboarding suggests a local folder and remembers setup choices per brain on
this Mac. Unsaved name and address edits stay in the local setup draft until
Continue validates them, saves the profile to SQLite and clears those edits.
The assistant choice formats the handoff. Detecting Antigravity checks
standard app locations only. It does not sign in, configure Ask, grant access
or inspect tasks.

Sources start unchecked. With at least one source the default request is
daily at 07:45 in the computer's time zone. Review supports an explicit time
and zone. No selection produces no instructions. One-time imports exclude
scheduling. Copying a request only starts local observation of new source
identities. Counts reflect matching, unarchived parent records first linked
since handoff, restricted to the chosen directory for files. Other importers
can also contribute records. Only the agent can confirm full coverage.

Before writing or scheduling, the agent confirms access, accounts, allowed
task sources, history, folders and project boundaries. It checks for existing
jobs and reports the saved schedule and next run separately from the import.
An existing Antigravity task can instead be kept after a manual destination
check, with no installer, new handoff or scheduler changes.

When permitted, a daily agent may publish the [version 1 report](../skills/brain-sync/SKILL.md#run-report)
in `.local-brain/sync-report.json`. The desktop reads only that optional
file in the active brain, up to 32 KiB. It checks the folder, timestamps,
per-source results, task audit and brief readback. A blocked source or
incomplete check prevents a complete result. A report becomes overdue one
hour after its stated next run. Missing reports without a known due time
leave the run unverified. Reports are diagnostic and never advance import
checkpoints.

## Principles

- Query before writing.
- Use typed records: people, organizations, projects, tasks, documents,
  interactions, transcripts, AI notes, extracted facts, memories, assets, and
  tags.
- Preserve source identity with `--source`, `--external-kind`, `--external-id`,
  and `--original-url` where available.
- For people and organizations, use `--external-id` only when it identifies the
  person/org itself. Source record ids such as email threads, messages, meetings,
  events, and notes belong on documents/interactions, not entities.
- Keep stdout as data and stderr as diagnostics. Use global `--json` for stable
  machine output and JSON errors.
- Store complete local readable evidence before summaries. Never redact an
  imported source body; if a source record is too sensitive or not worth storing,
  skip the whole record and ledger the reason.
- Store AI narratives as `ai_notes`, not as replacements for source text.
- Treat extracted claims as facts first; promote only durable, useful claims to
  memories.
- Cite exact evidence chunks when creating tasks, facts, AI notes, and memories.
- Create projects only after explicit user agreement; otherwise link existing
  projects or suggest inferred project candidates.
- Treat `brain --json contract` as the discoverable source of truth for command
  shapes, exit codes, source slugs, and link syntax.

## Read Commands

```bash
brain --json contract
brain --json doctor
brain path
brain --json import-context --limit 200
brain --json search "revised budget"
brain --json search "#travel"
brain --json retrieve "revised budget" [--person "Alice Wyatt"] [--project "House"] [--max-per-record 1]
brain --json retrieve --record-type interaction --kind email --sort recency --after 2026-06-01
brain --json get-records interaction:<id> --chunk <chunk-id>
brain --json show person "Alice Wyatt"
brain --json calendar [--after YYYY-MM-DD] [--before YYYY-MM-DD] [--limit 30] [--query <substring>]
brain --json today
brain --json report daily
brain --json brief get [--date YYYY-MM-DD]
brain --json brief set --text-file brief.md [--date YYYY-MM-DD]
brain --json maintenance health
brain --json tasks plan-day --limit 25
brain --json graph --center self
brain --json intro "Sarah Lin" [--kind person|organization] [--max-hops 2] [--limit 10]
brain --json suggest list
brain --json import audit --limit 100
brain mcp
```

Use `brain import-context` at the start of an import. It returns self identity,
registered sources, existing projects and organizations, open suggestions, import
watermarks, and counts.

`brain today` and `brain report daily` return the AI-ready daily brief context in
one call: generated timestamp, local date, self display name, task buckets,
waiting items, `upcomingEvents` (next 14 days, chronological ascending), recent
write-time changes, relationship hints, active projects, `latestDailyBrief`, a
compact `health` summary (active recurring stale sources, unembedded chunks,
stale tasks, duplicate AI notes, unresolved participants), counts, and recent
interactions (up to `now`) with source, participant, summary, and readable
excerpt fields when imported source text is available. Use `brain calendar` to
list upcoming events and meetings chronologically with structured booking,
lodging, and flight metadata. Its date-only bounds are local days and include
events already in progress. With one bound given, the other defaults to 14 days
from it, or to today for a future `--before`. All-day events report `YYYY-MM-DD`
dates instead of timestamps. External agents can use `brain --json report
daily` as the complete context payload for generating a narrative daily brief
outside Tauri, and persist it via `brain --json brief set --text-file brief.md`
(keyed by `YYYY-MM-DD`, matching Desktop Today).

Keep the saved Markdown to one to three independent sentences on separate
lines, with at most 75 words total. Explain what changed or why timing
matters. Today already displays the lists. End each line with the supporting
`[[record:<kind>:<id>]]` citations, using exact SQLite IDs for `task`,
`interaction`, `document`, `person`, `organization` or `project`. Include the
task reference when recommending an action. These references travel with
the Markdown on readback. Today groups them into one Sources disclosure and
hides lines whose cited tasks have all closed, without rewriting the note.
Older free-form Markdown remains readable.

`brain show <kind> <id-or-name>` resolves `person`, `organization`, and `project`
by exact ID first, then case-insensitive exact name/preferred-name/email/domain,
then prefix/substring match (preferring active records with most recent activity).

## Native MCP Server

Run `brain mcp` (with `--brain <dir>`, `$BRAIN_ROOT`, or falling back to the
active entry in `~/.agents/skills/brain/brains.json`) to serve MCP JSON-RPC 2.0
over stdin/stdout. Diagnostics go to stderr. The server opens and migrates
the database at startup. The hints in `tools/list` describe individual tool
calls and do not enforce permissions.

- **Read-only** tools advertise `annotations.readOnlyHint: true`. They are
  `brain_get_records`, `brain_search`, `brain_show` (ID or name), `brain_today`,
  `brain_calendar`, `brain_brief_get`, `brain_health`, `brain_tasks_list` and
  `brain_intro_paths`. Calendar and Today can read authorized EventKit data.
- **Retrieval** supports `person`, `project` and `maxPerRecord`. Semantic
  search can download a model and remove older cached models, so
  `brain_retrieve` has no read-only hint even when called with `lexicalOnly`.
- **Writes** include `brain_tasks_add`, `brain_tasks_update`,
  `brain_tasks_complete`, `brain_remember` and `brain_add_relationship`.
  These tools have no read-only hint. They reject unknown argument names.
- An argument of the wrong type is an `isError` result that names it.
- **Resources** include `brain://today`, `brain://projects` and `brain://health`.

## Maintenance Commands

```bash
brain --json maintenance health
brain --json maintenance dedupe-notes [--dry-run] [--all-matching-titles]
brain --json maintenance clean-quotes [--dry-run]
brain --json maintenance index-tasks [--dry-run]
brain --json maintenance refresh-recency [--dry-run]
brain --json maintenance stale-tasks [--older-than-days 30] [--include-with-due] [--project <name>] [--archive --reason "..."] [--dry-run]
brain --json maintenance vacuum
```

`brain maintenance dedupe-notes` keeps the newest copy and moves citations, tags,
and links to it. An older note stays when another record cites text the kept note
does not have (`notesKeptForCitations`). `--all-matching-titles` ignores content
only for notes that have a title.

`brain maintenance stale-tasks` skips tasks with a due date and tasks scheduled
after the staleness cutoff unless `--include-with-due` is passed.

`brain maintenance clean-quotes` removes chunks that are only quoted email reply
noise (and their embeddings/vectors) while preserving any chunk referenced by
`evidence_refs`. `brain maintenance index-tasks` backfills `content_chunks` for
active tasks that do not have chunks yet (new and updated tasks are automatically
chunked on write). `brain maintenance refresh-recency` recalculates
`people.last_interaction_at` from `MAX(COALESCE(i.occurred_at, i.created_at))`
across non-archived past/current linked interactions.

Use `brain --json add ai-note --upsert` to update an existing AI note in place
when the anchor, kind, and title match (exact identical repeats are returned as
no-op duplicates even without `--upsert`). Pass `--strip-quoted-replies` on
`brain import interaction` or `brain add interaction` to remove nested email
reply chains before chunking. `brain repair participants relink` also accepts
opaque messaging handles (`@lid`, `@s.whatsapp.net`, `@g.us`, `@broadcast`) and
usernames.

`brain search` mirrors the desktop palette's local lexical search for quick
lookup/navigation. Ordinary text searches record names/titles, document and
interaction FTS, assets, chunked content, and matching tag names or slugs. A
`#tag-slug` token is an exact tag filter; multiple `#tag` tokens are ANDed. Tags
with spaces remain searchable by plain text, while precise filters should use the
tag slug. `brain tag ensure --name` reuses a tag spelled the same way apart from
case and separators; a different name whose slug is taken gets a numbered slug.
Pass `--slug` to rename the tag that has it.

For grounded agent answers, use the two-step `retrieve` / `get-records` path.
`brain retrieve` searches universal `content_chunks` and returns chunk-oriented
hits with `recordType`, `recordId`, `recordRef`, `chunkId`, `chunkIndex`, title,
date, snippet, and score. Then call `brain get-records <recordRef> --chunk
<chunkId>` to load the title, date, and bounded chunk text. To browse recent
records, omit the query and pass structural filters such as
`--record-type interaction --kind email --sort recency --after 2026-06-01`.
Date arguments must be `YYYY-MM-DD` or an ISO-8601 timestamp. Except for
`brain calendar`, a date without a time is a UTC day.

## Write Phases

Source-led imports should move through explicit phases:

```bash
brain --json import interaction ...
brain --json import document ...
brain --json import transcript --interaction <id> --text-file transcript.txt ...
brain --json enrich person <id> ...
brain --json enrich organization <id> ...
brain --json add ai-note ...
brain --json add fact ...
brain --json promote fact <fact-id> --memory-kind <kind>
brain --json tag ensure --name "Picardo"
brain --json tag attach --tag picardo --record interaction:<id>
brain --json import participants audit --min-count 2
brain --json import finalize --record interaction:<id>
```

The older `brain add document` and `brain add interaction` commands remain valid
aliases for direct typed writes. Prefer `brain import ...` in import harnesses so
the staged workflow is obvious in logs.

Use `brain add project` only after the user has agreed to the project boundary:

```bash
brain --json add project --name "House" \
  --summary "Renovation and property work for 701 W Elizabeth St and 700 Jewell St"
```

For imported follow-ups, keep tasks evidence-backed and current:

```bash
brain --json add task --title "Reply to Scott Shreeve about his Picardo feedback" \
  --link person:<id> --link interaction:<id> \
  --evidence interaction:<id>~"Scott signed up for Founder Mode"

brain --json tasks update <task-id> \
  --title "Confirm Asset in Motion luggage quote and transfer plan with Janine" \
  --description "Waiting for Janine to confirm the quote after Alex sent luggage details." \
  --status waiting \
  --link interaction:<id> \
  --evidence interaction:<id>~"four metal RIMOWA cases"

brain --json tasks complete <task-id> \
  --evidence interaction:<id>~"transfer was handled"
```

Create a task when a source clearly introduces a missing follow-up. Use
`brain --json tasks update` when a newer source clearly advances an existing
task. Use suggestions or human review for uncertain edits, priority changes,
splits, and completion without explicit source evidence.

## Recurring Task Reconciliation

Daily imports (see [`brain-sync`](../skills/brain-sync/SKILL.md)) must review the full active backlog after storing fresh evidence,
including undated and waiting tasks. Match new actions against existing active and
terminal tasks by obligation and source context before creating records. Repeated
alerts should refresh a canonical task; different invoices or periods stay distinct.

Complete tasks when evidence establishes their outcome. Cancel tasks when source
context establishes that they were abandoned, superseded, or tied solely to an
expired opportunity. Age or an overdue date alone is not completion. Consolidate
confirmed duplicates by preserving source links/evidence on the canonical task and
cancelling the others with its ID and the reason in their descriptions.

The bundled [Task Reconciliation skill](../skills/brain-task-review/SKILL.md)
includes a Python 3 stdlib helper for complete read-only SQLite snapshots and
coverage/readback checks. Settings -> CLI & agents installs both the skill and
its helper at `~/.agents/skills/brain-task-review`, detects missing/outdated
helpers, and preserves customized files. Manual installs must copy the entire
skill directory including `scripts/`. Writes continue through `brain tasks update` / `brain tasks complete`. Private snapshots
and per-task ledgers belong in import scratch artifacts, not the repository.

Record every initial and newly created task's disposition and sources checked.
Audit missing coverage, changed state, unresolved source gaps, and actual final
statuses before regenerating the brief. `import audit` checks import completeness;
`tasks plan-day` is a prioritized view. Neither verifies task reconciliation.

## Identity And Provenance

Source-backed imports should pass `--source`, `--external-kind`, and
`--external-id` whenever the upstream system has a durable identifier. That
triple is stored in `external_identities` and is the dedupe key for re-imports.
For person and organization writes, that identifier must be the upstream
identity of the person/org itself, such as a contact id, normalized domain, or
stable organization id. Do not reuse the source record id that merely mentioned
the person/org.

When a person/org external identity matches an active record but the incoming
email, domain, or normalized name conflicts, the CLI returns JSON error kind
`external_identity_conflict` with `existingRecordId` and `conflictingFields`.
Treat that as an import bug or repair task, not as a reason to force enrichment.

One `(source, kind, external id)` triple names one record. When an active record of
another type already owns it, for example a meeting and its notes document both
imported with kind `meeting`, the write fails with the same error kind and stores
nothing. Give each record type its own `--external-kind`.

Re-importing an interaction by its external identity fills blank fields only. With
`--refresh` or `--replace-body`, a supplied `--occurred-at`, `--ended-at`, or
`--location` also replaces the stored value, so a rescheduled event moves. Documents
with an external identity of their own are never merged because their text matches.

`record_provenance` is a separate trail of how a Local Brain record was created
or enriched: imported source records, generated AI notes, extracted facts,
promoted memories, profile enrichment, and successful finalization all write
provenance events. Do not use provider-specific IDs as Local Brain IDs; keep
them in source identity/provenance fields and link the typed record normally.

## Common Examples

Ensure sources:

```bash
brain --json source ensure --slug gmail --name Gmail
brain --json source ensure --slug granola --name Granola
brain --json source ensure --slug reflect_notes --name "Reflect Notes"
```

Set the self person once:

```bash
brain --json self show
brain --json self set --full-name "Alex MacCaw" \
  --email alex@maccaw.org --email alex@picardo.health
```

Import a Gmail thread with full readable source text:

```bash
brain --json import interaction --kind email \
  --title "Gmail: Everlywell Integration" \
  --summary "Production credential setup and go-live readiness." \
  --text-file full-thread.md \
  --source gmail --external-kind thread --external-id <thread-id> \
  --participant "from:Maya Chen <maya@example.com>" \
  --link project:<id>
```

Import a structured calendar event:

```bash
brain --json import interaction --kind event \
  --title "Calendar: Flight: London Heathrow, LHR to AUS" \
  --summary "Flight and related booking details." \
  --text-file full-calendar-event.txt \
  --metadata-json-file raw-google-calendar-event.json \
  --event-json-file event-details.json \
  --occurred-at 2026-07-09T09:00:00 \
  --ended-at 2026-07-09T15:20:00 \
  --source google_calendar --external-kind event --external-id <event-id> \
  --original-url "https://www.google.com/calendar/event?eid=..."
```

Import a Granola meeting with raw transcript and AI note:

```bash
brain --json import interaction --kind meeting \
  --title "Granola: Northwind kickoff" \
  --summary "Kickoff decisions and follow-ups." \
  --source granola --external-id <meeting-id> \
  --participant "attendee:Robin Spencer <robin@example.com>" \
  --link project:<id>

brain --json import transcript --interaction <interaction-id> \
  --text-file transcript.txt \
  --source granola --external-kind transcript --external-id <meeting-id>

brain --json add ai-note --kind summary \
  --interaction <interaction-id> \
  --title "Meeting summary" \
  --text-file summary.md \
  --source granola
```

Import a Reflect note as a source-backed document:

```bash
brain --json import document \
  --title "Reflect: Project Alpha" \
  --text-file note.md \
  --source reflect_notes --external-kind note --external-id <note-id> \
  --original-path "$HOME/Documents/reflect-maccman2/Project Alpha.md" \
  --link project:<id> --link person:<id>
```

Add a fact, promote a selected fact, and tag the record:

```bash
brain --json add fact --subject interaction:<id> \
  --key "decision" \
  --value-text "The team agreed to ship the credential flow before launch." \
  --source-record interaction:<id> \
  --source gmail --external-kind extracted-fact --external-id thread-123:decision:credential-flow \
  --evidence interaction:<id>~"ship the credential flow"

# Transcript evidence works the same way through universal chunks.
brain --json add fact --subject interaction:<id> \
  --key "follow_up" \
  --value-text "Credential flow needs to be ready before Friday." \
  --source-record interaction_transcript:<transcript-id> \
  --evidence interaction_transcript:<transcript-id>~"credential flow"

brain --json promote fact <fact-id> --memory-kind decision
brain --json tag ensure --name "Picardo"
brain --json tag attach --tag picardo --record interaction:<id>
brain --json import finalize --record interaction:<id>
```

Audit and normalize participants after source passes:

```bash
brain --json import participants audit --source gmail --min-count 2 --limit 100
brain --json import participants promote --handle maya@example.com \
  --full-name "Maya Chen" --headline "Picardo vendor contact" \
  --org "Example Labs" --org-domain example.com --title "Operations lead" --current
brain --json repair participants relink --handle maya@example.com --person <person-id>
brain --json repair person-email move --email maya@example.com \
  --from <wrong-person-id> --to <right-person-id> --relink-participants
brain --json repair person-phone move --phone "+1 555 0100" \
  --from <wrong-person-id> --to <right-person-id> --relink-participants
brain --json import participants audit --min-count 2 --fail-on-promote-candidates
```

Use `repair participants relink --from-person <wrong-person-id>` for rows already
linked to the wrong person. Add `--force` only when the target is already linked in
the same interaction and the duplicate participant row should be merged away.

Promoting a fact stores the fact value as the memory claim. The fact key,
subject, source record, and evidence remain available through the extracted fact,
memory links, and citations.

Enrich a person and organization:

```bash
brain --json enrich person <person-id> \
  --headline "Picardo vendor contact for lab logistics" \
  --current-title "Operations lead" \
  --role-family operations --seniority lead

brain --json enrich organization <org-id> \
  --headline "Clinical lab partner" \
  --website "https://example.com" \
  --industry healthcare \
  --one-line-description "Clinical testing provider for launch workflows." \
  --why-it-matters "Relevant to credentialing and ordering paths." \
  --source-urls-json '["https://example.com"]' \
  --model "agent-research" --prompt-fingerprint "org-profile-v1"
```

Record explicit person-to-person relationships and find warm-intro paths:

```bash
brain --json add relationship --from self --to "Maya Chen" --kind close_friend \
  --notes "College friend"
brain --json add relationship --from "Maya Chen" --to "Sarah Lin" --kind cofounder \
  --strength 5 --started-on 2022-03-01 --evidence interaction:<id>~"cofounders"

brain --json intro "Sarah Lin" --max-hops 2 --limit 10
brain --json intro "Stripe" --kind organization --max-hops 2
```

`brain add relationship` normalizes `--kind` to lowercase `snake_case`,
canonicalizes undirected pairs (`from < to`), upserts on `(from, to, kind)`,
and defaults `--direction` to `directed` for `introduced_by`, `reports_to`,
`mentor`, `advisor`, and `investor` (else `undirected`). `brain intro` ranks
direct contacts and 2-hop/3-hop warm introductions across explicit
`person_relationships`, small-group past interactions (ignoring broadcasts with
`>20` participants), shared organizations, and shared projects. `brain graph`
includes `relationshipStrength` on person nodes and explicit `relationship`
edges, and `brain show person` includes the person's `relationships` list.
Use `brain unlink person:<id-a> person:<id-b> --reason "..." [--kind <kind>] [--relationship-id <id>]`
to remove a mistaken relationship (disambiguate with `--kind` or `--relationship-id`
when multiple relationships exist between the pair). Directed kinds follow:
`introduced_by` (`introduced -> introducer`), `reports_to` (`subordinate -> manager`),
`advisor` (`advisor -> advisee`), `investor` (`investor -> founder`), and `mentor` (`mentor -> mentee`).

Clean up a mistaken import or duplicate shell:

```bash
brain --json merge person --from <duplicate-person-id> --to <canonical-person-id> --dry-run
brain --json merge person --from <duplicate-person-id> --to <canonical-person-id> \
  --reason "duplicate contact shell"

brain --json unlink person:<person-id> organization:<org-id> \
  --reason "org field contained a city, not an employer"
brain --json archive organization <org-id> --reason "mistaken organization import"
brain --json archive interaction <interaction-id> [--reason "duplicate import"]
brain --json archive document <document-id> [--reason "obsolete draft"]

brain --json person rename <person-id> --full-name "Juvy Lastname"
brain --json person email add <person-id> --email juvy@example.com
brain --json person phone add <person-id> --phone "+1 555 0100"
```

`merge person` moves contact handles, affiliations, participant rows, typed links,
suggestion links, tags, source identities, and fact/memory references onto the
target, then archives the source. When both people have the same link, the target's
row stays and takes any details it lacks. `--dry-run` runs the merge and rolls it
back, so its report matches the applied one. Source provenance stays attached to the archived source, and the
target gets an explicit merge provenance event. It refuses to merge away the self
person; merge duplicate shells into self instead. Always dry-run large cleanup
merges first.

Repair repeated searchable chunks left by historical quoted-thread imports without
changing the imported body:

```bash
# Preview one record (default is read-only).
brain --json repair chunks dedupe-exact --record interaction:<id>

# After closing Local Brain and backing up the whole brain folder:
brain --json repair chunks dedupe-exact --record interaction:<id> --apply

# Omit --record to scan every projected record.
brain --json repair chunks dedupe-exact --apply
```

The repair keeps the earliest byte-identical chunk, repoints evidence refs before
deleting later copies, compacts later unique chunks without changing their ids, and
removes duplicate embedding rows/vectors. Its JSON reports before/after duplicate
counts and the number of citations affected. Re-running `--apply` is idempotent.

Facts remain append-only by default. For low-level import facts that should be
stable across reruns, include a source identity and pass `--refresh` only when the
source-keyed fact should be replaced:

```bash
brain --json add fact --subject person:<person-id> --key membership \
  --value-text "Jane is part of Friend CRM." \
  --source friend_crm --external-kind membership \
  --external-id friend-crm:<person-id>:membership --refresh
```

Create a task with evidence:

```bash
brain --json add task --title "Send Maya the revised budget" \
  --link project:<id> --link person:<id> --link interaction:<id> \
  --assignee <person-id> \
  --evidence interaction:<id>#0
```

Evidence refs point at universal `content_chunks`, not just documents and
interactions. Use `record_type:id#0` or `record_type:id~"quote"` for
`document`, `interaction`, `interaction_transcript`, `ai_note`,
`extracted_fact`, profiles, tasks, projects, memories, and assets.

## Completion Rule

A meeting, email, or document import is incomplete until it has:

- source identity;
- participants or entities where applicable;
- complete readable source text or transcript, unless `--raw-text-unavailable`
  records a real source limitation;
- an AI note;
- extracted facts;
- links to existing projects or tasks when relevant;
- evidence-backed tasks or promoted memories when actions/claims were derived;
- tags;
- retrieval chunks.

Run:

```bash
brain --json import finalize --record interaction:<id>
brain --json import audit --limit 100
brain --json import participants audit --min-count 2 --fail-on-promote-candidates
```

`finalize` returns `complete:false` with a `missing` array until the staged
requirements are satisfied. When a good import intentionally lacks something,
use an explicit waiver such as `--raw-text-unavailable`, `--no-entities`,
`--no-project-or-task-link`, `--no-derived-actions`, or
`--no-extracted-facts`; a successful finalize writes durable `finalized`
provenance so audit does not re-raise the record.

`import finalize` is record-level completeness. It does not prove global
participant normalization is done; run the participant audit fail gate before a
backfill final report.

Concise summaries are welcome in `summary` or `ai_note` records, but they must
not replace source body text. Calendar placeholders such as "see Gmail for
details" should stay incomplete unless the importer fetches the linked Gmail
source or explicitly records that raw text is unavailable.

## Guardrails

Person-from-email and organization-from-email paths are cautious. Use
`brain add person-from-email` for untrusted display names; it returns structured
skip reasons for machine senders, no-reply addresses, invalid emails, token-like
names, and email-as-name values.

For `person-from-email`, omit `--external-id` unless the id is a stable upstream
contact/person id. A Gmail message or thread id is the external identity for the
imported email interaction, not the sender.

Do not create projects that the user has not signed off on, and do not infer
high-impact organizations from a single weak clue. Use `brain suggest project`
or `brain suggest organization` with evidence and let the user accept or
dismiss.

Do not store provider-specific logic in the CLI. Agents own upstream pagination,
filtering, credential handling, transcript retrieval, attachment extraction, and
translation into generic `brain` calls.
