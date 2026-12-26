import { generateText, Output, streamText, tool } from 'ai'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { CliAiEvent, CliAiStartRequest } from '@local-brain/core'
import {
  createCliLanguageModel,
  createToolCallStreamParser,
  normalizeStructuredJsonOutput,
  serializeCliPrompt,
  type ParsedStreamEvent,
} from './cli-language-model'

const cliMocks = vi.hoisted(() => ({
  cliAiStart: vi.fn<(request: CliAiStartRequest) => Promise<void>>(),
  cliAiCancel: vi.fn<(runId: string) => Promise<void>>(),
  onCliAiEvent: vi.fn<(runId: string, handler: (event: CliAiEvent) => void) => Promise<() => void>>(),
}))

vi.mock('@local-brain/core', async (importActual) => {
  const actual = await importActual<typeof import('@local-brain/core')>()
  return {
    ...actual,
    cliAiStart: cliMocks.cliAiStart,
    cliAiCancel: cliMocks.cliAiCancel,
    onCliAiEvent: cliMocks.onCliAiEvent,
  }
})

function setupEventHarness(): {
  emit: (runId: string, event: CliAiEvent) => void
  handlers: Map<string, (event: CliAiEvent) => void>
  unlistenSpies: Map<string, ReturnType<typeof vi.fn>>
  callOrder: string[]
} {
  const handlers = new Map<string, (event: CliAiEvent) => void>()
  const unlistenSpies = new Map<string, ReturnType<typeof vi.fn>>()
  const callOrder: string[] = []

  cliMocks.onCliAiEvent.mockImplementation(async (runId, handler) => {
    callOrder.push(`listen:${runId}`)
    handlers.set(runId, handler)
    const unlisten = vi.fn(() => {
      handlers.delete(runId)
    })
    unlistenSpies.set(runId, unlisten)
    return unlisten
  })

  cliMocks.cliAiStart.mockImplementation(async (request) => {
    callOrder.push(`start:${request.runId}`)
  })

  cliMocks.cliAiCancel.mockResolvedValue(undefined)

  return {
    handlers,
    unlistenSpies,
    callOrder,
    emit(runId, event) {
      handlers.get(runId)?.(event)
    },
  }
}

