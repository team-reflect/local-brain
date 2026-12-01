/**
 * Display sanitization for raw search snippets and record previews.
 *
 * Strips ingestion/storage noise that leaks into human-facing excerpts:
 * - YAML frontmatter blocks (`--- ... ---`)
 * - Legacy Google Calendar dump metadata and raw JSON event payloads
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

// Google Meet boilerplate blocks embedded in calendar descriptions.
const GOOGLE_MEET_BLOCK_RE = /-::~[:~]{4,}::-[\s\S]*?-::~[:~]{4,}::-/g
const GOOGLE_MEET_TRAILING_RE = /-::~[:~]{4,}::-[\s\S]*$/g

// Reflect / note-graph UUID or hex-id pipe prefixes (e.g. `f47ac10b-58cc|Heading` or `deadbeef|Note`).
const UUID_PIPE_PREFIX_RE = /(?:^|(?<=[\s…]))[0-9a-f][0-9a-f-]{5,}[ \t]*\|[ \t]*/gi

// Raw ISO 8601 timestamps with time component and timezone suffix (Z or ±HH:MM).
const ISO_TIMESTAMP_RE = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})\b/g

// Markdown heading hashes at line start or after whitespace/ellipsis (requires trailing space so `#tags` survive).
const MARKDOWN_HEADING_RE = /(?:^|(?<=[\s…]))#{1,6}[ \t]+/g

// Legacy calendar dump signals (multiline or space-collapsed FTS snippets).
const LEGACY_CALENDAR_DUMP_SIGNAL_RE =
  /(?:^|[\s…])(?:Source calendar|Calendar source|Event ID|Calendar event ID):|(?:^|[\s…])Start:[ \t]*\{|(?:^|[\s…])Attendees:[ \t]*\[[ \t]*\{/i

const LEGACY_CALENDAR_META_RE =
  /(?:^|(?<=[\s…]))(?:Source calendar|Calendar source|Event ID|Calendar event ID|Updated):[ \t]*\S*/gi
const LEGACY_CALENDAR_TIME_JSON_RE = /(?:^|(?<=[\s…]))(?:Start|End):[ \t]*\{[^}]*(?:\}|$)/gi
const LEGACY_CALENDAR_ATTENDEES_JSON_RE =
  /(?:^|(?<=[\s…]))Attendees:[ \t]*\[(?:[ \t]*\]|[ \t]*\{[\s\S]*?(?:\}\s*\]|$))/gi
const LEGACY_CALENDAR_FIELD_LABEL_RE = /(?:^|(?<=[\s…]))(?:Location|Description):[ \t]*/gi

// Truncated raw JSON calendar object fallback extraction.
const RAW_JSON_CALENDAR_HINT_RE =
  /^\s*…?\s*\{[\s\S]*"(?:summary|start|end|attendees|dateTime|responseStatus)"\s*:/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stripBasicHtml(value: string): string {
  return value
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
}

function isCalendarTimeValue(value: unknown): boolean {
  if (isRecord(value)) {
    return typeof value['dateTime'] === 'string' || typeof value['date'] === 'string'
  }
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)
}

function isCalendarAttendeesValue(value: unknown): boolean {
  if (!Array.isArray(value)) return false
  return value.some(
    (item) =>
      isRecord(item) &&
      (typeof item['email'] === 'string' ||
        typeof item['responseStatus'] === 'string' ||
        typeof item['displayName'] === 'string'),
  )
}

function extractReadableFieldsFromRawCalendarJson(text: string): string | null {
  const trimmed = text.trim()
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (isRecord(parsed)) {
        const hasCalendarShape =
          isCalendarTimeValue(parsed['start']) ||
          isCalendarTimeValue(parsed['end']) ||
          isCalendarAttendeesValue(parsed['attendees']) ||
          (typeof parsed['summary'] === 'string' &&
            (isRecord(parsed['organizer']) ||
              typeof parsed['htmlLink'] === 'string' ||
              typeof parsed['iCalUID'] === 'string' ||
              typeof parsed['location'] === 'string' ||
              typeof parsed['description'] === 'string'))
        if (hasCalendarShape) {
          const parts: string[] = []
          for (const key of ['summary', 'title', 'location', 'description'] as const) {
            const field = parsed[key]
            if (typeof field === 'string' && field.trim().length > 0) {
              parts.push(stripBasicHtml(field))
            }
          }
          return parts.join(' ')
        }
      }
      return null
    } catch {
      // Fall through to truncated-JSON field extraction below.
    }
  }

  if (!RAW_JSON_CALENDAR_HINT_RE.test(trimmed)) {
    return null
  }

  const parts: string[] = []
  for (const key of ['summary', 'title', 'location', 'description'] as const) {
    const fieldRe = new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`, 'i')
    const match = fieldRe.exec(trimmed)
    const raw = match?.[1]
    if (raw) {
      const unescaped = raw.replace(/\\n/g, ' ').replace(/\\"/g, '"').replace(/\\\\/g, '\\')
      if (unescaped.trim().length > 0) {
        parts.push(stripBasicHtml(unescaped))
      }
    }
  }
  return parts.length > 0 ? parts.join(' ') : null
}

function stripLegacyCalendarNoise(value: string): string {
  const fromJson = extractReadableFieldsFromRawCalendarJson(value)
  if (fromJson !== null) {
    return fromJson
  }

  if (!LEGACY_CALENDAR_DUMP_SIGNAL_RE.test(value)) {
    return value
  }

  return value
    .replace(LEGACY_CALENDAR_META_RE, ' ')
    .replace(LEGACY_CALENDAR_TIME_JSON_RE, ' ')
    .replace(LEGACY_CALENDAR_ATTENDEES_JSON_RE, ' ')
    .replace(LEGACY_CALENDAR_FIELD_LABEL_RE, ' ')
}

/** Clean a raw snippet or document/interaction preview for compact UI display. */
export function sanitizeSnippet(
  value: string | null | undefined,
  options: SanitizeSnippetOptions = {},
): string {
  if (!value) return ''

  let text = stripLegacyCalendarNoise(value)
    .replace(MULTILINE_FRONTMATTER_RE, ' ')
    .replace(INLINE_FRONTMATTER_RE, ' ')
    .replace(GOOGLE_MEET_BLOCK_RE, ' ')
    .replace(GOOGLE_MEET_TRAILING_RE, ' ')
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
