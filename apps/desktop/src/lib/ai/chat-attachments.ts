import type { FileUIPart } from 'ai'
import { CLI_AI_IMAGE_LIMITS } from '@local-brain/core'
import { base64ByteLength, base64FromDataUrl, detectCliImageMediaType } from './cli-images'

/**
 * Maximum byte size accepted for a single image attachment (10 MB).
 * Oversized files are refused before reading into base64 data URLs.
 */
export const MAX_CHAT_ATTACHMENT_BYTES = CLI_AI_IMAGE_LIMITS.maxBytes

/** One image attached to a chat message before or after submission. */
export interface ChatAttachment {
  id: string
  /** Original filename used for preview alt text and accessible labels. */
  name: string
  /** IANA media type, e.g. `image/png`. */
  mediaType: string
  /** Image bytes encoded as a `data:` URL for preview and provider payloads. */
  dataUrl: string
}

/** Optional overrides for reading image attachments. */
export interface ReadChatAttachmentOptions {
  /** Maximum file size in bytes. Defaults to {@link MAX_CHAT_ATTACHMENT_BYTES}. */
  maxBytes?: number
  /** Custom ID generator (defaults to `crypto.randomUUID`). */
  createId?: () => string
}

function isImageMediaType(mediaType: string): boolean {
  return mediaType.trim().toLowerCase().startsWith('image/')
}

function isImageFile(file: File): boolean {
  return isImageMediaType(file.type)
}

function formatMegabytes(bytes: number): string {
  return `${bytes / (1024 * 1024)} MB`
}