describe('createToolCallStreamParser', () => {
  it('streams normal text including non-tag `<` characters without leaking or stalling', () => {
    const events: ParsedStreamEvent[] = []
    const parser = createToolCallStreamParser({
      allowedToolNames: new Set(['search_records']),
      onEvent: (event) => events.push(event),
    })

    parser.push('Check 2 < 3 and <b>bold</b>, plus <tool_')
    parser.push('other> text.')
    parser.flush()

    const text = events
      .filter((e): e is Extract<ParsedStreamEvent, { type: 'text' }> => e.type === 'text')
      .map((e) => e.delta)
      .join('')
    expect(text).toBe('Check 2 < 3 and <b>bold</b>, plus <tool_other> text.')
    expect(events.some((e) => e.type === 'tool-call')).toBe(false)
  })

  it('parses a single tool call split across tiny chunk boundaries without emitting text', () => {
    const events: ParsedStreamEvent[] = []
    let counter = 0
    const parser = createToolCallStreamParser({
      allowedToolNames: new Set(['search_records']),
      createToolCallId: () => `tc-${++counter}`,
      onEvent: (event) => events.push(event),
    })

    const chunks = [
      '\n ',
      '<',
      'to',
      'ol_',
      'call',
      '>',
      '{"name":',
      '"search_records",',
      '"arguments":{"query":"Maya"}}',
      '</tool_',
      'call>',
      '\n',
    ]
    for (const chunk of chunks) parser.push(chunk)
    parser.flush()

    expect(events).toEqual([
      {
        type: 'tool-call',
        toolCallId: 'tc-1',
        toolName: 'search_records',
        input: '{"query":"Maya"}',
      },
    ])
  })

  it('parses multiple consecutive tool calls with whitespace between them', () => {
    const events: ParsedStreamEvent[] = []
    let counter = 0
    const parser = createToolCallStreamParser({
      allowedToolNames: new Set(['search_records', 'list_tasks']),
      createToolCallId: () => `tc-${++counter}`,
      onEvent: (event) => events.push(event),
    })

    parser.push(
      '<tool_call>{"name":"search_records","arguments":{"query":"budget"}}</tool_call>\n\n' +
        '<tool_call>{"name":"list_tasks","arguments":{"status":"open"}}</tool_call>',
    )
    parser.flush()

    expect(events).toEqual([
      {
        type: 'tool-call',
        toolCallId: 'tc-1',
        toolName: 'search_records',
        input: '{"query":"budget"}',
      },
      {
        type: 'tool-call',
        toolCallId: 'tc-2',
        toolName: 'list_tasks',
        input: '{"status":"open"}',
      },
    ])
  })

  it('ignores malformed JSON and unknown tools without leaking `<tool_call>` markup', () => {
    const events: ParsedStreamEvent[] = []
    const parser = createToolCallStreamParser({
      allowedToolNames: new Set(['search_records']),
      onEvent: (event) => events.push(event),
    })

    parser.push(
      'Before <tool_call>{bad json</tool_call>' +
        '<tool_call>{"name":"delete_everything","arguments":{}}</tool_call>' +
        ' after.',
    )
    parser.flush()

    const text = events
      .filter((e): e is Extract<ParsedStreamEvent, { type: 'text' }> => e.type === 'text')
      .map((e) => e.delta)
      .join('')
    expect(text).toBe('Before  after.')
    expect(text).not.toContain('<tool_call>')
    expect(text).not.toContain('</tool_call>')
    expect(events.some((e) => e.type === 'tool-call')).toBe(false)
  })

  it('flushes a trailing partial `<to` prefix as visible text at EOF', () => {
    const events: ParsedStreamEvent[] = []
    const parser = createToolCallStreamParser({
      allowedToolNames: new Set(['search_records']),
      onEvent: (event) => events.push(event),
    })

    parser.push('Score is <to')
    parser.flush()

    const text = events
      .filter((e): e is Extract<ParsedStreamEvent, { type: 'text' }> => e.type === 'text')
      .map((e) => e.delta)
      .join('')
    expect(text).toBe('Score is <to')
  })
})

describe('tool calls after inline code', () => {
  const toolCall = '<tool_call>{"name":"search_records","arguments":{"query":"Ana"}}</tool_call>'

  function parseEverySplit(text: string): Array<{ visible: string; toolCalls: number }> {
    return Array.from({ length: text.length }, (_, split) => {
      let visible = ''
      let toolCalls = 0
      const parser = createToolCallStreamParser({
        allowedToolNames: new Set(['search_records']),
        onEvent: (event) => {
          if (event.type === 'text') visible += event.delta
          else toolCalls += 1
        },
      })
      parser.push(text.slice(0, split))
      parser.push(text.slice(split))
      parser.flush()
      return { visible, toolCalls }
    })
  }

  it.each(['\n\n', '\r\n\r\n', '\n \t\n'])(
    'runs a tool call after an unmatched backtick and a blank line (%j)',
    (blankLine) => {
      const prose = `a stray \` in it.${blankLine}`
      for (const result of parseEverySplit(`${prose}${toolCall}`)) {
        expect(result).toEqual({ visible: prose, toolCalls: 1 })
      }
    },
  )

  it.each([
    ['inline code over a soft line break', `like \`this\r\n${toolCall}\` here`],
    ['a fence nested in a list', `- Example:\n\n    \`\`\`\n    a\n\n    ${toolCall}\n    \`\`\``],
  ])('still ignores a tool call inside %s', (_name, text) => {
    for (const result of parseEverySplit(text)) {
      expect(result).toEqual({ visible: text, toolCalls: 0 })
    }
  })
})

