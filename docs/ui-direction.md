# UI Direction

Local Brain combines Reflect Open's keyboard navigation with a macOS window
layout inspired by Rocket. Most data comes from agents using the local CLI.

The UI should support quick browsing, correction, inspection, and demonstration. It is
not the primary bulk-entry or reporting interface.

Use [Design System](design-system.md) for concrete tokens, typography, components, and
the Reflect reference paths.

## Startup

Before the main shell appears, Local Brain follows Reflect Open's graph chooser pattern:

- first launch offers Personal in `~/Brains/Personal` with a visible Change action
- the directory picker supports custom locations and opening an existing brain
- creation requires a new or empty folder
- returning launches auto-open the newest recent brain folder
- failed opens return to the chooser with a clear error and recent folders still visible
- the chooser opens folders, never individual SQLite files

The chosen folder is the user's portable local brain root. Each new brain
opens a four-step guide for identity, assistant, sources and import review.
The review shows the assistant, selected sources and history, daily time and
zone or one-time choice, and destination. Editable rows return to the
relevant choice. A successful copy switches to per-source progress.
Finish later returns to the workspace. Today can resume that brain's saved
choices. The existing Antigravity path replaces sources and review with a
folder comparison and a reminder of where to check the task. A user-confirmed
folder match gives no evidence about the last run.

On an empty Today, the user can create a task or try a fictional sample brief
and its source. The sample stays in memory. New records appear in setup
progress with a link to an example. A daily report has its own status.

## Navigation

`WindowControls` keeps the sidebar toggle, Settings and the paired history arrows
together at the top left. The sidebar places Today, Ask, Tasks and Network above
the project list. Search and the current view's controls share a toolbar above the
reading pane on the same window material as the sidebar.

Top-level sections:

- **Today** explains what matters and why, alongside the schedule and action lists.
- **Tasks:** all open, waiting, scheduled, and completed tasks.
- **Network:** graph, people, and organizations, with Graph as the default tab.
- **Projects:** active, waiting, paused, done, and archived projects.
- **Ask:** grounded chat over local records, with approval-gated write tools for
  core CRM updates.
- **Settings:** about, the active brain's identity (name, color, location), forgetting
  the active brain from the local catalogue, AI CLI preferences (detected `claude` /
  `codex` status, preferred CLI, optional model and binary path overrides), and
  semantic search.

A **brain** is the top-level workspace: a user-selected folder containing the local
SQLite database plus its app-managed assets directory. The sidebar footer separates sync health from
the **brain switcher** (swatch and active brain name) to switch, create, or
open another brain. Settings can forget the current brain from Local Brain's local
catalogue without deleting its folder, database, assets, or support files. Do not
confuse a *brain* (the container) with the Network
**Graph** (a visualization of the records inside the current brain).

Document and interaction records are browsed inside Network, Project, and Task detail
pages, and found through global search or Chat.

## Information Architecture

```text
Today
  - Daily brief and expandable sources
  - Ask
  - Schedule
  - Needs attention
  - Waiting on
  - Recent activity

Tasks
  - grouped task list
  - task detail
    - linked people
    - linked organizations
    - linked projects
    - related documents
    - related interactions
    - evidence

Network
  - Graph tab
    - user-centered graph
    - people, organizations, projects, tasks, and documents as nodes
    - interactions as weighted links between people, summarized by count and recency
    - filters for record types, links, unlinked records, and relationship strength
    - click a node to open the related detail page
  - People tab
    - searchable people directory
    - person detail
      - profile and affiliations
      - tasks
      - projects
      - interactions
      - documents
      - remembered facts
  - Organizations tab
    - searchable organization directory
    - organization detail
      - profile and people
      - projects
      - tasks
      - interactions
      - documents

Projects
  - Active, All and Archived filters above a list grouped by last activity
  - project rows with the next task, people and counts of open and waiting tasks
  - project detail
    - project name and Add task in the toolbar
    - status, dates and summary
    - open tasks, completed disclosure, past activity and notes
    - linked people, organizations, documents and remembered decisions
    - one column in narrow windows and inspectors
Chat
  - grounded chat
  - durable conversations and messages
  - persisted local tool trace with inspectable record titles
  - validated record/chunk citations that open direct or derived existing detail routes
  - user-approved writes to people, organizations, projects, tasks, interactions, and memories
Settings
  - about (description and app version)
  - brain (identity: name, color, folder reveal)
  - AI (detected Claude/Codex CLI status, preferred CLI, optional model and binary path overrides)
  - semantic search
```

