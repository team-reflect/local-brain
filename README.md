<div align="center">
  <img src="docs/images/app-icon.png" width="104" height="104" alt="" />
  <h1>Local Brain</h1>
  <p><strong>A personal CRM that lives on your Mac. Your AI assistant keeps it up to date.</strong></p>
  <p>
    <a href="https://github.com/team-reflect/local-brain/releases/latest"><strong>Download for Mac</strong></a>
    · <a href="#get-started">Setup</a>
    · <a href="#cli-and-mcp">CLI &amp; MCP</a>
    · <a href="#build-from-source">Build</a>
  </p>
</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/today-dark.webp" />
  <img src="docs/images/today-light.webp" width="100%" alt="Today's brief flags a noon deadline next to an 11:45 calendar event, open tasks and expected replies." />
</picture>

You promised Maya a cover proof by noon. Your studio visit ends at 11:45.
**Today** puts the deadline next to your calendar and suggests sending the
file before you leave. Open the sources under the brief to check Maya's
exact wording.

Your assistant can write that brief each morning from the email, meeting
notes and files you choose. It can link conversations to projects, turn
promises into tasks and check for replies. The records live in a folder
on your Mac, so another assistant can pick up where the first left off,
even with the app closed.

## Get started

1. **Install the Mac app.** Download the `.dmg` for Apple silicon from the
   [latest release](https://github.com/team-reflect/local-brain/releases/latest)
   and drag Local Brain into Applications.
2. **Choose a folder.** Select **Create my brain** to use `~/Brains/Personal`,
   choose another location or open an existing brain. Check your name and
   email addresses so your assistant can recognize you in conversations.
3. **Connect your assistant.** Choose Antigravity, Codex, Claude Code or
   another assistant. Follow the prompts to install the `brain` command and
   bundled skills.
4. **Choose what to import.** Start with one source, such as the last 30 days
   of Gmail. **Sync daily** defaults to 7:45 am local time. Change the time,
   turn it off for a one-time import or skip the import entirely.
5. **Run the import.** If you chose a source, select **Copy instructions**
   and paste them into your assistant. Confirm access there and check that
   the assistant saved any schedule you requested.

Open **Today** to see what came in. **Settings → Sync & automation** shows the
latest report if your assistant supplied one. You can also connect Apple
Calendar to see live events on Today.

## What stays on your Mac

Each brain is a folder containing `brain.sqlite` and an `assets/` directory.
You can switch between separate work and personal brains in the sidebar.
You don't need a Local Brain account. Keyword search runs locally, as does
[optional semantic search](docs/decisions/0001-llama-cpp-embeddings.md)
after the model downloads.

**Ask** and in-app brief generation use your signed-in Claude or Codex CLI.
Your provider can receive prompts and relevant records. Local Brain stores
no model API keys. Ask shows you proposed changes and waits for approval
before saving them. External assistants using the CLI or MCP can write
directly, so review their permissions and the sources you share.

## A morning with Local Brain

The examples below use fictional records for *Field Notes*, a photography
book going to print on Friday.

### What did I promise Maya?

Ask finds the email and meeting notes behind the deadline. Follow a citation
to read the original, or ask for a task to check the spine width with Jon.
You can review the title and due date before you approve it.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/ask-dark.webp" />
  <img src="docs/images/ask-light.webp" width="100%" alt="Ask cites Maya's email and a cover review, then asks for approval to create a task to check the 8 mm spine with Jon." />
</picture>

### Find the original email

Press <kbd>⌘</kbd> <kbd>K</kbd> and type a person or project name. Preview
the message alongside matching tasks and notes, or press <kbd>⌘</kbd>
<kbd>Return</kbd> to send the search to Ask.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/spotlight-dark.webp" />
  <img src="docs/images/spotlight-light.webp" width="100%" alt="Search results for Field Notes with a preview of Maya's email specifying one PDF by noon." />
</picture>

### Who's waiting on whom?

You owe Maya the proof. She owes you paper samples. In **Tasks**, filter
by Field Notes to see both. Switch to **Waiting** to see what others
promised you.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/tasks-dark.webp" />
  <img src="docs/images/tasks-light.webp" width="100%" alt="The task list groups work by due date and marks the paper samples from Alder Press as waiting." />
</picture>

### Prepare for a call

Open Maya's profile in **Network → People** to see your last conversation,
open tasks and who else you know at Alder Press.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/dossier-person-dark.webp" />
  <img src="docs/images/dossier-person-light.webp" width="100%" alt="Maya Chen's profile shows her role, contact details, open tasks, recent conversations and colleagues." />
</picture>

### Find an introduction

To meet Nina, the publisher at Alder Press, open **Network → Graph**.
Choose **Filters → Find intro** and search for Nina. Compare the paths
through Maya and Jon to decide whom to ask.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/graph-dark.webp" />
  <img src="docs/images/graph-light.webp" width="100%" alt="The network graph highlights a path to Nina Reed through Maya Chen and a second option through Jon Bell." />
</picture>

## CLI and MCP

Install the CLI and skills from **Settings → CLI & agents**. The installer
puts `brain` in `~/.local/bin`. Run `brain path` to check which brain you're
using. Set `BRAIN_ROOT` or pass `--brain` to pin an automation to one folder.

```bash
brain path
brain --json today
brain --json maintenance health
```

Try these queries with names from your own brain.

```bash
brain --json show person "Maya Chen"
brain --json retrieve "cover proof" --project "Field Notes"
brain --json intro "Nina Reed" --kind person --max-hops 2
```

The [bundled skills](skills/) cover everyday reads and writes, historical
imports, daily sync and task review. Run `brain --json contract` for the
command reference. JSON goes to stdout and diagnostics go to stderr.

For clients that use the Model Context Protocol, `brain mcp` starts a local
stdio server. Register it with the command for your client.

```bash
claude mcp add local-brain -- brain mcp  # Claude Code
codex mcp add local-brain -- brain mcp   # Codex
```

For other clients, copy the JSON configuration from **Settings → CLI & agents**.
The [agent guide](docs/agent-interface.md#native-mcp-server) lists the tools,
resources and which operations can change your brain.

## Build from source

On macOS, install Node.js 22 or later, pnpm 11, stable Rust, CMake and the
Xcode Command Line Tools. The workspace pins the pnpm version in
[package.json](package.json).

```bash
git clone https://github.com/team-reflect/local-brain.git
cd local-brain
pnpm install
pnpm tauri dev
```

For the frontend alone, run `pnpm --filter @local-brain/desktop dev`.
To run the CLI from source, use
`cargo run -p brain-cli -- --brain /path/to/brain --json today`.

### Checks

```bash
pnpm check                                 # TypeScript, lint and tests
pnpm --filter @local-brain/desktop sidecar  # Once before compiling the desktop crate
cargo check --workspace
cargo test --workspace
```

Both `pnpm tauri dev` and `pnpm tauri build` stage the CLI automatically.
For checks and tests only, prefix the sidecar command with
`LOCAL_BRAIN_SIDECAR_MODE=stub` to use the CI placeholder. After a schema
migration, run `pnpm --filter @local-brain/db db:codegen` to refresh the types.

Local Brain builds on [Reflect Open](https://github.com/team-reflect/reflect-open).
See the [architecture guide](docs/plans/architecture-conventions.md) for how
the Tauri app, Rust CLI and TypeScript packages share the same SQLite database.

[Documentation](docs/README.md) · [Contributor guide](AGENTS.md) ·
[CI](https://github.com/team-reflect/local-brain/actions/workflows/ci.yml) ·
[MIT license](LICENSE)