describe('serializeCliPrompt & normalizeStructuredJsonOutput', () => {
  const imagePrompt: Parameters<typeof serializeCliPrompt>[0] = [
    {
      role: 'user',
      content: [
        { type: 'file', mediaType: 'image/png', filename: 'shot.png', data: 'AAAA' },
        { type: 'text', text: 'What is this?' },
      ],
    },
  ]

  it('numbers images across the conversation in the order they are sent', () => {
    const { images, prompt } = serializeCliPrompt([
      ...imagePrompt,
      { role: 'assistant', content: [{ type: 'text', text: 'A heron.' }] },
      {
        role: 'user',
        content: [
          { type: 'file', mediaType: 'image/webp', data: 'BBBB' },
          { type: 'file', mediaType: 'application/pdf', filename: 'a.pdf', data: 'CCCC' },
          { type: 'text', text: 'And this?' },
        ],
      },
    ])

    expect(images).toEqual(['AAAA', 'BBBB'])
    expect(prompt).toContain('User:\n[Attached image 1, named "shot.png"]\nWhat is this?')
    expect(prompt).toContain('User:\n[Attached image 2]\n[The user attached a file named "a.pdf"')
    expect(prompt).not.toMatch(/AAAA|BBBB|CCCC/)
  })

  it('says that an image cannot be seen when it is not sent', () => {
    const { images, prompt } = serializeCliPrompt(imagePrompt, { sendImages: false })

    expect(images).toEqual([])
    expect(prompt).toContain('attached an image named "shot.png"')
    expect(prompt).toContain('not visible to you')
    expect(prompt).toContain('What is this?')
    expect(prompt).not.toContain('AAAA')
  })

  it('extracts system messages and preserves multi-turn tool call and result history', () => {
    const serialized = serializeCliPrompt([
      { role: 'system', content: 'You are Local Brain.' },
      { role: 'user', content: [{ type: 'text', text: 'Find Maya budget notes.' }] },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call-1',
            toolName: 'search_records',
            input: { query: 'Maya budget' },
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-1',
            toolName: 'search_records',
            output: { type: 'json', value: { count: 1, records: [{ title: 'Q3 Budget' }] } },
          },
        ],
      },
    ])

    expect(serialized.system).toBe('You are Local Brain.')
    expect(serialized.hasToolHistory).toBe(true)
    expect(serialized.prompt).toContain('User:\nFind Maya budget notes.')
    expect(serialized.prompt).toContain(
      '<tool_call>{"id":"call-1","name":"search_records","arguments":{"query":"Maya budget"}}</tool_call>',
    )
    expect(serialized.prompt).toContain('<tool_result name="search_records" call_id="call-1">')
    expect(serialized.prompt).toContain('{"count":1,"records":[{"title":"Q3 Budget"}]}')
    expect(serialized.prompt).toContain('Continue as the Assistant based on the tool results above.')
  })

  it('unwraps markdown-fenced JSON for structured output', () => {
    expect(normalizeStructuredJsonOutput('```json\n{"title":"Maya Budget"}\n```')).toBe(
      '{"title":"Maya Budget"}',
    )
    expect(normalizeStructuredJsonOutput('Here you go: {"title":"Maya Budget"}!')).toBe(
      '{"title":"Maya Budget"}',
    )
  })
})

