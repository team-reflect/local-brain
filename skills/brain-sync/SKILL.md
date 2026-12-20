---
name: brain-sync
description: "Run Local Brain's recurring daily sync loop: incremental delta ingest across the user's connected sources, local embeddings, focused synthesis, full-backlog task reconciliation, and daily brief generation. Use for scheduled or manual daily refreshes and setting up recurring sync automations."
---

# Local Brain Daily Sync

Use this skill after reading the bundled `brain` skill. Where `brain-backfill`
handles first-run historical coverage, `brain-sync` runs a fast, repeatable
daily refresh: ingest only what changed since the last run, embed new chunks,
extract high-signal follow-ups and memories, reconcile the open task backlog,
and publish today's daily brief.

All writes go through the `brain` CLI. Do not mutate SQLite directly, and do
not store credentials or connector secrets inside the brain database.

## Preflight

1. **Select and verify the target brain.** Read `brains.json` beside the
   installed `brain` skill (`~/.agents/skills/brain/brains.json`) unless the
   user passed `--brain <dir>` or `$BRAIN_ROOT`. Use the `isActive: true` entry
   by default and verify it before writing:

   ```bash
   export BRAIN_ROOT="/path/to/brain-folder"
   brain --brain "$BRAIN_ROOT" --json doctor
   brain --brain "$BRAIN_ROOT" path
   ```

2. **Record the run watermark and read current context.** Save the current UTC
   timestamp (`RUN_START`) and pull existing sources, watermarks, accepted
   projects, organizations, and health:

   ```bash
   brain --brain "$BRAIN_ROOT" --json import-context --limit 200
   brain --brain "$BRAIN_ROOT" --json maintenance health
   ```

   Keep private scratch artifacts (such as task snapshots, review ledgers, and
   draft brief markdown) in a temporary or import scratch directory outside the
   brain SQLite database.

3. **Snapshot the active task backlog before writes.** Follow the bundled
   `brain-task-review` skill and capture the pre-run snapshot so full-backlog
   reconciliation can be audited at the end of Stage 2:

   ```bash
   python3 ~/.agents/skills/brain-task-review/scripts/task_review.py \
     --brain "$BRAIN_ROOT" snapshot > tasks-before.json
   ```

## Stage 1: Delta Ingest + Embeddings

Fetch **only new or updated records** since each source's watermark in
`import-context` (or the previous sync run's checkpoint, with a small overlap
window to avoid missing late-arriving updates). Adapt to whichever tools, CLIs,
MCP servers, or local folders the user actually has configured and authorized.

Common recurring source lanes include:

- **Email** (e.g., Gmail/GWS or local mail tools): threads updated since the
  email watermark. Prefer human correspondence, replies, approvals, decisions,
  and active-project threads; skip 2FA codes, promos, automated alerts, and
  routine receipts.
- **Meeting notes and transcripts** (e.g., Granola or local meeting recorders):
  new meetings and transcripts since the meeting watermark.
- **Notes and reference files** (e.g., Reflect, Obsidian, or watched local
  Markdown folders): files created or modified since the last run.
- **Messaging** (e.g., read-only copies of local Apple Messages or WhatsApp
  databases, when enabled by the user): updated chats or chat-months since the
  last watermark.
- **Calendar note:** Apple Calendar is read **live via macOS EventKit** in Local
  Brain (`brain --json calendar` and Today), so do not batch-import routine
  calendar events into SQLite. Only import calendar items when capturing
  non-EventKit travel, lodging, or booking details that are not already stored.

Skip sensitive private material, secrets, or noisy automated digests rather
than redacting imported bodies.

### Writing Delta Records

Use stable source identities on every import so reruns are idempotent:

