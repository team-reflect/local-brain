// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FileUIPart } from 'ai'
import {
  MAX_CHAT_ATTACHMENT_BYTES,
  attachmentsToFileParts,
  imageFilesFrom,
  queueChatAttachments,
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

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
const JPEG = new Uint8Array([255, 216, 255, 224])
const WEBP = 'RIFF\x04\0\0\0WEBP'

describe('readChatAttachment and readChatAttachments', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('reads image files to data URLs, trusting their content over their declared type', async () => {
    const mislabelled = new File([JPEG], 'receipt.png', { type: 'image/png' })

    expect(await readChatAttachment(mislabelled, { createId: () => 'att-1' })).toEqual({
      ok: true,
      attachment: {
        id: 'att-1',
        name: 'receipt.png',
        mediaType: 'image/jpeg',
        dataUrl: 'data:image/jpeg;base64,/9j/4A==',
      },
    })
  })

  it('accepts an image whose source left its type and name empty', async () => {
    const { attachments, problems } = await readChatAttachments([
      new File([JPEG], ''),
      new File([PNG], '   ', { type: 'image/png' }),
    ])

    expect(attachments.map((item) => item.name)).toEqual(['image.jpg', 'image.png'])
    expect(problems).toEqual([])
  })

  it('names each refused file with the reason and keeps the others in order', async () => {
    const { attachments, problems } = await readChatAttachments(
      [
        new File([PNG], 'first.png', { type: 'image/png' }),
        new File(['text'], 'notes.txt', { type: 'text/plain' }),
        new File([new Uint8Array(64)], 'huge.png', { type: 'image/png' }),
        new File(['\0\0\0\x18ftypheic'], 'IMG_1.HEIC', { type: 'image/heic' }),
        new File([WEBP], 'second.webp', { type: 'image/webp' }),
      ],
      { maxBytes: 32 },
    )

    expect(attachments.map((item) => item.name)).toEqual(['first.png', 'second.webp'])
    expect(problems).toEqual([
      'notes.txt is not an image.',
      expect.stringMatching(/^huge\.png is larger than /),
      'IMG_1.HEIC is not a supported image. Use PNG, JPEG, GIF, or WebP.',
    ])
  })

  it('enforces the 10 MB default byte limit', async () => {
    const tooLarge = new File([PNG], 'huge.png', { type: 'image/png' })
    Object.defineProperty(tooLarge, 'size', { value: MAX_CHAT_ATTACHMENT_BYTES + 1 })

    expect(await readChatAttachment(tooLarge)).toEqual({
      ok: false,
      problem: 'huge.png is larger than 10 MB.',
    })
  })

  it('refuses a damaged image that the webview cannot open', async () => {
    const good = new File([PNG], 'good.png', { type: 'image/png' })
    const damaged = new File([PNG], 'damaged.png', { type: 'image/png' })
    vi.stubGlobal('createImageBitmap', async (file: File) => {
      if (file === damaged) throw new Error('InvalidStateError')
      return { close: () => undefined }
    })

    const { attachments, problems } = await readChatAttachments([damaged, good])
    expect(attachments.map((item) => item.name)).toEqual(['good.png'])
    expect(problems).toEqual(['damaged.png could not be opened. It may be damaged.'])
  })

  it('reports an unreadable file without dropping its valid siblings', async () => {
    const good = new File([PNG], 'good.png', { type: 'image/png' })
    const broken = new File([PNG], 'broken.png', { type: 'image/png' })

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

    const { attachments, problems } = await readChatAttachments([broken, good])
    expect(attachments.map((item) => item.name)).toEqual(['good.png'])
    expect(problems).toEqual(['broken.png could not be read.'])
  })
})

describe('queueChatAttachments', () => {
  function attachment(name: string, bytes = 8): ChatAttachment {
    return {
      id: name,
      name,
      mediaType: 'image/png',
      dataUrl: `data:image/png;base64,${'A'.repeat(Math.ceil(bytes / 3) * 4)}`,
    }
  }

  it('stops at eight images', () => {
    const queued = Array.from({ length: 7 }, (_, index) => attachment(`${index}.png`))
    const { attachments, problems } = queueChatAttachments(queued, [
      attachment('eighth.png'),
      attachment('ninth.png'),
    ])

    expect(attachments).toHaveLength(8)
    expect(attachments.at(-1)?.name).toBe('eighth.png')
    expect(problems).toEqual([
      'ninth.png was not attached. A message can have up to 8 images.',
    ])
  })

  it('stops at 20 MB in total but still takes a smaller image that fits', () => {
    const megabyte = 1024 * 1024
    const { attachments, problems } = queueChatAttachments(
      [attachment('a.png', 9 * megabyte)],
      [attachment('b.png', 9 * megabyte), attachment('c.png', 9 * megabyte), attachment('d.png')],
    )

    expect(attachments.map((item) => item.name)).toEqual(['a.png', 'b.png', 'd.png'])
    expect(problems).toEqual([
      'c.png was not attached. Images in a message can total up to 20 MB.',
    ])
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