## Core screens

- **Today** shows the greeting and date in the toolbar, then the brief, Ask
  field and schedule alongside tasks needing attention, waiting tasks and recent
  activity. Show initials for meeting attendees, task assignees and activity
  participants when names are available. The columns scroll independently
  side by side and together when stacked. Keep the brief to one to three
  sentences about timing, changes or decisions. Open supporting records in
  the inspector. Completing a referenced task hides its recommendation.
  Undo restores it. Older sectioned notes offer a compact preview and a
  single Full brief disclosure.
- **Ask** centers the composer above four suggested questions in new threads.
  It moves below the conversation for follow-ups. Keep citations and approvals
  in the thread. A single calendar result can open its saved interaction.
  A live event without a saved record shows the details inline.
- **Tasks** groups active work by due date and keeps project filtering in the
  first visible section. Show the assignee and date beside each task. The plus
  button on Today and Tasks opens quick entry, with optional description,
  status and dates under Details.
- **Network** opens on Graph. Search and Filters float over the canvas.
  People and Organizations share a virtualized directory and profile view.
  Wide windows show both panes. In narrow windows, open a profile in place
  and use Back to return to the same list. The inspector stays available
  from the profile and deep links still open the requested record.
- **Projects** retains status filters, task counts and links to related records.
  In a project, tasks and recent activity scroll independently of people,
  organizations, documents and remembered facts when shown side by side.
- **Settings** keeps its section navigation and deep links. Appearance uses
  radio groups for theme, window material and completion sound.

## Interaction Rules

- Search should be global and available from all main surfaces.
- Chat should discover unique records from names, titles, typed fields, relationships,
  and local evidence chunks, then answer from bounded record details using an
  auto-detected local Claude or Codex CLI.
- Search and record-read activity should expose the records used. A model-written
  citation becomes navigable only when that exact record/chunk ref came from a tool in
  the same assistant turn. Derived sources open an existing parent when unambiguous
  (for example, a transcript opens its interaction); otherwise they stay inspectable
  but inert.
- The local conversation keeps tool calls/results for inspection, but older raw result
  bodies are not resent to the provider. Planning metadata, record detail reads, tool
  rounds, and the final synthesis step are all bounded.
- Chat write tools should require explicit approval before creating or updating
  people, organizations, projects, tasks, interactions, or memories.
- Switching brains must invalidate an in-flight Chat turn or pending approval rather
  than allowing its reads or writes to appear in the newly active brain.
- A pending approval restored after reload can be dismissed, but cannot execute; the
  user must retry the request so the new turn can capture the active brain identity.
- Approve and Deny become available once the reply that proposed the write has finished.
- Images named in replies or imported notes render as links and never load by themselves.
- Attached images go to the local Claude or Codex CLI with each request: PNG, JPEG, GIF,
  or WebP, up to 10 MB each, and up to 8 images or 20 MB per request. The composer names
  any file it refuses and says why.
- Older images beyond those limits stay in the conversation, but reach the model as a note
  that their contents are not visible. If a CLI refuses images, Chat answers from the text
  and says so above the answer.
- A user should be able to correct a task, person link, project link, or remembered
  fact from the detail page where it appears.
- Graph should be a derived navigation and demonstration surface, not the storage
  model.
- Graph should not render every interaction as a node. Meetings, emails, calls, and
  messages should strengthen or annotate links between people, with individual
  interactions browsed from detail pages, search, Today, and Chat.
- Imported text should become a document or interaction immediately.
- No mandatory review queue for extracted data.
