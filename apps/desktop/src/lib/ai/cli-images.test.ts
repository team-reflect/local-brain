import { describe, expect, it } from 'vitest'
import type { UIMessage } from 'ai'
import { CLI_AI_IMAGE_LIMITS } from '@local-brain/core'
import {
  base64ByteLength,
  base64FromDataUrl,
  detectCliImageMediaType,
  isCliImageRejection,
  selectAttachmentsForCli,
} from './cli-images'

/** A PNG signature padded with zeros up to `bytes`. */
function png(bytes = 12): string {
  return `iVBORw0KGgoA${'A'.repeat(Math.ceil((bytes - 9) / 3) * 4)}`
}

function imageMessage(id: string, images: ReadonlyArray<{ name: string; data?: string }>): UIMessage {
  return {
    id,
    role: 'user',
    parts: images.map(({ name, data = png() }) => ({
      type: 'file',
      mediaType: 'image/png',
      filename: name,
      url: `data:image/png;base64,${data}`,
    })),
  }
}

/** File names still sent as images, then the text left in place of the others. */
function selection(messages: readonly UIMessage[]): { sent: string[]; notes: string[] } {
  const parts = selectAttachmentsForCli(messages).flatMap((message) => message.parts)
  return {
    sent: parts.flatMap((part) => (part.type === 'file' ? [part.filename ?? ''] : [])),
    notes: parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])),
  }
}

describe('image data helpers', () => {
  it.each([
    ['image/png', '\x89PNG\r\n\x1a\n'],
    ['image/jpeg', '\xff\xd8\xff\xe0'],
    ['image/gif', 'GIF89a'],
    ['image/webp', 'RIFF\x04\0\0\0WEBPVP8 '],
    [null, '\0\0\0\x18ftypheic'],
    [null, 'RIFF\x04\0\0\0WAVEfmt '],
    [null, ''],
  ])('detects %s from content', (mediaType, bytes) => {
    expect(detectCliImageMediaType(btoa(bytes))).toBe(mediaType)
  })

  it('returns null for data that is not base64', () => {
    expect(detectCliImageMediaType('not base64!')).toBeNull()
    expect(base64FromDataUrl('https://example.com/a,b.png')).toBeNull()
    expect(base64FromDataUrl('data:image/svg+xml,<svg/>')).toBeNull()
  })

  it.each([0, 1, 2, 3, 100])('measures %d decoded bytes', (length) => {
    expect(base64ByteLength(btoa('x'.repeat(length)))).toBe(length)
  })
})

describe('selectAttachmentsForCli', () => {
  it('sends the newest images and describes older ones', () => {
    const older = imageMessage('m1', [{ name: 'old-1.png' }, { name: 'old-2.png' }])
    const newer = imageMessage(
      'm2',
      Array.from({ length: CLI_AI_IMAGE_LIMITS.maxCount - 1 }, (_, index) => ({
        name: `new-${index}.png`,
      })),
    )

    const { sent, notes } = selection([older, newer])
    expect(sent).toEqual(['old-2.png', ...Array.from({ length: 7 }, (_, index) => `new-${index}.png`)])
    expect(notes).toEqual([expect.stringMatching(/"old-1\.png".*not visible to you/)])
  })

  it('keeps one request within the total size limit', () => {
    const large = png(9 * 1024 * 1024)
    const { sent } = selection([
      imageMessage('m1', [{ name: 'small-but-old.png' }]),
      imageMessage('m2', [{ name: 'a.png', data: large }]),
      imageMessage('m3', [{ name: 'b.png', data: large }]),
      imageMessage('m4', [{ name: 'c.png', data: large }]),
    ])
    expect(sent).toEqual(['b.png', 'c.png'])
  })

  it('describes saved images that no CLI accepts instead of failing the request', () => {
    const { sent, notes } = selection([
      imageMessage('m1', [{ name: 'photo.heic', data: btoa('\0\0\0\x18ftypheic') }, { name: 'ok.png' }]),
    ])
    expect(sent).toEqual(['ok.png'])
    expect(notes).toEqual([expect.stringContaining('"photo.heic"')])
  })
})

describe('isCliImageRejection', () => {
  it.each([
    "error: unexpected argument '--image' found",
    "error: unknown option '--input-format'",
    'This model does not support image inputs',
    'Request too large (max 32MB)',
  ])('recognizes %j', (message) => expect(isCliImageRejection(message)).toBe(true))

  it.each(['usage limit reached', 'Not signed in. Run `codex login`.'])('ignores %j', (message) =>
    expect(isCliImageRejection(message)).toBe(false),
  )
})
