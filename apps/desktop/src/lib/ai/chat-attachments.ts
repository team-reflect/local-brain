import type { FileUIPart } from 'ai'

/**
 * Maximum byte size accepted for a single image attachment (10 MB).
 * Oversized files are skipped before reading into base64 data URLs.
 */
export const MAX_CHAT_ATTACHMENT_BYTES = 10 * 1024 * 1024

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

/**
 * Read a single image `File` into a {@link ChatAttachment} data URL.
 * Returns `null` when the file is not an image or exceeds the byte limit.
 */
export async function readChatAttachment(
  file: File,
  options?: ReadChatAttachmentOptions,
): Promise<ChatAttachment | null> {
  const maxBytes = options?.maxBytes ?? MAX_CHAT_ATTACHMENT_BYTES
  if (!isImageFile(file) || file.size > maxBytes) {
    return null
  }

  const mediaType = file.type.trim().toLowerCase()
  const dataUrl = await readFileAsDataUrl(file)
  const createId = options?.createId ?? defaultAttachmentId

  return {
    id: createId(),
    name: resolveAttachmentName(file, mediaType),
    mediaType,
    dataUrl,
  }
}

/**
 * Read a batch of candidate files into {@link ChatAttachment} entries, cleanly
 * skipping non-image, oversized, or unreadable files while preserving order.
 */
export async function readChatAttachments(
  files: readonly File[],
  options?: ReadChatAttachmentOptions,
): Promise<ChatAttachment[]> {
  if (files.length === 0) return []

  const results = await Promise.allSettled(
    files.map((file) => readChatAttachment(file, options)),
  )

  const attachments: ChatAttachment[] = []
  for (const result of results) {
    if (result.status === 'fulfilled' && result.value !== null) {
      attachments.push(result.value)
    }
  }
  return attachments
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
