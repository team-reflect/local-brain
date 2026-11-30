// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import type { FileUIPart } from 'ai'
import {
  MAX_CHAT_ATTACHMENT_BYTES,
  attachmentsToFileParts,
  imageFilesFrom,
  readChatAttachment,
  readChatAttachments,
  type ChatAttachment,
} from './chat-attachments'

function makeFileList(files: readonly File[]): FileList {
  const list: Record<number, File> & {
    length: number
    item: (index: number) => File | null
    [Symbol.iterator]: () => IterableIterator<File>
  } = {
    length: files.length,
    item: (index: number) => files[index] ?? null,
    *[Symbol.iterator]() {
      for (const file of files) {
        yield file
      }
    },
  }
  files.forEach((file, index) => {
    list[index] = file
  })
  return list as unknown as FileList
}

function makeDataTransferItemList(
  entries: ReadonlyArray<{ kind: 'file' | 'string'; type: string; file?: File | null }>,
): DataTransferItemList {
  const items = entries.map(
    (entry) =>
      ({
        kind: entry.kind,
        type: entry.type,
        getAsFile: () => entry.file ?? null,
      }) as unknown as DataTransferItem,
  )
  const list: Record<number, DataTransferItem> & {
    length: number
    [Symbol.iterator]: () => IterableIterator<DataTransferItem>
  } = {
    length: items.length,
    *[Symbol.iterator]() {
      for (const item of items) {
        yield item
      }
    },
  }
  items.forEach((item, index) => {
    list[index] = item
  })
  return list as unknown as DataTransferItemList
}

function makeDataTransfer(options: {
  files?: readonly File[]
  items?: ReadonlyArray<{ kind: 'file' | 'string'; type: string; file?: File | null }>
}): DataTransfer {
  return {
    files: makeFileList(options.files ?? []),
    items: makeDataTransferItemList(options.items ?? []),
  } as unknown as DataTransfer
}

describe('imageFilesFrom', () => {
  it('returns an empty list for null or undefined dataTransfer', () => {
    expect(imageFilesFrom(null)).toEqual([])
    expect(imageFilesFrom(undefined)).toEqual([])
  })

  it('extracts image files from dataTransfer.files and skips non-images', () => {
    const png = new File(['png'], 'screenshot.png', { type: 'image/png' })
    const jpeg = new File(['jpg'], 'photo.jpg', { type: 'IMAGE/JPEG' })
    const webp = new File(['webp'], 'sticker.webp', { type: 'image/webp' })
    const gif = new File(['gif'], 'anim.gif', { type: 'image/gif' })
    const pdf = new File(['pdf'], 'brief.pdf', { type: 'application/pdf' })
    const txt = new File(['txt'], 'notes.txt', { type: 'text/plain' })

    const result = imageFilesFrom(
      makeDataTransfer({ files: [png, pdf, jpeg, txt, webp, gif] }),
    )
    expect(result).toEqual([png, jpeg, webp, gif])
  })

  it('falls back to dataTransfer.items when files is empty', () => {
    const pasted = new File(['png-bytes'], 'clipboard.png', { type: 'image/png' })
    const textFile = new File(['hi'], 'note.txt', { type: 'text/plain' })
    const dt = makeDataTransfer({
      files: [],
      items: [
        { kind: 'string', type: 'text/plain', file: null },
        { kind: 'file', type: 'text/plain', file: textFile },
        { kind: 'file', type: 'image/png', file: pasted },
      ],
    })

    expect(imageFilesFrom(dt)).toEqual([pasted])
  })

  it('does not duplicate files present in both files and items', () => {
    const photo = new File(['png-bytes'], 'photo.png', { type: 'image/png' })
    const dt = makeDataTransfer({
      files: [photo],
      items: [{ kind: 'file', type: 'image/png', file: photo }],
    })

    expect(imageFilesFrom(dt)).toEqual([photo])
  })
})

