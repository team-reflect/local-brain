# Libraries

This document records intended dependency choices for the implementation plans. Prefer
Reflect Open's proven stack unless Local Brain has a product-specific reason to diverge.
Before finalizing implementation dependencies, compare against
`/Users/alex/repos/reflect-open/docs/plans/libraries.md`.

## Desktop and Frontend

- **Tauri 2:** desktop shell and native bridge. Chosen instead of Electron for lower
  overhead and stronger native integration.
- **React 19:** app UI, matching Reflect Open unless a compatibility issue appears.
- **TypeScript:** frontend and product logic.
- **Vite with `@vitejs/plugin-react`:** frontend build tooling through Tauri.
- **Tailwind CSS v4 with `@tailwindcss/vite`:** utility layer and layout helpers.
- **shadcn/ui:** generated UI primitives for inputs, dialogs, popovers, dropdown
  menus, drawers, switches, checkboxes, progress, and the command palette.
- **Radix:** behavior layer used through shadcn components.
- **Lucide React:** icons.
- **Zod:** runtime validation at external boundaries and JSON parsing.
- **Kysely:** typed SQL query construction from TypeScript.
- **@tanstack/react-query:** IPC/server-state cache, invalidation, and async data
  coordination.
- **@tanstack/react-virtual:** dense/large table virtualization.
- **cmdk:** command palette via shadcn Command.
- **react-hook-form:** forms where validation and controlled state become nontrivial.
  Not installed yet.
- **date-fns:** UI date formatting and local date helpers. Not installed; the app
  formats dates with the built-in `Intl` and `Date` APIs.
- **ULIDs:** stable sortable client-side IDs from `packages/core/src/db/id.ts`, without
  a library.

Theme shadcn through CSS variables and app-level component classes in `globals.css`.
See [Design System](../design-system.md).

## Rust and Native Layer

- **rusqlite:** SQLite access from Rust.
- **bundled SQLite with FTS5:** lexical search support without relying on system SQLite.
- **sqlite-vec:** local vector search (`chunk_vectors` at 256 dimensions, cosine).
- **llama-cpp-2 (`llama.cpp`):** local embeddings running EmbeddingGemma 300M `Q8_0`
  (256-dim Matryoshka), compiled from source via CMake with no prebuilt ONNX Runtime
  dylib. Replaces `fastembed`; see
  [TDR 0001](../decisions/0001-llama-cpp-embeddings.md).
- **reqwest (rustls):** direct resumable SHA-256 model downloads (replaces `hf-hub`).
- **serde/serde_json:** IPC and CLI JSON.
- **clap:** CLI command parsing.
- **SQLite date functions:** CLI local date/time handling for Today and daily reports.
- **sha2:** SHA-256 content hashing for imported documents/interactions and duplicate
  detection.
- **tempfile:** safe temporary files and isolated working directories for tests, import
  operations, and local AI CLI runs.
- **trash:** OS trash integration for user-facing destructive file operations.
  Not installed yet.
- **ULIDs:** Rust-side sortable IDs from `apps/cli/src/id.rs`, without a crate.
- **notify / notify-debouncer-full:** optional folder watching if folder import becomes
  live rather than one-shot.

## Search and AI

- **FTS5:** first lexical search path.
- **Local embeddings runtime:** `llama-cpp-2` + EmbeddingGemma 300M `Q8_0` (256-dim)
  in `crates/brain-embed`, shared by desktop and CLI (see
  [TDR 0001](../decisions/0001-llama-cpp-embeddings.md)).
- **Vercel AI SDK:** Chat streaming and tool orchestration from the desktop Chat
  surface (`ai`, `@ai-sdk/react`) via a custom CLI-backed `LanguageModelV3` over Tauri
  IPC (`cli_ai_detect`, `cli_ai_start`, `cli_ai_cancel`) that invokes auto-detected
  local Claude CLI (`claude`) or Codex CLI (`codex`) binaries using the user's existing
  CLI subscription. Do not add per-provider API-key SDK packages or a hosted Local Brain
  model proxy for MVP.

## Tooling

- **pnpm:** package manager.
- **Turborepo:** workspace task orchestration.
- **Cargo workspace:** Rust crate orchestration.
- **Vitest:** TypeScript unit tests.
- **@testing-library/react + jsdom:** React component tests.
- **Rust tests:** migration, CLI, and native behavior tests.
- **Tauri updater plugin:** official updater/process plugins for GitHub
  Releases-hosted auto-update artifacts.
- **Tauri window-state plugin:** follow Reflect Open later if window persistence becomes
  part of packaging.

## Deferred

- Hosted sync dependencies.
- Browser extension tooling.
- Calendar/email OAuth libraries.
- Markdown editor dependencies such as meowdown/ProseKit unless Local Brain adds rich
  first-party note editing.
- Mobile-specific packaging.
- Generic plugin marketplace tooling.
