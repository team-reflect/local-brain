import type { CalendarEvent } from '../../ipc/calendar'
import { trimToNull } from '../../text/normalize'

/**
 * Video-meeting link extraction, display location normalization, and
 * human-readable note cleaning for calendar events.
 */

const URL_EXTRACT_RE = /https?:\/\/[^\s<>"']+/gi
const TRAILING_URL_PUNCTUATION_RE = /[.,;:!?\]}>'"]+$/
const GOOGLE_MEET_BLOCK_RE = /-::~[:~]{4,}::-[\s\S]*?-::~[:~]{4,}::-/g
const GOOGLE_MEET_TRAILING_RE = /-::~[:~]{4,}::-[\s\S]*$/g
const SCRIPT_STYLE_BLOCK_RE = /<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi
const HTML_ANCHOR_RE = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
const HTML_STRONG_RE = /<(?:b|strong)\b[^>]*>([\s\S]*?)<\/(?:b|strong)>/gi
const HTML_EM_RE = /<(?:i|em)\b[^>]*>([\s\S]*?)<\/(?:i|em)>/gi
const HTML_BR_RE = /<br\s*\/?>/gi
const HTML_LI_OPEN_RE = /<li\b[^>]*>/gi
const HTML_LI_CLOSE_RE = /<\/li>(?!\s*<li\b)/gi
const HTML_PARAGRAPH_CLOSE_RE = /<\/(?:p|h[1-6]|blockquote|ul|ol)>/gi
const HTML_BLOCK_CLOSE_RE = /<\/(?:div|tr)>/gi
const HTML_TAG_RE = /<\/?(?!https?:\/\/|mailto:|[^<>\s]+@[^<>\s]+)[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]*)?\/?>/g
const HTML_NUMERIC_ENTITY_RE = /&#(x?[0-9a-fA-F]+);/g

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  '&nbsp;': ' ',
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&#39;': "'",
}

const NAMED_HTML_ENTITY_RE = /&(?:nbsp|amp|lt|gt|quot|apos|#39);/gi

function stripTrailingUrlPunctuation(rawUrl: string): string {
  let cleaned = rawUrl.replace(/&amp;/gi, '&').replace(TRAILING_URL_PUNCTUATION_RE, '')
  while (cleaned.endsWith(')')) {
    const opens = (cleaned.match(/\(/g) ?? []).length
    const closes = (cleaned.match(/\)/g) ?? []).length
    if (closes > opens) {
      cleaned = cleaned.slice(0, -1).replace(TRAILING_URL_PUNCTUATION_RE, '')
    } else {
      break
    }
  }
  return cleaned
}

function scoreMeetingUrl(rawUrl: string): number {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return 0
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return 0
  }

  const host = parsed.hostname.toLowerCase()
  const path = parsed.pathname.toLowerCase()
  const hasPath = path.length > 1

  if (host === 'meet.google.com') {
    return hasPath ? 2 : 0
  }

  if (host === 'zoom.us' || host.endsWith('.zoom.us') || host.endsWith('.zoom.gov')) {
    if (/^\/(?:j|my|s|w|wc)\//.test(path)) return 2
    if (
      hasPath &&
      !/^\/(?:download|support|privacy|terms|u|signin|signup|pricing)(?:\/|$)/.test(path)
    ) {
      return 1
    }
    return 0
  }

  if (host === 'teams.microsoft.com') {
    return path.startsWith('/l/meetup-join') || path.startsWith('/meet') ? 2 : 0
  }

  if (host === 'teams.live.com') {
    return path.startsWith('/meet') ? 2 : 0
  }

  if (host === 'whereby.com' || host.endsWith('.whereby.com')) {
    return hasPath ? 2 : 0
  }

  if (host === 'cal.com' || host.endsWith('.cal.com')) {
    if (path.startsWith('/video/') || path.startsWith('/meet/')) return 2
    if (hasPath && !/^\/(?:pricing|docs|blog|login|signup)(?:\/|$)/.test(path)) return 1
    return 0
  }

  if (host === 'webex.com' || host.endsWith('.webex.com')) {
    if (hasPath && !/^\/(?:downloads|support|pricing)(?:\/|$)/.test(path)) return 2
    return 0
  }

  if (host === 'facetime.apple.com') {
    return path.startsWith('/join') || hasPath ? 2 : 0
  }

  return 0
}

function findScoredMeetingUrlInText(
  text: string | null | undefined,
): { url: string; score: number } | null {
  if (!text) return null
  const matches = text.match(URL_EXTRACT_RE)
  if (!matches) return null

  let bestUrl: string | null = null
  let bestScore = 0
  for (const match of matches) {
    const candidate = stripTrailingUrlPunctuation(match)
    const score = scoreMeetingUrl(candidate)
    if (score > bestScore) {
      bestScore = score
      bestUrl = candidate
    }
  }
  return bestUrl ? { url: bestUrl, score: bestScore } : null
}

/**
 * Extract the best video-meeting link (Zoom, Google Meet, Microsoft Teams,
 * Whereby, Cal.com, Webex, FaceTime) across an event's `url`, `location`, and
 * `notes`, choosing the highest-scoring link and breaking ties by field order.
 */
export function extractMeetingUrl(
  event: Pick<CalendarEvent, 'url' | 'location' | 'notes'>,
): string | null {
  let best: { url: string; score: number } | null = null
  for (const field of [event.url, event.location, event.notes]) {
    const candidate = findScoredMeetingUrlInText(field)
    if (candidate && (!best || candidate.score > best.score)) {
      best = candidate
    }
  }
  return best?.url ?? null
}

/** Physical or room location, or `null` when `location` only holds `meetingUrl`. */
export function resolveDisplayLocation(
  location: string | null | undefined,
  meetingUrl: string | null,
): string | null {
  const trimmed = trimToNull(location)
  if (!trimmed) return null
  if (!meetingUrl) return trimmed

  const unwrapped = trimmed.replace(/^<(.+)>$/, '$1').trim()
  const normalizedLocation = unwrapped.replace(/\/+$/, '')
  const normalizedMeeting = meetingUrl.replace(/\/+$/, '')
  if (normalizedLocation === normalizedMeeting) {
    return null
  }
  return trimmed
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(NAMED_HTML_ENTITY_RE, (entity) => NAMED_HTML_ENTITIES[entity.toLowerCase()] ?? entity)
    .replace(HTML_NUMERIC_ENTITY_RE, (full, digits: string) => {
      const codePoint =
        digits.startsWith('x') || digits.startsWith('X')
          ? Number.parseInt(digits.slice(1), 16)
          : Number.parseInt(digits, 10)
      if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
        return full
      }
      return String.fromCodePoint(codePoint)
    })
}

