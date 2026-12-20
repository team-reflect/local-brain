<div align="center">
  <img src="docs/images/app-icon.png" alt="Local Brain app icon" width="88" height="88" />
  <h1>Local Brain</h1>
  <p><strong>An agent-operated personal CRM and local memory store in SQLite, with a private desktop UI.</strong></p>

  <p>
    <a href="https://github.com/team-reflect/local-brain/releases/latest"><img src="https://img.shields.io/github/v/release/team-reflect/local-brain?style=flat" alt="Latest release" /></a>
    <a href="https://github.com/team-reflect/local-brain/actions/workflows/ci.yml"><img src="https://github.com/team-reflect/local-brain/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg?style=flat" alt="License: MIT" /></a>
  </p>
</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/today-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/images/today-light.png" />
    <img src="docs/images/today-light.png" alt="Local Brain Today command center" width="100%" />
  </picture>
</p>

Local Brain gives your local AI agents a shared, inspectable memory layer for your work and personal life. People, organizations, projects, tasks, calendar events, emails, meeting transcripts, documents, and extracted facts live in one local SQLite database.

Agents read and write through the `brain` CLI, a native stdio MCP server (`brain mcp`), and bundled skills. A daily automation can import new context, reconcile your task backlog, and write your morning brief without you opening the app. The desktop UI gives you a fast, keyboard-native window to review today's priorities, browse your network, ask grounded questions, and correct anything the brain got wrong.

There is no hosted account, cloud database, or telemetry. Your data stays on your machine.

## Inside the app

### Today: your morning command center

Open the app to see your upcoming schedule, an editorial daily brief with collapsible sections, high-priority tasks that need attention, items you are waiting on, and evidence-backed suggestions. A sync-health pill in the sidebar tracks source freshness and local embedding coverage at a glance.

### Living graph & warm intros

Explore your network as a force-directed map centered on you. People, organizations, and projects cluster by real relationships—combining explicit person-to-person connections (`friend`, `cofounder`, `advisor`, `introduced_by`, and more), shared small-group interactions, org tenures, and active projects—with instant focus search, type filters, connection-strength filtering (`All` / `3+` / `4+`), optional weighted interaction edges, and interactive **Find intro** pathfinding that highlights ranked 1- and 2-hop warm routes directly on the canvas.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/graph-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/images/graph-light.png" />
    <img src="docs/images/graph-light.png" alt="Local Brain Living Graph view" width="100%" />
  </picture>
</p>

### Ask with citations and write approvals

Ask questions across your emails, meeting notes, calendar, tasks, and contacts using your locally signed-in Claude (`claude`) or Codex (`codex`) CLI, with no API keys to copy into the app. Every read tool lists the exact source records it pulled, inline citations link straight to the underlying record, and any database write pauses for explicit approval before touching SQLite.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/ask-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/images/ask-light.png" />
    <img src="docs/images/ask-light.png" alt="Local Brain Ask surface with source pills, inline citations, and write approval" width="100%" />
  </picture>
</p>

### Smart dossiers

Click any person, organization, or project to open a slide-over dossier showing relationship strength, ranked **Warm intro paths** / **Ways in**, explicit and inferred connections with evidence links, contact chips, active tasks, recent interactions, and curated memories linked back to their original quotes.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/dossier-person-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/images/dossier-person-light.png" />
    <img src="docs/images/dossier-person-light.png" alt="Local Brain Person smart dossier slide-over" width="100%" />
  </picture>
</p>

### Tasks and triage

Filter work across active, waiting, stale (`>30d`), and completed views, slice by project, snooze or complete items inline, and keep agent-created follow-ups cleanly tied to the people and interactions that created them.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/tasks-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/images/tasks-light.png" />
    <img src="docs/images/tasks-light.png" alt="Local Brain Tasks and triage surface" width="100%" />
  </picture>
</p>

### Spotlight (`⌘K`)

Hit `⌘K` anywhere to search people, tasks, emails, notes, events, and projects with instant split-pane previews, or jump straight into Ask with your query.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/spotlight-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/images/spotlight-light.png" />
    <img src="docs/images/spotlight-light.png" alt="Local Brain Spotlight command palette with live record preview" width="100%" />
  </picture>
</p>

### Warm Paper and Obsidian themes

Local Brain ships with two palettes: **Warm Paper** for daylight reading and **Obsidian** for dark mode, switching automatically with macOS or manually in Settings.