describe('createCliLanguageModel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('subscribes before starting and streams plain text deltas incrementally with usage and stop finishReason', async () => {
    const harness = setupEventHarness()
    let activeRunId = ''
    cliMocks.cliAiStart.mockImplementation(async (request) => {
      activeRunId = request.runId
      harness.callOrder.push(`start:${request.runId}`)
      queueMicrotask(() => {
        harness.emit(request.runId, { type: 'text-delta', text: 'Hello ' })
      })
    })

    const model = createCliLanguageModel({
      provider: 'claude',
      model: 'sonnet',
      binaryPath: '/opt/homebrew/bin/claude',
    })

    const result = streamText({
      model,
      system: 'Be concise.',
      prompt: 'Say hi.',
      maxRetries: 0,
    })

    const iterator = result.textStream[Symbol.asyncIterator]()
    const first = await iterator.next()
    expect(first).toEqual({ done: false, value: 'Hello ' })

    harness.emit(activeRunId, { type: 'text-delta', text: 'world.' })
    harness.emit(activeRunId, {
      type: 'done',
      text: 'Hello world.',
      model: 'claude-sonnet-4-5',
      inputTokens: 120,
      outputTokens: 18,
    })

    const deltas = [first.value]
    while (true) {
      const next = await iterator.next()
      if (next.done) break
      deltas.push(next.value)
    }

    expect(deltas).toEqual(['Hello ', 'world.'])
    expect(await result.text).toBe('Hello world.')
    expect(await result.finishReason).toBe('stop')
    expect(await result.usage).toMatchObject({ inputTokens: 120, outputTokens: 18 })

    const runId = cliMocks.cliAiStart.mock.calls[0]?.[0]?.runId
    expect(runId).toBeTruthy()
    expect(harness.callOrder).toEqual([`listen:${runId}`, `start:${runId}`])
    expect(harness.unlistenSpies.get(runId!)).toHaveBeenCalledTimes(1)
  })

  it('emits done.text when CLI finishes without incremental text-delta events', async () => {
    const harness = setupEventHarness()
    cliMocks.cliAiStart.mockImplementation(async (request) => {
      queueMicrotask(() => {
        harness.emit(request.runId, {
          type: 'done',
          text: 'Final only output.',
          model: 'codex-default',
        })
      })
    })

    const model = createCliLanguageModel({ provider: 'codex', model: null })
    const result = streamText({ model, prompt: 'Test', maxRetries: 0 })

    expect(await result.text).toBe('Final only output.')
    expect(await result.finishReason).toBe('stop')
  })

  it('streams tool calls through Vercel AI SDK without leaking tool-call tags', async () => {
    const harness = setupEventHarness()
    cliMocks.cliAiStart.mockImplementation(async (request) => {
      queueMicrotask(() => {
        harness.emit(request.runId, { type: 'text-delta', text: '<tool_' })
        harness.emit(request.runId, {
          type: 'text-delta',
          text: 'call>{"name":"findRecords","arguments":{"query":"project plans"}}</tool_call>',
        })
        harness.emit(request.runId, {
          type: 'done',
          text: '<tool_call>{"name":"findRecords","arguments":{"query":"project plans"}}</tool_call>',
          inputTokens: 40,
          outputTokens: 25,
        })
      })
    })

    const model = createCliLanguageModel({ provider: 'claude', model: 'sonnet' })
    const result = streamText({
      model,
      system: 'Find records.',
      prompt: 'Find project plans.',
      tools: {
        findRecords: tool({
          description: 'Search records in the brain',
          inputSchema: z.object({ query: z.string() }),
        }),
      },
      maxRetries: 0,
    })

    expect(await result.text).toBe('')
    expect(await result.finishReason).toBe('tool-calls')
    expect(await result.toolCalls).toEqual([
      expect.objectContaining({
        toolName: 'findRecords',
        input: { query: 'project plans' },
      }),
    ])

    const startRequest = cliMocks.cliAiStart.mock.calls[0]?.[0]
    expect(startRequest?.system).toContain('Find records.')
    expect(startRequest?.system).toContain('findRecords')
    expect(startRequest?.system).toContain('<tool_call>')
  })

  it('passes jsonSchema and extracts structured JSON for Output.object()', async () => {
    const harness = setupEventHarness()
    cliMocks.cliAiStart.mockImplementation(async (request) => {
      queueMicrotask(() => {
        harness.emit(request.runId, {
          type: 'done',
          text: '```json\n{"title":"Project plans"}\n```',
          model: 'claude-sonnet',
          inputTokens: 30,
          outputTokens: 10,
        })
      })
    })

    const model = createCliLanguageModel({ provider: 'claude', model: 'sonnet' })
    const result = await generateText({
      model,
      system: 'Write a short title.',
      prompt: 'A conversation about project plans.',
      output: Output.object({ schema: z.object({ title: z.string() }) }),
      maxRetries: 0,
    })

    expect(result.output).toEqual({ title: 'Project plans' })
    const startRequest = cliMocks.cliAiStart.mock.calls[0]?.[0]
    expect(startRequest?.jsonSchema).toBeTruthy()
    expect(JSON.parse(startRequest!.jsonSchema!)).toMatchObject({
      type: 'object',
      required: ['title'],
    })
  })

  it('fails immediately when abortSignal is already aborted without starting the CLI', async () => {
    setupEventHarness()
    const controller = new AbortController()
    controller.abort(new Error('Already cancelled'))

    const model = createCliLanguageModel({ provider: 'codex', model: null })
    await expect(
      model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
        abortSignal: controller.signal,
      }),
    ).rejects.toThrow('Already cancelled')

    expect(cliMocks.onCliAiEvent).not.toHaveBeenCalled()
    expect(cliMocks.cliAiStart).not.toHaveBeenCalled()
  })

  it('cancels the active CLI run and cleans up listener when aborted mid-stream', async () => {
    const harness = setupEventHarness()
    const abortController = new AbortController()

    const model = createCliLanguageModel({ provider: 'claude', model: null })
    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Long answer' }] }],
      abortSignal: abortController.signal,
    })

    const runId = cliMocks.cliAiStart.mock.calls[0]?.[0]?.runId
    expect(runId).toBeTruthy()

    const reader = stream.getReader()
    const first = await reader.read()
    expect(first.value).toEqual({ type: 'stream-start', warnings: [] })

    abortController.abort(new Error('User stopped'))
    await expect(reader.read()).rejects.toThrow('User stopped')
    expect(cliMocks.cliAiCancel).toHaveBeenCalledWith(runId)
    expect(harness.unlistenSpies.get(runId!)).toHaveBeenCalledTimes(1)
  })

  it('cancels the active CLI run when aborted mid-doGenerate', async () => {
    const harness = setupEventHarness()
    const abortController = new AbortController()
    cliMocks.cliAiStart.mockImplementation(async () => {
      queueMicrotask(() => abortController.abort(new Error('Cancelled generate')))
    })

    const model = createCliLanguageModel({ provider: 'codex', model: 'gpt-5.4' })
    await expect(
      model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
        abortSignal: abortController.signal,
      }),
    ).rejects.toThrow('Cancelled generate')

    const runId = cliMocks.cliAiStart.mock.calls[0]?.[0]?.runId
    expect(cliMocks.cliAiCancel).toHaveBeenCalledWith(runId)
    expect(harness.unlistenSpies.get(runId!)).toHaveBeenCalledTimes(1)
  })

  it('surfaces CLI error events cleanly in both doGenerate and doStream', async () => {
    const harness = setupEventHarness()
    cliMocks.cliAiStart.mockImplementation(async (request) => {
      queueMicrotask(() => {
        harness.emit(request.runId, { type: 'error', message: 'Claude CLI rate limited' })
      })
    })

    const model = createCliLanguageModel({ provider: 'claude', model: 'sonnet' })
    await expect(
      model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
      }),
    ).rejects.toThrow('Claude CLI rate limited')

    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
    })
    const parts: unknown[] = []
    const reader = stream.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      parts.push(value)
    }
    expect(parts).toContainEqual({
      type: 'error',
      error: expect.objectContaining({ message: 'Claude CLI rate limited' }),
    })
  })

  describe('when the CLI refuses attached images', () => {
    const prompt = [
      {
        role: 'user' as const,
        content: [
          { type: 'file' as const, mediaType: 'image/png', filename: 'shot.png', data: 'AAAA' },
          { type: 'text' as const, text: 'What is this?' },
        ],
      },
    ]

    /** Answer each CLI run in turn with one event. */
    function respondWith(events: readonly CliAiEvent[]): void {
      const harness = setupEventHarness()
      const remaining = [...events]
      cliMocks.cliAiStart.mockImplementation(async (request) => {
        const event = remaining.shift()
        if (!event) throw new Error('Unexpected CLI run')
        queueMicrotask(() => harness.emit(request.runId, event))
      })
    }

    async function streamedText(
      model: ReturnType<typeof createCliLanguageModel>,
    ): Promise<{ text: string; errors: string[] }> {
      const { stream } = await model.doStream({ prompt })
      let text = ''
      const errors: string[] = []
      const reader = stream.getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) return { text, errors }
        if (value.type === 'text-delta') text += value.delta
        if (value.type === 'error') errors.push(String(value.error))
      }
    }

    function startedWith(run: number): Pick<CliAiStartRequest, 'images' | 'prompt'> {
      const request = cliMocks.cliAiStart.mock.calls[run]?.[0]
      if (!request) throw new Error(`No CLI run ${run}`)
      return request
    }

    it('answers from the text, says so once, and stops sending images that turn', async () => {
      respondWith([
        { type: 'error', message: "error: unexpected argument '--image' found" },
        { type: 'done', text: 'I cannot see it.' },
        { type: 'done', text: 'Second step.' },
      ])
      const model = createCliLanguageModel({ provider: 'codex', model: null })

      const first = await streamedText(model)
      expect(first.errors).toEqual([])
      expect(first.text).toMatch(/^Codex CLI could not use the attached images.*'--image' found/)
      expect(first.text).toMatch(/I cannot see it\.$/)
      expect(startedWith(0).images).toEqual(['AAAA'])
      expect(startedWith(1).images).toEqual([])
      expect(startedWith(1).prompt).toContain('not visible to you')

      expect((await streamedText(model)).text).toBe('Second step.')
      expect(startedWith(2).images).toEqual([])
    })

    it('does not retry a failure that has nothing to do with images', async () => {
      respondWith([{ type: 'error', message: 'usage limit reached' }])
      const model = createCliLanguageModel({ provider: 'claude', model: null })

      expect(await streamedText(model)).toEqual({
        text: '',
        errors: ['Error: usage limit reached'],
      })
      expect(cliMocks.cliAiStart).toHaveBeenCalledTimes(1)
    })

    it('reports the second failure alone when the retry fails too', async () => {
      respondWith([
        { type: 'error', message: 'Could not process image' },
        { type: 'error', message: 'usage limit reached' },
      ])
      const model = createCliLanguageModel({ provider: 'claude', model: null })

      expect(await streamedText(model)).toEqual({
        text: '',
        errors: ['Error: usage limit reached'],
      })
    })

    it('cancels the retried run when the user stops', async () => {
      const harness = setupEventHarness()
      const controller = new AbortController()
      const model = createCliLanguageModel({ provider: 'claude', model: null })
      const { stream } = await model.doStream({ prompt, abortSignal: controller.signal })
      const runIds = (): string[] => cliMocks.cliAiStart.mock.calls.map(([request]) => request.runId)

      harness.emit(runIds()[0] ?? '', { type: 'error', message: 'Could not process image' })
      await vi.waitFor(() => expect(runIds()).toHaveLength(2))
      controller.abort(new Error('User stopped'))

      const reader = stream.getReader()
      await expect(reader.read().then(() => reader.read())).rejects.toThrow('User stopped')
      expect(cliMocks.cliAiCancel).toHaveBeenCalledWith(runIds()[1])
      expect(harness.handlers.size).toBe(0)
    })
  })

  it('uses distinct textPartId values across tool-call boundaries in doStream', async () => {
    const harness = setupEventHarness()
    cliMocks.cliAiStart.mockImplementation(async (request) => {
      queueMicrotask(() => {
        harness.emit(request.runId, {
          type: 'text-delta',
          text: 'Checking now.<tool_call>{"name":"findRecords","arguments":{"query":"Maya"}}</tool_call>Done.',
        })
        harness.emit(request.runId, {
          type: 'done',
          text: 'Checking now.<tool_call>{"name":"findRecords","arguments":{"query":"Maya"}}</tool_call>Done.',
        })
      })
    })

    const model = createCliLanguageModel({ provider: 'claude', model: 'sonnet' })
    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Find Maya' }] }],
      tools: [
        {
          type: 'function',
          name: 'findRecords',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
        },
      ],
    })

    const parts: Array<{ type: string; id?: string; delta?: string; toolName?: string }> = []
    const reader = stream.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      parts.push(value as { type: string; id?: string; delta?: string; toolName?: string })
    }

    const textStarts = parts.filter((part) => part.type === 'text-start').map((part) => part.id)
    const textEnds = parts.filter((part) => part.type === 'text-end').map((part) => part.id)
    expect(textStarts).toHaveLength(2)
    expect(textStarts[0]).not.toBe(textStarts[1])
    expect(textEnds).toEqual(textStarts)
    expect(parts.filter((part) => part.type === 'tool-call')).toHaveLength(1)
  })

  it('strips leaked <tool_call> tags on toolChoice none synthesis turns after tool history', async () => {
    const harness = setupEventHarness()
    const rawReply =
      'Summary answer.<tool_call>{"name":"findRecords","arguments":{"query":"more"}}</tool_call>'
    cliMocks.cliAiStart.mockImplementation(async (request) => {
      queueMicrotask(() => {
        harness.emit(request.runId, { type: 'text-delta', text: rawReply })
        harness.emit(request.runId, { type: 'done', text: rawReply })
      })
    })

    const promptWithToolHistory = [
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'What did Maya promise?' }] },
      {
        role: 'assistant' as const,
        content: [
          {
            type: 'tool-call' as const,
            toolCallId: 'call-1',
            toolName: 'findRecords',
            input: { query: 'Maya' },
          },
        ],
      },
      {
        role: 'tool' as const,
        content: [
          {
            type: 'tool-result' as const,
            toolCallId: 'call-1',
            toolName: 'findRecords',
            output: { type: 'text' as const, value: 'Maya promised the Q3 budget.' },
          },
        ],
      },
    ]

    const model = createCliLanguageModel({ provider: 'claude', model: 'sonnet' })

    const generated = await model.doGenerate({
      prompt: promptWithToolHistory,
      toolChoice: { type: 'none' },
    })
    expect(generated.finishReason).toEqual({ unified: 'stop', raw: 'stop' })
    expect(generated.content).toEqual([{ type: 'text', text: 'Summary answer.' }])

    const { stream } = await model.doStream({
      prompt: promptWithToolHistory,
      toolChoice: { type: 'none' },
    })
    const streamedParts: Array<{ type: string; delta?: string }> = []
    const reader = stream.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      streamedParts.push(value as { type: string; delta?: string })
    }
    const streamedText = streamedParts
      .filter((part) => part.type === 'text-delta')
      .map((part) => part.delta ?? '')
      .join('')
    expect(streamedText).toBe('Summary answer.')
    expect(streamedParts.some((part) => part.type === 'tool-call')).toBe(false)
  })

  it('ignores </tool_call> inside JSON strings, handles longer closing fences, and reports unclosed frames', () => {
    const events: ParsedStreamEvent[] = []
    const parser = createToolCallStreamParser({
      allowedToolNames: new Set(['remember_fact']),
      createToolCallId: () => 'call-quoted',
      onEvent: (event) => events.push(event),
    })

    const chunks = [
      'Use `<tool_call>` syntax.\n```\n<tool_call>{"name":"remember_fact","arguments":{"claim":"inside fence"}}</tool_call>\n````\n',
      '<tool_call>{"name":"remember_fact","arguments":{"claim":"Literal </tool_',
      'call> inside value"}}</tool_call>',
      '<tool_call>{"name":"remember_fact","arguments":{"claim":"truncated"}}',
    ]
    for (const chunk of chunks) parser.push(chunk)
    const flushResult = parser.flush()

    const visible = events
      .filter((event): event is Extract<ParsedStreamEvent, { type: 'text' }> => event.type === 'text')
      .map((event) => event.delta)
      .join('')
    const calls = events.filter(
      (event): event is Extract<ParsedStreamEvent, { type: 'tool-call' }> =>
        event.type === 'tool-call',
    )

    expect(flushResult).toEqual({ incompleteToolCall: true })
    expect(visible).toBe(
      'Use `<tool_call>` syntax.\n```\n<tool_call>{"name":"remember_fact","arguments":{"claim":"inside fence"}}</tool_call>\n````\n',
    )
    expect(calls).toEqual([
      {
        type: 'tool-call',
        toolCallId: 'call-quoted',
        toolName: 'remember_fact',
        input: '{"claim":"Literal </tool_call> inside value"}',
      },
    ])
  })

  it('reports an error in doGenerate and doStream when response ends with an unclosed tool call', async () => {
    const harness = setupEventHarness()
    const truncated = '<tool_call>{"name":"findRecords","arguments":{"query":"Maya"}'
    cliMocks.cliAiStart.mockImplementation(async (request) => {
      queueMicrotask(() => {
        harness.emit(request.runId, { type: 'text-delta', text: truncated })
        harness.emit(request.runId, { type: 'done', text: truncated })
      })
    })

    const model = createCliLanguageModel({ provider: 'claude', model: 'sonnet' })
    const tools = [
      {
        type: 'function' as const,
        name: 'findRecords',
        inputSchema: { type: 'object' as const, properties: { query: { type: 'string' as const } } },
      },
    ]

    await expect(
      model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Search' }] }],
        tools,
      }),
    ).rejects.toThrow(/incomplete tool call/i)

    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Search' }] }],
      tools,
    })
    const parts: Array<{ type: string; error?: unknown }> = []
    const reader = stream.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      parts.push(value as { type: string; error?: unknown })
    }
    expect(parts).toContainEqual({
      type: 'error',
      error: expect.objectContaining({ message: expect.stringMatching(/incomplete tool call/i) }),
    })
    expect(parts.some((part) => part.type === 'finish')).toBe(false)
  })

  it('fails when toolChoice requires a tool call but the CLI returns plain text', async () => {
    const harness = setupEventHarness()
    cliMocks.cliAiStart.mockImplementation(async (request) => {
      queueMicrotask(() => {
        harness.emit(request.runId, { type: 'text-delta', text: 'No tool call here.' })
        harness.emit(request.runId, { type: 'done', text: 'No tool call here.' })
      })
    })

    const model = createCliLanguageModel({ provider: 'claude', model: 'sonnet' })
    const tools = [
      {
        type: 'function' as const,
        name: 'findRecords',
        inputSchema: { type: 'object' as const, properties: { query: { type: 'string' as const } } },
      },
    ]

    await expect(
      model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Search' }] }],
        tools,
        toolChoice: { type: 'required' },
      }),
    ).rejects.toThrow(/did not invoke required a declared tool/i)

    const { stream } = await model.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Search' }] }],
      tools,
      toolChoice: { type: 'tool', toolName: 'findRecords' },
    })
    const parts: Array<{ type: string; error?: unknown }> = []
    const reader = stream.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      parts.push(value as { type: string; error?: unknown })
    }
    expect(parts).toContainEqual({
      type: 'error',
      error: expect.objectContaining({ message: expect.stringMatching(/findRecords/) }),
    })
  })

  it('disposes the event listener when aborted while onCliAiEvent registration is pending', async () => {
    const controller = new AbortController()
    const unlistenSpy = vi.fn()
    let resolveListen!: (stop: () => void) => void
    cliMocks.onCliAiEvent.mockImplementationOnce(
      () =>
        new Promise<() => void>((resolve) => {
          resolveListen = resolve
        }),
    )

    const model = createCliLanguageModel({ provider: 'claude', model: 'sonnet' })
    const pending = model.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Cancel early' }] }],
      abortSignal: controller.signal,
    })

    controller.abort()
    resolveListen(unlistenSpy)

    await expect(pending).rejects.toThrow(/abort/i)
    expect(unlistenSpy).toHaveBeenCalledTimes(1)
    expect(cliMocks.cliAiStart).not.toHaveBeenCalled()
  })
})