function defaultAttachmentId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID()
  }
  return `att-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function resolveAttachmentName(file: File, mediaType: string): string {
  const trimmed = file.name.trim()
  if (trimmed.length > 0) return trimmed

  const subtype = mediaType.slice('image/'.length).split('+')[0]?.trim()
  if (subtype === 'jpeg') return 'image.jpg'
  if (subtype) return `image.${subtype}`
  return 'image'
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string' && reader.result.startsWith('data:')) {
        resolve(reader.result)
        return
      }
      reject(new Error(`Could not read "${file.name || 'image'}" as a data URL.`))
    }
    reader.onerror = () => {
      reject(reader.error ?? new Error(`Could not read "${file.name || 'image'}".`))
    }
    reader.onabort = () => {
      reject(new Error(`Reading "${file.name || 'image'}" was aborted.`))
    }
    reader.readAsDataURL(file)
  })
}

/**
 * Extract image files from a paste or drop `DataTransfer` payload.
 * Prefers `dataTransfer.files` to avoid duplicating items, falling back to
 * `dataTransfer.items` when clipboard payloads expose images only as items.
 */
export function imageFilesFrom(dataTransfer: DataTransfer | null | undefined): File[] {
  if (!dataTransfer) return []

  const fromFiles = dataTransfer.files
    ? Array.from(dataTransfer.files).filter(isImageFile)
    : []
  if (fromFiles.length > 0) {
    return fromFiles
  }

  if (!dataTransfer.items) return []

  const fromItems: File[] = []
  for (const item of Array.from(dataTransfer.items)) {
    if (item.kind !== 'file') continue
    const file = item.getAsFile()
    if (file && isImageFile(file)) {
      fromItems.push(file)
    }
  }
  return fromItems
}

/** Whether the webview can open the image. Assumed so where it cannot be checked. */
async function canOpenImage(file: File): Promise<boolean> {
  if (typeof globalThis.createImageBitmap !== 'function') return true
  try {
    const bitmap = await globalThis.createImageBitmap(file)
    bitmap.close()
    return true
  } catch {
    return false
  }
}

/** One file read for the composer, or a sentence saying why it was refused. */
export type ChatAttachmentReadResult =
  | { ok: true; attachment: ChatAttachment }
  | { ok: false; problem: string }

/**
 * Read a single image `File` into a {@link ChatAttachment} data URL. The CLIs
 * replace an image they cannot open with a remark to the model and carry on, so
 * unusable files are refused here, where the user can see why.
 */
export async function readChatAttachment(
  file: File,
  options?: ReadChatAttachmentOptions,
): Promise<ChatAttachmentReadResult> {
  const maxBytes = options?.maxBytes ?? MAX_CHAT_ATTACHMENT_BYTES
  const name = file.name.trim() || 'The image'
  const refuse = (reason: string): ChatAttachmentReadResult => ({
    ok: false,
    problem: `${name} ${reason}`,
  })
  // Some sources leave the type empty; the content check below decides those.
  if (file.type && !isImageFile(file)) return refuse('is not an image.')
  if (file.size > maxBytes) return refuse(`is larger than ${formatMegabytes(maxBytes)}.`)

  let base64: string | null
  try {
    base64 = base64FromDataUrl(await readFileAsDataUrl(file))
  } catch {
    return refuse('could not be read.')
  }
  const mediaType = base64 ? detectCliImageMediaType(base64) : null
  if (!mediaType) return refuse('is not a supported image. Use PNG, JPEG, GIF, or WebP.')
  if (!(await canOpenImage(file))) return refuse('could not be opened. It may be damaged.')

  const createId = options?.createId ?? defaultAttachmentId
  return {
    ok: true,
    attachment: {
      id: createId(),
      name: resolveAttachmentName(file, mediaType),
      mediaType,
      dataUrl: `data:${mediaType};base64,${base64}`,
    },
  }
}

/** Images ready to attach, and a sentence for each file that was refused. */
export interface ChatAttachmentBatch {
  attachments: ChatAttachment[]
  problems: string[]
}

/** Read a batch of candidate files, preserving order. */
export async function readChatAttachments(
  files: readonly File[],
  options?: ReadChatAttachmentOptions,
): Promise<ChatAttachmentBatch> {
  const results = await Promise.all(files.map((file) => readChatAttachment(file, options)))
  return {
    attachments: results.flatMap((result) => (result.ok ? [result.attachment] : [])),
    problems: results.flatMap((result) => (result.ok ? [] : [result.problem])),
  }
}

function attachmentBytes(attachment: ChatAttachment): number {
  return base64ByteLength(base64FromDataUrl(attachment.dataUrl) ?? '')
}

/**
 * Add images to a message's queue up to what one CLI run accepts, so every image
 * the user sees in the composer is one the model will receive.
 */
export function queueChatAttachments(
  queued: readonly ChatAttachment[],
  added: readonly ChatAttachment[],
): ChatAttachmentBatch {
  const { maxCount, maxTotalBytes } = CLI_AI_IMAGE_LIMITS
  const attachments = [...queued]
  const problems: string[] = []
  let totalBytes = queued.reduce((total, attachment) => total + attachmentBytes(attachment), 0)
  for (const attachment of added) {
    const bytes = attachmentBytes(attachment)
    if (attachments.length >= maxCount) {
      problems.push(`${attachment.name} was not attached. A message can have up to ${maxCount} images.`)
    } else if (totalBytes + bytes > maxTotalBytes) {
      problems.push(
        `${attachment.name} was not attached. Images in a message can total up to ${formatMegabytes(maxTotalBytes)}.`,
      )
    } else {
      attachments.push(attachment)
      totalBytes += bytes
    }
  }
  return { attachments, problems }
}

/**
 * Convert pending {@link ChatAttachment} entries into AI SDK v6 `FileUIPart`
 * objects ready for `sendMessage({ parts })` or `sendMessage({ files })`.
 */
export function attachmentsToFileParts(
  attachments: readonly ChatAttachment[],
): FileUIPart[] {
  return attachments.map((attachment) => ({
    type: 'file',
    mediaType: attachment.mediaType,
    url: attachment.dataUrl,
    ...(attachment.name ? { filename: attachment.name } : {}),
  }))
}
