import type { ReactNode } from 'react'
import type { UIMessage } from 'ai'

export interface UserImageAttachmentPart {
  url: string
  mediaType: string
  filename?: string
}

/**
 * Extract image `file` parts (`mediaType` starting with `image/` and non-empty
 * `url`) from a UIMessage's parts array.
 */
export function imageAttachmentPartsFromMessage(
  parts: UIMessage['parts'],
): UserImageAttachmentPart[] {
  const images: UserImageAttachmentPart[] = []
  for (const part of parts) {
    if (part.type !== 'file') continue
    if (typeof part.mediaType !== 'string' || !part.mediaType.startsWith('image/')) continue
    if (typeof part.url !== 'string' || part.url.length === 0) continue
    images.push({
      url: part.url,
      mediaType: part.mediaType,
      ...(typeof part.filename === 'string' && part.filename.length > 0
        ? { filename: part.filename }
        : {}),
    })
  }
  return images
}

interface ChatUserAttachmentsProps {
  parts: UIMessage['parts']
}

/**
 * Image attachments displayed as rounded thumbnails above a user's chat bubble.
 */
export function ChatUserAttachments({ parts }: ChatUserAttachmentsProps): ReactNode {
  const images = imageAttachmentPartsFromMessage(parts)
  if (images.length === 0) return null

  return (
    <div className="flex max-w-full flex-wrap justify-end gap-2">
      {images.map((image, index) => (
        <div
          key={`${image.filename ?? 'image'}-${index}`}
          className="overflow-hidden rounded-xl border border-border/60 bg-muted/30"
        >
          <img
            src={image.url}
            alt={image.filename ?? 'Attached image'}
            className="block max-h-48 max-w-full rounded-xl object-contain"
          />
        </div>
      ))}
    </div>
  )
}