```bash
# Ensure a source exists before first use
brain --brain "$BRAIN_ROOT" --json source ensure --slug <slug> --name "<Name>"

# Email or messaging interaction (safe to rerun with --refresh)
brain --brain "$BRAIN_ROOT" --json import interaction --kind email \
  --title "<short title>" \
  --summary "<concise digest>" \
  --text-file thread.md \
  --source <slug> --external-kind thread --external-id <upstream-id> \
  --refresh --strip-quoted-replies \
  --participant "from:Name <email>" \
  --link project:<id>

# Meeting + transcript
brain --brain "$BRAIN_ROOT" --json import interaction --kind meeting \
  --title "<meeting title>" \
  --summary "<concise digest>" \
  --source <slug> --external-kind meeting --external-id <meeting-id> \
  --refresh \
  --participant "attendee:Name <email>" \
  --link project:<id>

brain --brain "$BRAIN_ROOT" --json import transcript \
  --interaction <interaction-id> \
  --text-file transcript.txt \
  --source <slug> --external-kind transcript --external-id <meeting-id>

# Updated note or reference document
brain --brain "$BRAIN_ROOT" --json import document \
  --title "<note title>" \
  --text-file note.md \
  --source <slug> --external-kind note --external-id <note-id> \
  --original-path "/path/to/note.md" \
  --link project:<id>
```

Keep entity hygiene tight during incremental sync:

- Preserve unresolved participants with `--participant`. Do not create person
  records for every one-off sender or machine mailbox. Periodically run
  `brain --json import participants audit --min-count 2` and promote recurring
  real people with `brain --json import participants promote`.
- Link existing accepted projects from `import-context`. Never auto-create
  unapproved projects; use `brain --json suggest project` with chunk evidence
  when a new workstream emerges.
- Defer `brain --brain "$BRAIN_ROOT" --json import finalize --record <kind>:<id>`
  until Stage 2 has created any required AI notes, extracted facts, links, and
  evidence-backed tasks or memories (running `import finalize` before synthesis
  returns `complete: false` and writes no finalization marker).

### Local Embeddings

After delta ingest completes, embed newly added chunks locally so hybrid search
stays current:

```bash
brain --brain "$BRAIN_ROOT" --json embed
```

If local embeddings are not initialized yet or you want a fast check without
loading the model, run `brain --brain "$BRAIN_ROOT" --json embed --status` and
note any remaining unembedded chunks in the run report.

## Stage 2: Focused Delta Synthesis, Hygiene, and Daily Brief

### 1. Inspect Deltas, Incomplete Imports, and Today Context

Pull the exact records that changed since the previous sync watermark (or
`RUN_START` for just-imported items), check for recent incomplete imports left
unfinished by an interrupted earlier run, and load current Today context:

```bash
brain --brain "$BRAIN_ROOT" --json changes --since <watermark> --limit 100
brain --brain "$BRAIN_ROOT" --json import audit --limit 100
brain --brain "$BRAIN_ROOT" --json today
```

