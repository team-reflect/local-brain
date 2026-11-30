# Plan 08 - Settings and Privacy Boundaries

**Goal:** Put AI CLI preferences, semantic search controls, and privacy boundaries
under Settings.

**Depends on:** Plans 01-07.

**Unlocks:** Plan 09.

## Scope

**In:** deletion/archive semantics, AI CLI detection and preferences, external-model
boundary settings, and semantic search controls.

**Out:** hosted sync, git sync, encrypted cloud backup, app-managed backup/export,
and row-level sensitivity labels.

## Key Decisions

- Settings owns about, brain identity, AI CLI preferences, and semantic search.
- App-managed backup/export is deferred; SQLite remains the source of truth for
  records and asset metadata, while app-managed assets stay under the same brain root
  as durable bytes.
- Local Brain auto-detects locally installed and signed-in Claude CLI (`claude`) and
  Codex CLI (`codex`) and uses the user's existing CLI subscription; it does not store
  AI provider API keys in SQLite or manage provider secrets in the OS keychain.
- Launch privacy is app-level and model-boundary based.
- Deletion should be explicit and predictable.
- Future git sync is deferred; do not design launch UI around Git.

## Implementation Steps

1. Add Settings sections:
   - about
   - brain
   - AI (detected `claude` / `codex` status, preferred CLI, optional per-CLI model
     override, optional custom binary path override)
   - semantic search
2. Add deletion/archive rules:
   - archive visible records by default
   - hard delete only behind confirmation
   - cascade or detach links predictably
   - rebuild derived search/chunk data after destructive operations
3. Add native CLI detection (`cli_ai_detect`) and Settings controls for `claude` and
   `codex` (preferred CLI `auto` / `claude` / `codex`, optional model override where
   blank = CLI default, optional custom binary path override).
4. Add model boundary settings:
   - preferred CLI and optional per-CLI model / binary overrides
   - whether model-backed extraction can run

## Acceptance Criteria

- No AI provider API keys or provider secrets are stored in SQLite settings rows or an
  app-managed keychain store; Local Brain relies on locally authenticated `claude` /
  `codex` CLI sessions.
- Destructive deletion behavior is explicit.
- Settings does not expose backup/export actions.
- No launch code depends on row-level sensitivity labels.

## Tests or Verification

- CLI detection and Settings model preference tests.
- Deletion/archive cascade tests.
- Settings smoke test.

## Open Questions

- Backup/export remains future work and should not block launch.
- Cloud-folder sync should not be recommended for the brain root unless/until SQLite
  locking, asset conflicts, and recovery have a tested story.
