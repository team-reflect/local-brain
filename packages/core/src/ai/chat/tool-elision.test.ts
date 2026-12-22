import type { ModelMessage, ToolResultPart } from 'ai'
import { describe, expect, it } from 'vitest'
import { ELIDED_CHAT_TOOL_RESULT, findNextToolResultElision } from './tool-elision'

function result(toolCallId: string, value: string): ToolResultPart {
  return { type: 'tool-result', toolCallId, toolName: 'list_tasks', output: { type: 'text', value } }
}

const elided = (toolCallId: string) => result(toolCallId, ELIDED_CHAT_TOOL_RESULT)

describe('findNextToolResultElision', () => {
  it('elides only the earliest live result and keeps its neighbours', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
      { role: 'tool', content: [elided('a'), result('b', 'B'), result('c', 'C')] },
      { role: 'tool', content: [result('d', 'D')] },
    ]

    expect(findNextToolResultElision(messages)).toEqual({
      messageIndex: 1,
      replacement: { role: 'tool', content: [elided('a'), elided('b'), result('c', 'C')] },
    })
  })

  it('also elides provider-executed results carried by assistant messages', () => {
    const text = { type: 'text' as const, text: 'Working' }
    const messages: ModelMessage[] = [
      { role: 'assistant', content: 'Plain text' },
      { role: 'assistant', content: [text, result('a', 'A')] },
    ]

    expect(findNextToolResultElision(messages)).toEqual({
      messageIndex: 1,
      replacement: { role: 'assistant', content: [text, elided('a')] },
    })
  })

  it('returns null when every result is already elided', () => {
    expect(
      findNextToolResultElision([
        { role: 'system', content: 'Rules' },
        { role: 'tool', content: [elided('a')] },
      ]),
    ).toBeNull()
  })
})
