import { describe, expect, it } from 'vitest'
import type { UIMessage } from 'ai'
import { assistantReplyMarkdown } from './chat-copy'

function makeMessage(parts: readonly Record<string, unknown>[]): UIMessage {
  return {
    id: 'msg-1',
    role: 'assistant',
    parts,
  } as unknown as UIMessage
}

describe('assistantReplyMarkdown', () => {
  it('joins non-empty trimmed text parts with blank lines', () => {
    const message = makeMessage([
      { type: 'text', text: '  First paragraph with **bold**.  ' },
      { type: 'tool-search_records', state: 'output-available', output: { count: 2 } },
      { type: 'reasoning', text: 'Internal thought process' },
      { type: 'text', text: '\nSecond paragraph [[record:document:doc-1#chunk-1]].\n' },
    ])

    expect(assistantReplyMarkdown(message)).toBe(
      'First paragraph with **bold**.\n\nSecond paragraph [[record:document:doc-1#chunk-1]].',
    )
  })

  it('ignores empty or whitespace-only text parts, tool parts, reasoning, and notices', () => {
    const message = makeMessage([
      { type: 'text', text: '   \n\t  ' },
      { type: 'reasoning', text: 'Thinking...' },
      { type: 'tool-list_tasks', state: 'output-available', output: { count: 0 } },
      { type: 'notice', text: 'Stopped' },
      { type: 'step-start' },
    ])

    expect(assistantReplyMarkdown(message)).toBeNull()
  })

  it('returns null for a message with no parts', () => {
    expect(assistantReplyMarkdown(makeMessage([]))).toBeNull()
  })
})
