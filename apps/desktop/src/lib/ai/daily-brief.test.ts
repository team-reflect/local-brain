import { beforeEach, describe, expect, it, vi } from 'vitest'
import { installFakeBridge } from '../../test/utils'
import { generateTodayDailyBrief } from './daily-brief'

const { generate } = vi.hoisted(() => ({
  generate: vi.fn<(request: { prompt: string }) => Promise<{ text: string }>>(),
}))
vi.mock('ai', async (importActual) => ({
  ...await importActual<typeof import('ai')>(),
  generateText: generate,
}))
vi.mock('./provider', () => ({
  resolveLanguageModel: async () => ({ model: {}, label: 'test-provider' }),
}))

describe('desktop brief generation', () => {
  const writes: Record<string, unknown>[] = []
  const text = '**Check the quote** before it expires. [[record:task:quote]]'

  beforeEach(() => {
    writes.length = 0
    generate.mockReset()
    installFakeBridge({
      query: (sql) => {
        if (sql.includes('select * from "tasks"')) {
          return [{ id: 'quote', title: 'Verify quote', status: 'waiting' }]
        }
        if (sql.includes('select * from "ai_notes"')) return [{ id: 'saved', content: text }]
        return []
      },
      respond: (command, args) => {
        if (command === 'db_batch') writes.push(args)
        return undefined
      },
    })
  })

  it('includes a waiting task only once and saves citations against the original brain', async () => {
    generate.mockResolvedValue({ text })
    expect((await generateTodayDailyBrief()).content).toBe(text)
    const prompt = generate.mock.calls[0]?.[0].prompt ?? ''
    expect(prompt.match(/\[\[record:task:quote\]\]/g)).toHaveLength(1)
    expect(prompt).toContain('Verify quote')
    expect(writes).toEqual([expect.objectContaining({
      expectedDatabasePath: '/test/brain.sqlite',
      expectedGeneration: 1,
      statements: expect.arrayContaining([
        expect.objectContaining({ params: expect.arrayContaining([text, 'today-daily-brief-v3']) }),
      ]),
    })])
  })

  it('keeps the last saved brief if the provider cites a record it did not see', async () => {
    generate.mockResolvedValue({ text: 'Check now. [[record:task:other]]' })
    await expect(generateTodayDailyBrief()).rejects.toThrow('without matching sources')
    expect(writes).toEqual([])
  })
})
