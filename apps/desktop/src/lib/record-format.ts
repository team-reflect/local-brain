import { localDateString, type LinkedRecord } from '@local-brain/core'

const MULTILINE_FRONTMATTER_RE = /^\s*---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/
const INLINE_FRONTMATTER_RE = /^\s*---\s+(?=[\s\S]*?:)[\s\S]*?\s+---(?:\s+|$)/
const LINE_UUID_PIPE_RE = /^([ \t]*)[0-9a-f][0-9a-f-]{5,}[ \t]*\|[ \t]*/gim

/** Join non-empty string values with `separator`, returning `null` if none remain. */
export function compactText(
  values: Array<string | null | undefined>,
  separator = ', ',
): string | null {
  return values.filter((value): value is string => Boolean(value)).join(separator) || null
}

/**
 * Normalize an external URL for safe `<a href>` usage, preserving explicit
 * `http:`, `https:`, `mailto:`, and `tel:` schemes instead of prefixing them.
 */
export function normalizeUrl(value: string): string {
  const trimmed = value.trim()
  if (/^(?:https?:|mailto:|tel:)/i.test(trimmed)) return trimmed
  return `https://${trimmed}`
}

/** Parse a JSON-encoded string, array, or object into displayable line items. */
export function jsonItems(value: string | null): string[] {
  if (!value) return []
  let parsed: unknown = value
  try {
    parsed = JSON.parse(value)
  } catch {
    return [value]
  }
  if (parsed === null) return []
  if (Array.isArray(parsed)) {
    return parsed
      .map((item) =>
        typeof item === 'string'
          ? item
          : typeof item === 'number' || typeof item === 'boolean'
            ? String(item)
            : JSON.stringify(item),
      )
      .filter((item) => item.length > 0)
  }
  if (typeof parsed === 'object') {
    return Object.entries(parsed)
      .map(([key, item]) => `${key}: ${typeof item === 'string' ? item : JSON.stringify(item)}`)
      .filter((item) => item.length > 0)
  }
  return [String(parsed)]
}

/** Normalize a relationship strength value (1–5 or 0–100) into a 0–5 dot count. */
export function normalizeStrengthLevel(value: number | null | undefined): number {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return 0
  if (value <= 5) return Math.min(5, Math.max(1, Math.round(value)))
  return Math.min(5, Math.max(1, Math.round(value / 20)))
}

/** Filter linked interactions strictly to past/present (`<= now`), excluding future events. */
export function filterPastLinkedInteractions(
  interactions: readonly LinkedRecord[],
  now: Date = new Date(),
): LinkedRecord[] {
  const nowMs = now.getTime()
  const todayIso = localDateString(now)
  return interactions.filter((record) => {
    const raw = record.subtitle?.trim()
    if (!raw || !/^\d{4}-\d{2}-\d{2}/.test(raw)) return true
    if (raw.includes('T')) {
      const parsed = Date.parse(raw)
      return Number.isNaN(parsed) ? true : parsed <= nowMs
    }
    return raw.slice(0, 10) <= todayIso
  })
}

/** Strip YAML frontmatter and Reflect UUID pipe prefixes while preserving readable paragraphs. */
export function formatBodyProse(value: string | null | undefined): string {
  if (!value) return ''
  return value
    .replace(MULTILINE_FRONTMATTER_RE, '')
    .replace(INLINE_FRONTMATTER_RE, '')
    .replace(LINE_UUID_PIPE_RE, '$1')
    .trim()
}

/** Format a byte count into human-readable B / KB / MB units. */
export function formatByteSize(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** Normalize a phone string for deduplication across primary and secondary phone lists. */
export function normalizePhoneKey(value: string): string {
  return value.replace(/\s+/g, '').trim()
}
