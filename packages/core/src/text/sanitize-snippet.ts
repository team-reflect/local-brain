/**
 * Display sanitization for raw search snippets and record previews.
 *
 * Strips ingestion/storage noise that leaks into human-facing excerpts:
 * - YAML frontmatter blocks (`--- ... ---`)
 * - Reflect-style UUID/hex pipe prefixes (e.g. `a1b2c3d4-e5f6|Title`)
 * - Raw ISO 8601 UTC/offset timestamps (e.g. `2026-10-07T18:17:57.621Z`)
 * - Markdown heading hashes (`### Heading`) without touching `#tags`
 * - Excess whitespace and blank lines
 *
 * Intentionally preserves FTS5 highlight markers (`[matched]`) and ellipses (`…`).
 */

export interface SanitizeSnippetOptions {
  /** Optional maximum character length; truncates cleanly with `…` when exceeded. */
  maxLength?: number
}

// Standard multiline YAML frontmatter at the start of a document or chunk.
const MULTILINE_FRONTMATTER_RE = /^\s*---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/

// Single-line / space-collapsed YAML frontmatter (e.g. from FTS snippets) containing key: value pairs.
const INLINE_FRONTMATTER_RE = /^\s*---\s+(?=[\s\S]*?:)[\s\S]*?\s+---(?:\s+|$)/

// Standalone horizontal rule lines left over from markdown dividers.
const HORIZONTAL_RULE_RE = /(?:^|\r?\n)[ \t]*---+[ \t]*(?=\r?\n|$)/g

// Reflect / note-graph UUID or hex-id pipe prefixes (e.g. `f47ac10b-58cc|Heading` or `deadbeef|Note`).
const UUID_PIPE_PREFIX_RE = /(?:^|(?<=[\s…]))[0-9a-f][0-9a-f-]{5,}[ \t]*\|[ \t]*/gi

// Raw ISO 8601 timestamps with time component and timezone suffix (Z or ±HH:MM).
const ISO_TIMESTAMP_RE = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})\b/g

// Markdown heading hashes at line start or after whitespace/ellipsis (requires trailing space so `#tags` survive).
const MARKDOWN_HEADING_RE = /(?:^|(?<=[\s…]))#{1,6}[ \t]+/g

/** Clean a raw snippet or document/interaction preview for compact UI display. */
export function sanitizeSnippet(
  value: string | null | undefined,
  options: SanitizeSnippetOptions = {},
): string {
  if (!value) return ''

  let text = value
    .replace(MULTILINE_FRONTMATTER_RE, ' ')
    .replace(INLINE_FRONTMATTER_RE, ' ')
    .replace(HORIZONTAL_RULE_RE, ' ')
    .replace(UUID_PIPE_PREFIX_RE, '')
    .replace(ISO_TIMESTAMP_RE, ' ')
    .replace(MARKDOWN_HEADING_RE, '')
    .replace(/\s+/g, ' ')
    .trim()

  if (options.maxLength !== undefined && options.maxLength > 0 && text.length > options.maxLength) {
    if (options.maxLength === 1) return '…'
    const slice = text.slice(0, options.maxLength - 1)
    const lastSpace = slice.lastIndexOf(' ')
    const boundary = lastSpace >= Math.floor((options.maxLength - 1) * 0.6) ? slice.slice(0, lastSpace) : slice
    text = `${boundary.trimEnd()}…`
  }

  return text
}
