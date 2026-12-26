import type { FileUIPart, UIMessage } from 'ai'
import { CLI_AI_IMAGE_LIMITS } from '@local-brain/core'
import { attachmentNote } from './cli-protocol'

/** Image formats that both the Claude and Codex CLIs accept. */
export type CliImageMediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'

/** Base64 characters that cover every signature below. */
const SIGNATURE_BASE64_LENGTH = 16

/**
 * Identify a supported image from its leading bytes. Declared media types are
 * unreliable: they come from the file name, or from messages saved long ago.
 */
export function detectCliImageMediaType(base64: string): CliImageMediaType | null {
  let head: string
  try {
    head = atob(base64.slice(0, SIGNATURE_BASE64_LENGTH))
  } catch {
    return null
  }
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png'
  if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg'
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'image/gif'
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'image/webp'
  return null
}

/** The payload of a base64 `data:` URL, or `null` for any other URL. */
export function base64FromDataUrl(url: string): string | null {
  const comma = url.indexOf(',')
  if (comma < 0) return null
  const header = url.slice(0, comma).toLowerCase()
  return header.startsWith('data:') && header.endsWith(';base64') ? url.slice(comma + 1) : null
}

/** Decoded size of a padded base64 string. */
export function base64ByteLength(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.floor((base64.length * 3) / 4) - padding
}

/** The newest images that fit one CLI run; an older one never displaces a newer one. */
function newestSendableImages(messages: readonly UIMessage[]): ReadonlySet<FileUIPart> {
  const { maxBytes, maxCount, maxTotalBytes } = CLI_AI_IMAGE_LIMITS
  const selected = new Set<FileUIPart>()
  let totalBytes = 0
  for (const message of [...messages].reverse()) {
    if (message.role !== 'user') continue
    for (const part of [...message.parts].reverse()) {
      if (part.type !== 'file') continue
      const base64 = base64FromDataUrl(part.url)
      if (!base64 || !detectCliImageMediaType(base64)) continue
      const bytes = base64ByteLength(base64)
      if (bytes > maxBytes) continue
      if (selected.size === maxCount || totalBytes + bytes > maxTotalBytes) return selected
      selected.add(part)
      totalBytes += bytes
    }
  }
  return selected
}

/**
 * Keep the images this turn can send and swap every other attachment for a
 * note. Done before the context window is fitted, so bytes that will not be
 * delivered cannot crowd out real history.
 */
export function selectAttachmentsForCli(messages: readonly UIMessage[]): UIMessage[] {
  const sendable = newestSendableImages(messages)
  return messages.map((message) => ({
    ...message,
    parts: message.parts.map((part) =>
      part.type === 'file' && !sendable.has(part)
        ? { type: 'text' as const, text: `${attachmentNote(part.filename, part.mediaType)}\n` }
        : part,
    ),
  }))
}

/**
 * Whether a failed run looks like the CLI, or its model, refusing the images:
 * an unknown flag on an old CLI, a text-only model, or a request that is too big.
 */
export function isCliImageRejection(message: string): boolean {
  return /image|--input-format|too large/i.test(message)
}
