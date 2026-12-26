import { describe, expect, it } from 'vitest'
import type { JSONValue, ModelMessage } from 'ai'
import {
  ELIDED_CHAT_DISCOVERY_RESULT,
  ELIDED_CHAT_TOOL_RESULT,
  estimateChatMessageTokens,
  fitChatMessagesToContextWindow,
} from './context-window'

function windowForBudget(budget: number): number {
  return 72_000 + Math.ceil(budget / 0.8)
}

function estimatedTokens(messages: readonly ModelMessage[]): number {
  return messages.reduce(
    (total, message) => total + estimateChatMessageTokens(message),
    0,
  )
}

function turn(userChars: number, assistantChars: number): ModelMessage[] {
  return [
    { role: 'user', content: 'u'.repeat(userChars) },
    { role: 'assistant', content: 'a'.repeat(assistantChars) },
  ]
}

function namedToolExchange(
  callId: string,
  toolName: string,
  outputChars: number,
): ModelMessage[] {
  return [
    {
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          toolCallId: callId,
          toolName,
          input: { records: [{ recordType: 'document', recordId: 'document-1' }] },
        },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: callId,
          toolName,
          output: { type: 'json', value: { records: [{ text: 'x'.repeat(outputChars) }] } },
        },
      ],
    },
  ]
}

function combinedToolExchange(
  calls: Array<{ callId: string; toolName: string; value: JSONValue }>,
): ModelMessage[] {
  return [
    {
      role: 'assistant',
      content: calls.map((call) => ({
        type: 'tool-call' as const,
        toolCallId: call.callId,
        toolName: call.toolName,
        input: {},
      })),
    },
    {
      role: 'tool',
      content: calls.map((call) => ({
        type: 'tool-result' as const,
        toolCallId: call.callId,
        toolName: call.toolName,
        output: { type: 'json' as const, value: call.value },
      })),
    },
  ]
}

function toolExchange(callId: string, outputChars: number): ModelMessage[] {
  return namedToolExchange(callId, 'get_records', outputChars)
}

describe('estimateChatMessageTokens', () => {
  it('uses a conservative text estimate plus message framing', () => {
    expect(estimateChatMessageTokens({ role: 'user', content: 'x'.repeat(400) })).toBe(104)
  })
})

