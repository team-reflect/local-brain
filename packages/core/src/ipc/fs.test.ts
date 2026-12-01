import { afterEach, describe, expect, it } from 'vitest'
import { setBridge } from './bridge'
import { readTextFile, readTextFolder } from './fs'

afterEach(() => setBridge(null))

describe('ipc/fs', () => {
  it('validates readTextFile responses through the IPC boundary', async () => {
    let seen: { command: string; args: Record<string, unknown> } | undefined
    setBridge({
      invoke(command, args) {
        seen = { command, args }
        return Promise.resolve({
          path: '/notes/plan.md',
          contents: '# Plan',
          contentHash: 'abc123',
          byteLen: 6,
          kind: 'markdown',
        })
      },
    })

    const file = await readTextFile('/notes/plan.md')
    expect(seen).toEqual({ command: 'read_text_file', args: { path: '/notes/plan.md' } })
    expect(file).toEqual({
      path: '/notes/plan.md',
      contents: '# Plan',
      contentHash: 'abc123',
      byteLen: 6,
      kind: 'markdown',
    })
  })

  it('validates readTextFolder responses and rejects malformed payloads as parse AppErrors', async () => {
    setBridge({
      invoke(command) {
        if (command === 'read_text_folder') {
          return Promise.resolve({
            root: '/notes',
            files: [],
            skipped: [{ path: '/notes/img.png', reason: 'binary' }],
            importedCount: 0,
            skippedCount: 1,
          })
        }
        return Promise.resolve({ bad: true })
      },
    })

    const scan = await readTextFolder('/notes')
    expect(scan.skippedCount).toBe(1)
    expect(scan.skipped).toEqual([{ path: '/notes/img.png', reason: 'binary' }])

    await expect(readTextFile('/notes/broken.md')).rejects.toMatchObject({ kind: 'parse' })
  })
})