/**
 * Clean calendar event notes into readable Markdown/plain text by converting
 * common HTML tags/entities and stripping Google Meet boilerplate dividers.
 */
export function cleanCalendarNotes(notes: string | null | undefined): string | null {
  if (!notes) return null

  let text = notes.replace(/\r\n?/g, '\n').replace(SCRIPT_STYLE_BLOCK_RE, '')

  text = text.replace(HTML_ANCHOR_RE, (_full, href: string, rawLabel: string) => {
    const cleanHref = decodeHtmlEntities(href.trim())
    const cleanLabel = decodeHtmlEntities(rawLabel.replace(HTML_TAG_RE, '')).trim()
    if (!cleanHref) return cleanLabel
    if (
      cleanLabel.length === 0 ||
      cleanLabel.replace(/\/+$/, '') === cleanHref.replace(/\/+$/, '')
    ) {
      return cleanHref
    }
    return `[${cleanLabel}](${cleanHref})`
  })

  text = text
    .replace(HTML_STRONG_RE, (_full, inner: string) => {
      const cleaned = inner.replace(HTML_TAG_RE, '').trim()
      return cleaned.length > 0 ? `**${cleaned}**` : ''
    })
    .replace(HTML_EM_RE, (_full, inner: string) => {
      const cleaned = inner.replace(HTML_TAG_RE, '').trim()
      return cleaned.length > 0 ? `*${cleaned}*` : ''
    })
    .replace(HTML_BR_RE, '\n')
    .replace(HTML_LI_CLOSE_RE, '\n')
    .replace(HTML_LI_OPEN_RE, '\n- ')
    .replace(HTML_PARAGRAPH_CLOSE_RE, '\n\n')
    .replace(HTML_BLOCK_CLOSE_RE, '\n')
    .replace(HTML_TAG_RE, '')

  text = decodeHtmlEntities(text)
    .replace(/\u00a0/g, ' ')
    .replace(GOOGLE_MEET_BLOCK_RE, '')
    .replace(GOOGLE_MEET_TRAILING_RE, '')

  const normalized = text
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return normalized.length > 0 ? normalized : null
}