describe('fitChatMessagesToContextWindow', () => {
  it('returns the same array while history is under budget', () => {
    const messages = [...turn(400, 400), ...turn(400, 400)]
    expect(
      fitChatMessagesToContextWindow(messages, {
        contextWindow: 1_000_000,
        systemPrompt: '',
      }),
    ).toBe(messages)
  })

  it('elides prior-turn tool bodies even when the new request is under budget', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'old question' },
      ...toolExchange('old-call', 200),
      { role: 'assistant', content: 'Old answer.' },
      { role: 'user', content: 'new question' },
    ]
    const fitted = fitChatMessagesToContextWindow(messages, {
      contextWindow: 1_000_000,
      systemPrompt: '',
    })

    expect(fitted).not.toBe(messages)
    expect(fitted[2]).toMatchObject({
      role: 'tool',
      content: [expect.objectContaining({
        output: { type: 'text', value: ELIDED_CHAT_TOOL_RESULT },
      })],
    })
    expect(fitted.at(-1)).toEqual({ role: 'user', content: 'new question' })
  })

  it('elides earlier current-turn discovery payloads once record details are available', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'What is my mortgage rate?' },
      ...namedToolExchange('search-call', 'search_records', 20_000),
      ...combinedToolExchange([{
        callId: 'details-call',
        toolName: 'get_records',
        value: { records: [{ found: true, text: 'x'.repeat(2_000) }] },
      }]),
    ]
    const fitted = fitChatMessagesToContextWindow(messages, {
      contextWindow: 1_000_000,
      systemPrompt: '',
    })
    const results = fitted
      .filter((message) => message.role === 'tool')
      .flatMap((message) => (message.role === 'tool' ? message.content : []))
      .filter((part) => part.type === 'tool-result')

    expect(fitted).not.toBe(messages)
    expect(results).toHaveLength(2)
    expect(results[0]).toMatchObject({
      toolName: 'search_records',
      output: { type: 'text', value: ELIDED_CHAT_DISCOVERY_RESULT },
    })
    expect(results[1]).toMatchObject({
      toolName: 'get_records',
      output: { type: 'json' },
    })
  })

  it('retains discovery results that share a parallel tool message with empty record details', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'What is my mortgage rate?' },
      ...combinedToolExchange([
        {
          callId: 'search-call',
          toolName: 'search_records',
          value: { records: [{ title: 'Mortgage statement' }] },
        },
        {
          callId: 'details-call',
          toolName: 'get_records',
          value: { records: [] },
        },
      ]),
    ]
    const fitted = fitChatMessagesToContextWindow(messages, {
      contextWindow: 1_000_000,
      systemPrompt: '',
    })

    expect(fitted).toBe(messages)
    const toolMessage = fitted.find((message) => message.role === 'tool')
    expect(toolMessage?.content).toEqual([
      expect.objectContaining({
        toolName: 'search_records',
        output: { type: 'json', value: { records: [{ title: 'Mortgage statement' }] } },
      }),
      expect.objectContaining({
        toolName: 'get_records',
        output: { type: 'json', value: { records: [] } },
      }),
    ])
  })

  it('retains an earlier discovery payload when a sequential detail read is empty', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'What is my mortgage rate?' },
      ...namedToolExchange('search-call', 'search_records', 2_000),
      ...combinedToolExchange([
        {
          callId: 'details-call',
          toolName: 'get_records',
          value: { records: [] },
        },
      ]),
    ]

    expect(fitChatMessagesToContextWindow(messages, {
      contextWindow: 1_000_000,
      systemPrompt: '',
    })).toBe(messages)
  })

  it('retains discovery when every sequential detail record is missing', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'What is my mortgage rate?' },
      ...namedToolExchange('search-call', 'search_records', 2_000),
      ...combinedToolExchange([{
        callId: 'details-call',
        toolName: 'get_records',
        value: { records: [{ recordId: 'stale', found: false }] },
      }]),
    ]

    expect(fitChatMessagesToContextWindow(messages, {
      contextWindow: 1_000_000,
      systemPrompt: '',
    })).toBe(messages)
  })

  it('elides discovery from prior tool messages but keeps all discovery beside latest details', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'Find the supporting records' },
      ...namedToolExchange('old-search', 'search_records', 2_000),
      ...combinedToolExchange([
        {
          callId: 'parallel-details',
          toolName: 'get_records',
          value: { records: [{ found: true, title: 'Loaded source' }] },
        },
        {
          callId: 'parallel-browse',
          toolName: 'browse_records',
          value: { records: [{ title: 'Fallback candidate' }] },
        },
      ]),
    ]
    const fitted = fitChatMessagesToContextWindow(messages, {
      contextWindow: 1_000_000,
      systemPrompt: '',
    })
    const results = fitted
      .filter((message) => message.role === 'tool')
      .flatMap((message) => (message.role === 'tool' ? message.content : []))
      .filter((part) => part.type === 'tool-result')

    expect(results).toHaveLength(3)
    expect(results[0]).toMatchObject({
      toolName: 'search_records',
      output: { type: 'text', value: ELIDED_CHAT_DISCOVERY_RESULT },
    })
    expect(results[1]).toMatchObject({
      toolName: 'get_records',
      output: { type: 'json', value: { records: [{ found: true, title: 'Loaded source' }] } },
    })
    expect(results[2]).toMatchObject({
      toolName: 'browse_records',
      output: { type: 'json', value: { records: [{ title: 'Fallback candidate' }] } },
    })
  })

  it('drops complete oldest turns rather than splitting message pairs', () => {
    const oldest: ModelMessage[] = [
      { role: 'user', content: 'old question'.padEnd(2_000, 'u') },
      ...toolExchange('old-call', 500),
      { role: 'assistant', content: 'old answer'.padEnd(2_000, 'a') },
    ]
    const middle = turn(2_000, 2_000)
    const newest = turn(2_000, 2_000)
    const fitted = fitChatMessagesToContextWindow([...oldest, ...middle, ...newest], {
      contextWindow: windowForBudget(2_200),
      systemPrompt: '',
    })

    expect(fitted).toEqual([...middle, ...newest])
    expect(JSON.stringify(fitted)).not.toContain('old-call')
  })

  it('elides old tool outputs while preserving call/result pairing', () => {
    const oldest: ModelMessage[] = [
      { role: 'user', content: 'find the old source' },
      ...toolExchange('tool-old', 8_000),
      { role: 'assistant', content: 'Found it.' },
    ]
    const middle = turn(200, 200)
    const newest: ModelMessage[] = [
      { role: 'user', content: 'read the new source' },
      ...toolExchange('tool-new', 200),
      { role: 'assistant', content: 'Here it is.' },
    ]
    const fitted = fitChatMessagesToContextWindow([...oldest, ...middle, ...newest], {
      contextWindow: windowForBudget(800),
      systemPrompt: '',
    })

    expect(fitted.filter((message) => message.role === 'user')).toHaveLength(3)
    const callIds: string[] = []
    const results: Array<{ toolCallId: string; output: unknown }> = []
    for (const message of fitted) {
      if (message.role === 'assistant' && Array.isArray(message.content)) {
        for (const part of message.content) {
          if (part.type === 'tool-call') callIds.push(part.toolCallId)
        }
      }
      if (message.role === 'tool') {
        for (const part of message.content) {
          if (part.type === 'tool-result') results.push(part)
        }
      }
    }
    expect(callIds).toEqual(['tool-old', 'tool-new'])
    expect(results.map((part) => part.toolCallId)).toEqual(['tool-old', 'tool-new'])
    expect(results[0]).toMatchObject({
      output: { type: 'text', value: ELIDED_CHAT_TOOL_RESULT },
    })
    expect(results[1]).toMatchObject({ output: { type: 'json' } })
  })

  it('truncates oversized current-turn text so the newest turn respects the budget', () => {
    const messages = turn(40_000, 40_000)
    const fitted = fitChatMessagesToContextWindow(messages, {
      contextWindow: windowForBudget(800),
      systemPrompt: '',
    })

    expect(estimatedTokens(fitted)).toBeLessThanOrEqual(800)
    expect(fitted[0]?.role).toBe('user')
    expect(typeof fitted[0]?.content === 'string' ? fitted[0].content.length : 0).toBeLessThan(40_000)
  })

  it('elides an oversized current tool output without breaking its call/result pair', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'Read the source' },
      ...toolExchange('oversized-call', 100_000),
    ]
    const fitted = fitChatMessagesToContextWindow(messages, {
      contextWindow: windowForBudget(300),
      systemPrompt: '',
    })
    const callIds: string[] = []
    const resultIds: string[] = []
    for (const message of fitted) {
      if (typeof message.content === 'string') continue
      for (const part of message.content) {
        if (part.type === 'tool-call') callIds.push(part.toolCallId)
        if (part.type === 'tool-result') {
          resultIds.push(part.toolCallId)
          expect(part.output).toEqual({ type: 'text', value: ELIDED_CHAT_TOOL_RESULT })
        }
      }
    }

    expect(estimatedTokens(fitted)).toBeLessThanOrEqual(300)
    expect(callIds).toEqual(['oversized-call'])
    expect(resultIds).toEqual(callIds)
  })

  it('elides older results when the current turn alone exceeds the moving budget', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'gather several sources' },
      ...toolExchange('call-1', 2_000),
      ...toolExchange('call-2', 2_000),
      ...toolExchange('call-3', 2_000),
      ...toolExchange('call-4', 2_000),
    ]
    const fitted = fitChatMessagesToContextWindow(messages, {
      contextWindow: windowForBudget(1_500),
      systemPrompt: '',
    })
    const results = fitted
      .filter((message) => message.role === 'tool')
      .flatMap((message) => (message.role === 'tool' ? message.content : []))
      .filter((part) => part.type === 'tool-result')

    expect(results).toHaveLength(4)
    expect(results.slice(0, 2)).toEqual([
      expect.objectContaining({ output: { type: 'text', value: ELIDED_CHAT_TOOL_RESULT } }),
      expect.objectContaining({ output: { type: 'text', value: ELIDED_CHAT_TOOL_RESULT } }),
    ])
    expect(results.slice(2).every((part) => part.output.type === 'json')).toBe(true)
  })

  it('never cuts an emoji in half when truncating text', () => {
    // The odd length makes one of the two cuts land inside a surrogate pair.
    for (const suffix of ['', 'x']) {
      const fitted = fitChatMessagesToContextWindow(
        [{ role: 'user', content: '😀'.repeat(4_000) + suffix }],
        { contextWindow: windowForBudget(100), systemPrompt: '' },
      )
      expect(JSON.stringify(fitted)).not.toMatch(/\\ud83d/i)
    }
  })

  it('costs an attached image as an image, not as its base64 text', () => {
    const image: ModelMessage = {
      role: 'user',
      content: [
        { type: 'text', text: 'What is this?' },
        { type: 'file', mediaType: 'image/png', data: 'A'.repeat(800_000) },
      ],
    }
    expect(estimateChatMessageTokens(image)).toBeLessThan(2_000)

    const history: ModelMessage[] = [
      { role: 'user', content: 'My codeword is heron.' },
      { role: 'assistant', content: 'Noted.' },
      image,
      { role: 'assistant', content: 'A bird.' },
      { role: 'user', content: 'What was my codeword?' },
    ]
    expect(
      fitChatMessagesToContextWindow(history, { contextWindow: 200_000, systemPrompt: '' }),
    ).toBe(history)
  })

  it('leaves a note where an image had to be dropped to fit the budget', () => {
    const fitted = fitChatMessagesToContextWindow(
      [
        {
          role: 'user',
          content: [
            { type: 'file', mediaType: 'image/png', data: 'AAAA' },
            { type: 'text', text: 'What is this?' },
          ],
        },
      ],
      { contextWindow: windowForBudget(200), systemPrompt: '' },
    )
    expect(fitted).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: expect.stringContaining('not visible to you') },
          { type: 'text', text: 'What is this?' },
        ],
      },
    ])
  })

  it('still costs other attached files by their payload', () => {
    expect(
      estimateChatMessageTokens({
        role: 'user',
        content: [{ type: 'file', mediaType: 'application/pdf', data: 'A'.repeat(40_000) }],
      }),
    ).toBeGreaterThan(10_000)
  })
})