<table>
  <tr>
    <td><img src="docs/images/today-light.png" alt="Warm Paper light theme" /></td>
    <td><img src="docs/images/today-dark.png" alt="Obsidian dark theme" /></td>
  </tr>
  <tr>
    <td align="center"><sub>Warm Paper (Light)</sub></td>
    <td align="center"><sub>Obsidian (Dark)</sub></td>
  </tr>
</table>

## Built for AI agents

Most personal CRMs fail because nobody keeps them updated by hand. Local Brain is designed so your local agents do the maintenance through three first-class interfaces:

### 1. The `brain` CLI

A fast Rust binary bundled with the desktop app (and installable to `~/.local/bin/brain` from Settings). It speaks JSON on stdout, diagnostics on stderr, and operates directly on your brain's SQLite file even when the desktop app is closed.

```bash
# Grounded hybrid retrieval (FTS5 + local sqlite-vec embeddings)
brain --json retrieve "Redwood security sign-off" --project "Redwood Pilot"

# Inspect a person, organization, or project by name or ID
brain --json show person "Daniel Okafor"

# Pull today's schedule, tasks, waiting items, and recent activity
brain --json report daily
brain --json calendar --after 2026-12-01

# Record explicit person-to-person connections & trace warm intro paths
brain --json add relationship \
  --from self --to "Daniel Okafor" --kind close_friend \
  --evidence interaction:<id>~"weekly coffee"
brain --json intro "Stripe" --kind organization --max-hops 2

# Write evidence-backed tasks and facts
brain --json add task \
  --title "Send SOC 2 brief to Samir before 1 PM" \
  --link person:<id> --link project:<id> \
  --evidence interaction:<id>~"2-page architecture brief"

# Persist a generated morning brief for Desktop Today
brain --json brief set --text-file brief.md

# Keep the database clean and indexed
brain --json embed
brain --json maintenance health
```

The CLI is intentionally provider-neutral. It exposes generic `source` and `external_id` fields so any agent or script can import from Gmail, Granola, Calendar, Messages, Reflect, or local files without baking connector logic into the core schema.

### 2. Native MCP server (`brain mcp`)

Run `brain mcp` to expose your active brain over stdio JSON-RPC 2.0 to Claude Code, Codex, Cursor, or any MCP-compatible client:

```json
{
  "mcpServers": {
    "local-brain": {
      "command": "brain",
      "args": ["mcp"]
    }
  }
}
```

Available tools include `brain_retrieve`, `brain_get_records`, `brain_search`, `brain_show`, `brain_today`, `brain_calendar`, `brain_brief_get`, `brain_health`, `brain_tasks_list`, `brain_tasks_add`, `brain_tasks_update`, `brain_tasks_complete`, `brain_remember`, `brain_add_relationship`, and `brain_intro_paths`, alongside `brain://today`, `brain://projects`, and `brain://health` resources.

### 3. Bundled agent skills

Install the bundled skills into `~/.agents/skills` in one click from the guided onboarding flow or **Settings**:

- **`brain`**: core read, retrieval, staged import, entity enrichment, citation, and repair playbook.
- **`brain-backfill`**: source-led historical import workflow with auditable pass ledgers and participant normalization.
- **`brain-sync`**: recurring daily sync playbook covering delta ingest, local embeddings, focused synthesis, task reconciliation, brief generation, and scheduler setup.
- **`brain-task-review`**: full-backlog task reconciliation with evidence-backed closure and readback coverage audits.

## Local-first and private

- **SQLite is the source of truth.** A brain is a plain folder you choose containing `brain.sqlite` and `assets/`. Only search chunks, FTS5 tables, and vector indexes are derived and rebuildable.
- **Hybrid local search.** Queries combine SQLite FTS5 lexical matching with on-device EmbeddingGemma (256-dim) embeddings via `llama.cpp` and `sqlite-vec` (`crates/brain-embed`), running locally with no external embedding API.
- **Uses your existing CLI session.** Ask and daily briefs auto-detect locally signed-in Claude (`claude`) and Codex (`codex`) CLIs over Tauri IPC, so Local Brain never stores model API keys in SQLite, Git, logs, or config files.
- **Human-in-the-loop chat writes.** Read tools ground answers in cited chunks; write tools always show their exact payload and wait for your approval before mutating SQLite.
- **Multiple brains.** Keep separate folders for personal, work, or advisory contexts and switch between them from the sidebar.

## Install

### macOS app