Recover only source-backed import records from `import audit` (those that
already carry a `sourceIdentity` or appear in the previous run's import ledger).
Skip ordinary manual/direct captures that report missing `sourceIdentity`, since
`import finalize` cannot waive `sourceIdentity` and direct captures are not
interrupted imports. Note that `import-context` watermarks track the latest
interaction timestamp (`occurred_at`/`created_at`) rather than import time, and
`import audit --limit 100` is bounded to recent records and omits unfinalized
records whose stage checks already pass — record any remaining coverage gaps in
the run report.

### 2. Extract High-Signal Commitments and Durable Memories

Review the newly ingested source text (not just titles) and extract only
durable, high-signal intelligence — avoid noisy or speculative entries:

- **AI notes:** Add or update concise summaries with
  `brain --brain "$BRAIN_ROOT" --json add ai-note --upsert ...` when an
  interaction or document warrants one.
- **Tasks and waiting items:** Before creating a task, check active and
  terminal tasks in `tasks-before.json` so repeated reminders update existing
  work instead of creating duplicates. Cite exact chunk evidence on every write:

  ```bash
  brain --brain "$BRAIN_ROOT" --json add task \
    --title "<clear next action>" \
    --status open \
    --link person:<id> --link project:<id> --link interaction:<id> \
    --evidence interaction:<id>~"<short distinctive quote>"
  ```

- **Facts and memories:** Record specific durable claims as extracted facts
  first, then promote only high-value, lasting claims (decisions, preferences,
  relationship facts, key constraints) to memories:

  ```bash
  brain --brain "$BRAIN_ROOT" --json add fact \
    --subject person:<id> --key <key> \
    --value-text "<specific durable claim>" \
    --source <slug> --external-kind extracted-fact \
    --external-id "<record-id>:<key>:<stable-slug>" --refresh \
    --source-record interaction:<id> \
    --evidence interaction:<id>~"<short distinctive quote>"

  brain --brain "$BRAIN_ROOT" --json promote fact <fact-id> \
    --memory-kind <kind>
  ```

- **Explicit relationships (friend graph enrichment):** Actively mine newly
  ingested emails, meeting notes, and messages for explicit relationship cues:
  - Warm intros (`"introducing you to"`, `"cc'ing"`, `"connect you with"`,
    `"met through"`) → `--kind introduced_by` with `--from <introduced-person> --to <introducer>` (e.g., if Bob introduced Alice to you, record `--from "Alice" --to "Bob" --kind introduced_by`).
  - Advisory, investing, mentoring, and reporting roles (all directed):
    `advisor` (`--from <advisor> --to <advisee>`), `investor` (`--from <investor> --to <founder>`),
    `mentor` (`--from <mentor> --to <mentee>`), `reports_to` (`--from <subordinate> --to <manager>`).
  - Close social, family, or founding ties (undirected): `close_friend`, `friend`,
    `spouse`, `partner`, `family`, `cofounder`, `colleague`, `former_coworker`,
    `classmate`, `neighbor`.
  - Record each confirmed link with `--evidence` pointing to the supporting
    interaction or document quote (never fabricate relationships from a single
    cold/broadcast thread):

  ```bash
  brain --brain "$BRAIN_ROOT" --json add relationship \
    --from <person> --to <person> --kind <kind> \
    [--strength 1..5] [--notes "<brief context>"] \
    --evidence interaction:<id>~"<short distinctive quote>"
  ```

### 3. Reconcile Open Tasks and 30-Day Stale Hygiene

Follow the bundled `brain-task-review` skill to reconcile the full active
backlog (including undated and waiting tasks) against newly ingested evidence:

- Mark tasks `done` (`brain --json tasks complete <id> --evidence ...`) only
  when evidence proves the requested outcome occurred.
- Advance status/descriptions (`brain --json tasks update <id> ...`) when newer
  evidence changes ownership, timing, or waiting state.
- Cancel obsolete or duplicate tasks with evidence and clear reasons; preserve
  source links and evidence on the canonical task.
- Run the readback audit (`task_review.py snapshot` and `task_review.py audit`)
  to confirm coverage and record any real source gaps.

Inspect tasks untouched for 30 or more days:

```bash
brain --brain "$BRAIN_ROOT" --json maintenance stale-tasks \
  --older-than-days 30 --dry-run
```

Age alone never proves a task is done. Review stale items against recent
records: close or cancel those backed by evidence, keep still-valid
obligations, and archive genuinely abandoned undated items only with a clear
reason (`--archive --reason "..."`) or surface them for user review in the
daily brief.

### 4. Finalize Newly Imported Records

After synthesis and task reconciliation finish, finalize every newly imported or
refreshed parent `interaction` or `document` (do not finalize attached
`interaction_transcript` rows separately — meeting enrichment and tags belong on
the parent `interaction`) and verify the JSON payload (`import finalize` exits
`0` even when requirements are still missing):

```bash
brain --brain "$BRAIN_ROOT" --json import finalize --record interaction:<id>
brain --brain "$BRAIN_ROOT" --json import finalize --record document:<id>
```

Inspect the returned JSON and confirm `complete` is `true` and `missing` is
empty before counting a record as finalized. If `complete` is `false`, either
supply the missing enrichment listed in `missing` or rerun `import finalize`
with narrow waivers (`--no-derived-actions`, `--no-extracted-facts`,
`--no-project-or-task-link`, `--no-entities`, `--raw-text-unavailable`) only
when that stage genuinely does not apply.

### 5. Generate and Persist Today's Brief

Only after task reconciliation completes, pull the full daily report payload
(which combines live EventKit or DB calendar events, task buckets, waiting
items, recent interactions, active projects, and database health):

```bash
brain --brain "$BRAIN_ROOT" --json report daily
```

Write one to three short, independent sentences of Markdown to `brief.md`
(75 words at most). Start with what matters most and why now. Bold just the
key phrase. Connect a change to a deadline, decision or something that can
wait. Today already lists tasks, waiting items, activity and calendar events.
Skip headings, lists, raw metadata and repeated rows. Include sync health
in the run summary, mentioning a gap here only if it affects a decision.

Put each sentence on its own line. End it with the supporting SQLite records
in the form `[[record:task:ID]]` or `[[record:interaction:ID]]`, replacing
`ID` with the exact ID from the report or a verified local record. Include the
task reference for task advice and keep unrelated tasks on separate lines so
Today can hide completed work. Other supported kinds are `document`, `project`,
`person` and `organization`. Never fabricate a reference or use an EventKit ID.
If nothing needs attention, keep it to one sentence.

Persist the brief so Desktop Today displays it immediately, then read it back
to confirm:

```bash
brain --brain "$BRAIN_ROOT" --json brief set --text-file brief.md
brain --brain "$BRAIN_ROOT" --json brief get
```

## Setting Up a Recurring Schedule

Only create or install a recurring schedule when the user explicitly asks to
automate daily sync. Use whichever scheduler matches the user's primary agent
environment. All options rely on the user's locally installed `brain` CLI,
installed skills in `~/.agents/skills/`, and existing local agent authentication
— do not embed API keys or credentials in schedule configs.

### Claude Code Scheduled Tasks

In Claude Code, run `/schedule` (or create a recurring scheduled task) on a
daily cadence (for example, `07:30` local time) with a prompt such as:

```text
Use the brain, brain-sync, and brain-task-review skills to run today's
incremental Local Brain sync across my connected sources, embed new chunks,
reconcile open tasks, and save today's daily brief.
```

### Codex Automations

In the Codex desktop app, open **Automations**, create a recurring daily
automation (for example, weekdays or daily at `07:30`), point it at a workspace
or home directory with access to the user's local tools, and use a prompt
referencing `$brain`, `$brain-sync`, and `$brain-task-review`.

### Antigravity `/schedule`

In Antigravity, trigger `/schedule` with a recurring cron expression (for
example, `30 7 * * *` for 07:30 daily) and instruct the agent to execute the
`brain-sync` and `brain-task-review` skills against the active brain in
`~/.agents/skills/brain/brains.json`.

### macOS `launchd` LaunchAgent

For unattended headless runs on macOS, write a small executable wrapper script
(for example, `~/.local/bin/local-brain-sync.sh`) that puts `~/.local/bin` on
`PATH` and invokes your locally authenticated `claude -p` or `codex exec` CLI,
then schedule it with `~/Library/LaunchAgents/com.local-brain.sync.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.local-brain.sync</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/zsh</string>
    <string>-lc</string>
    <string>$HOME/.local/bin/local-brain-sync.sh</string>
  </array>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>7</integer>
    <key>Minute</key>
    <integer>30</integer>
  </dict>
  <key>StandardOutPath</key>
  <string>/tmp/local-brain-sync.out.log</string>
  <key>StandardErrorPath</key>
  <string>/tmp/local-brain-sync.err.log</string>
</dict>
</plist>
```

Load and test the LaunchAgent with:

```bash
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.local-brain.sync.plist
launchctl kickstart -k "gui/$(id -u)/com.local-brain.sync"
```

## Run Report

Finish each sync run with a compact summary covering:

- Verified target brain path and run window (`since` watermark to completion).
- Sources checked, records imported/refreshed/skipped, and any unavailable
  sources or access gaps.
- Local embedding result (newly embedded chunks and remaining unembedded count).
- New commitments, facts, promoted memories, and suggestions created.
- Task reconciliation counts (active before/after, completed, cancelled,
  consolidated, updated, unresolved gaps, and 30-day stale review notes).
- Confirmation that today's daily brief was persisted and read back cleanly.