describe('readChatAttachment and readChatAttachments', () => {
  it('reads image files to data URLs and normalizes metadata', async () => {
    const png = new File(['hello-png'], 'receipt.png', { type: 'image/png' })
    const attachment = await readChatAttachment(png, { createId: () => 'att-1' })

    expect(attachment).not.toBeNull()
    expect(attachment?.id).toBe('att-1')
    expect(attachment?.name).toBe('receipt.png')
    expect(attachment?.mediaType).toBe('image/png')
    expect(attachment?.dataUrl).toMatch(/^data:image\/png;base64,/)
  })

  it('assigns a sensible fallback filename when pasted image has no name', async () => {
    const unnamedJpeg = new File(['jpeg-bytes'], '', { type: 'image/jpeg' })
    const unnamedPng = new File(['png-bytes'], '   ', { type: 'image/png' })

    const [jpegAttachment, pngAttachment] = await readChatAttachments(
      [unnamedJpeg, unnamedPng],
      { createId: () => 'id' },
    )

    expect(jpegAttachment?.name).toBe('image.jpg')
    expect(pngAttachment?.name).toBe('image.png')
  })

  it('skips non-image and oversized files cleanly while preserving valid order', async () => {
    const smallPng = new File(['a'], 'first.png', { type: 'image/png' })
    const nonImage = new File(['text'], 'notes.txt', { type: 'text/plain' })
    const oversized = new File([new Uint8Array(64)], 'huge.png', { type: 'image/png' })
    const secondWebp = new File(['b'], 'second.webp', { type: 'image/webp' })

    expect(await readChatAttachment(nonImage)).toBeNull()
    expect(await readChatAttachment(oversized, { maxBytes: 32 })).toBeNull()

    let nextId = 1
    const attachments = await readChatAttachments(
      [smallPng, nonImage, oversized, secondWebp],
      { maxBytes: 32, createId: () => `att-${nextId++}` },
    )

    expect(attachments.map((item) => ({ id: item.id, name: item.name, mediaType: item.mediaType }))).toEqual([
      { id: 'att-1', name: 'first.png', mediaType: 'image/png' },
      { id: 'att-2', name: 'second.webp', mediaType: 'image/webp' },
    ])
  })

  it('enforces the 10 MB default byte limit', async () => {
    const tooLarge = new File(['x'], 'huge.png', { type: 'image/png' })
    Object.defineProperty(tooLarge, 'size', { value: MAX_CHAT_ATTACHMENT_BYTES + 1 })

    expect(await readChatAttachment(tooLarge)).toBeNull()
  })

  it('skips an unreadable file without dropping valid siblings in readChatAttachments', async () => {
    const good = new File(['ok'], 'good.png', { type: 'image/png' })
    const broken = new File(['bad'], 'broken.png', { type: 'image/png' })

    const OriginalFileReader = globalThis.FileReader
    class FlakyFileReader extends OriginalFileReader {
      override readAsDataURL(blob: Blob): void {
        if (blob === broken) {
          queueMicrotask(() => {
            this.onerror?.(new ProgressEvent('error') as ProgressEvent<FileReader>)
          })
          return
        }
        super.readAsDataURL(blob)
      }
    }

    vi.stubGlobal('FileReader', FlakyFileReader)
    try {
      const attachments = await readChatAttachments([broken, good], {
        createId: () => 'ok-1',
      })
      expect(attachments).toHaveLength(1)
      expect(attachments[0]?.name).toBe('good.png')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('attachmentsToFileParts', () => {
  it('converts ChatAttachment entries into AI SDK FileUIPart objects', () => {
    const attachments: ChatAttachment[] = [
      {
        id: 'att-1',
        name: 'diagram.png',
        mediaType: 'image/png',
        dataUrl: 'data:image/png;base64,AAAA',
      },
      {
        id: 'att-2',
        name: '',
        mediaType: 'image/webp',
        dataUrl: 'data:image/webp;base64,BBBB',
      },
    ]

    const parts: FileUIPart[] = attachmentsToFileParts(attachments)
    expect(parts).toEqual([
      {
        type: 'file',
        mediaType: 'image/png',
        url: 'data:image/png;base64,AAAA',
        filename: 'diagram.png',
      },
      {
        type: 'file',
        mediaType: 'image/webp',
        url: 'data:image/webp;base64,BBBB',
      },
    ])
  })
})