Download the latest signed and notarized build from [GitHub Releases](https://github.com/team-reflect/local-brain/releases/latest). The app includes automatic updates via the Tauri updater.

Once installed:

1. Create **Personal** in `~/Brains/Personal`, change its name or location, or open an existing brain folder.
2. Review your identity, choose Antigravity, Codex, Claude Code or another assistant, then install the `brain` CLI and bundled skills. If you already have an Antigravity task, compare its folder and keep your schedule.
3. Choose the sources and history to import. **Sync daily** starts on at 7:45 am in your local time zone. Change the time or zone at review, switch to a one-time import, or continue without sources.
4. Preview and copy the instructions into your assistant. Confirm access, scope and any new schedule there. Return to **Today** to see new records or resume setup. **Settings → Sync & automation** shows the last agent report when available.

Ask uses a signed-in local Claude or Codex CLI. You can enable semantic search separately in Settings.

*macOS is the initial target platform. You can also build from source below.*

## Building from source

### Prerequisites

- **Node** >= 22 and **pnpm** 11 (`corepack enable` matches the pinned version)
- **Rust** stable (`rustup`) with the Tauri 2 prerequisites for macOS

### Setup and run

```bash
git clone https://github.com/team-reflect/local-brain.git
cd local-brain
pnpm install

# Full desktop app with hot reload (stages the `brain` CLI sidecar automatically)
pnpm tauri dev

# Frontend Vite dev server only
pnpm --filter @local-brain/desktop dev

# Run the Rust CLI directly against any brain folder
cargo run -p brain-cli -- --brain /path/to/brain status
cargo run -p brain-cli -- --brain /path/to/brain --json today
```

Select a brain folder with `--brain` or `BRAIN_ROOT`. For tests and diagnostics, `--db` and `BRAIN_DB` point directly at a SQLite file.

## Workspace layout

Local Brain is a Tauri 2 + React 19 + Rust monorepo built on [Reflect Open](https://github.com/team-reflect/reflect-open)'s desktop foundation:

```text
local-brain/
├── apps/
│   ├── desktop/            Tauri 2 + React 19 desktop app (Vite, Tailwind v4)
│   │   ├── src/            surfaces, components, hooks, typed routing
│   │   ├── src-tauri/      Rust shell, IPC commands, CLI AI runner, updater
│   │   └── scripts/        sidecar staging, icon pipeline, macOS release scripts
│   └── cli/                `brain` CLI + `brain mcp` stdio server (Rust sidecar)
├── packages/
│   ├── core/               TypeScript product logic, retrieval, AI orchestration, IPC bridge
│   └── db/                 Kysely schema/types, codegen, and drift checks
├── crates/
│   ├── brain-schema/       durable SQLite migrations + open/migrate helpers
│   └── brain-embed/        shared local embedding runtime (llama.cpp / EmbeddingGemma)
├── skills/                 bundled agent skills (`brain`, `brain-backfill`, `brain-sync`, `brain-task-review`)
└── docs/                   product thesis, schema, design system, and plans
```

### Architecture conventions

- Rust owns SQLite connections, migrations, transactions, local embeddings, local AI CLI detection and execution (`claude` / `codex`), and native primitives.
- TypeScript (`packages/core`) owns product logic, retrieval, and AI orchestration; React components and Rust commands stay thin.
- Every `#[tauri::command]` returns `Result<T, AppError>`. Frontend code validates payloads with Zod at the single `call()` boundary in `@local-brain/core` and never imports `@tauri-apps/api` directly.
- Kysely compiles SQL in TypeScript and Rust executes it against SQLite; multi-table writes run in Rust transactions.

## Quality gates

```bash
pnpm typecheck     # tsc --noEmit across every TS package (turbo)
pnpm lint          # oxlint over apps, packages, and release scripts
pnpm test          # vitest, release script tests, and skill tests
pnpm check         # typecheck + lint + test

# Stage the CLI sidecar once per checkout before compiling the desktop crate
pnpm --filter @local-brain/desktop sidecar
cargo check --workspace
cargo test --workspace
```

For check and test runs only, prefix the sidecar command with `LOCAL_BRAIN_SIDECAR_MODE=stub` to stage the same placeholder used by CI. Real desktop launches and packages require the compiled sidecar (`pnpm tauri dev` and `pnpm tauri build` build it automatically).

Generated database types and core integration tests replay `crates/brain-schema/migrations` through `@local-brain/db/testing`. Run `pnpm --filter @local-brain/db db:codegen` after adding a migration; `pnpm check` verifies the committed types match.

## Docs and license

- [`docs/README.md`](docs/README.md): product thesis, schema, agent interface, design system, and architecture docs
- [`AGENTS.md`](AGENTS.md): conventions and workflow for contributors and coding agents

Released under the [MIT License](LICENSE).
