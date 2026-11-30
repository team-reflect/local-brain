// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createEvent, act, fireEvent, screen, waitFor } from '@testing-library/react'
import type { UIMessage } from 'ai'
import { QueryClient } from '@tanstack/react-query'
import { ChatSurface } from './chat'
import { CitationList } from '../components/citation-list'
import { ASK_QUERY_EVENT, ASK_QUERY_STORAGE_KEY } from '../components/command-palette'
import { CHAT_COMPOSER_PLACEHOLDER } from '../components/chat/chat-composer'
import { ASK_STARTER_PROMPTS } from '../components/chat/chat-message-list'
import { InspectorSheetProvider } from '../components/inspector-sheet'
import { CHAT_IDLE_CUTOFF_MS } from '../providers/chat-session'
import { installFakeBridge, renderWithProviders } from '../test/utils'
import { rememberChatApprovalDatabaseIdentity } from '../lib/ai/chat-approval'

const chatMocks = vi.hoisted(() => ({
  addToolApprovalResponse: vi.fn(),
  sendMessage: vi.fn(),
  setMessages: vi.fn(),
  stop: vi.fn(),
  messages: [] as UIMessage[],
  status: 'ready' as string,
  useChatConfig: null as unknown,
}))

const transportMocks = vi.hoisted(() => ({
  createCalls: 0,
  options: null as {
    modelSelection?: { configId: string; modelId: string } | null
    getModelSelection?: () => { configId: string; modelId: string } | null
    onConversationTitleUpdated?: (conversationId: string) => void
  } | null,
  transport: {
    sendMessages: vi.fn(),
    reconnectToStream: vi.fn(),
  },
}))

vi.mock('@ai-sdk/react', () => ({
  useChat: (config: unknown) => {
    chatMocks.useChatConfig = config
    return {
      addToolApprovalResponse: chatMocks.addToolApprovalResponse,
      error: undefined,
      messages: chatMocks.messages,
      sendMessage: chatMocks.sendMessage,
      setMessages: chatMocks.setMessages,
      status: chatMocks.status,
      stop: chatMocks.stop,
    }
  },
}))

vi.mock('../lib/ai/chat-transport', () => ({
  createChatTransport: (options?: {
    modelSelection?: { configId: string; modelId: string } | null
    getModelSelection?: () => { configId: string; modelId: string } | null
    onConversationTitleUpdated?: (conversationId: string) => void
  }) => {
    transportMocks.createCalls += 1
    transportMocks.options = options ?? null
    return transportMocks.transport
  },
}))

const assistantMessage = (id: string, text: string, state: 'done' | 'streaming' = 'done'): UIMessage => ({
  id,
  role: 'assistant',
  parts: [{ type: 'text', text, state }],
})

const userMessage = (id: string, text: string): UIMessage => ({
  id,
  role: 'user',
  parts: [{ type: 'text', text }],
})

const toolMessage = (
  id: string,
  toolName: string,
  state: string,
  input: Record<string, unknown>,
  output?: Record<string, unknown>,
  approval?: Record<string, unknown>,
): UIMessage =>
  ({
    id,
    role: 'assistant',
    parts: [
      {
        type: `tool-${toolName}`,
        toolCallId: 'tc-1',
        state,
        input,
        ...(output ? { output } : {}),
        ...(approval ? { approval } : {}),
      },
    ],
  }) as unknown as UIMessage

function installChatBridgeWithProvider(): void {
  installFakeBridge({
    query: (_sql, params) => {
      const key = params[0]
      if (key === 'model.aiProviders') {
        return [
          {
            valueJson: JSON.stringify([
              { id: 'provider-1', provider: 'openai', model: 'gpt-5.1', keyHint: '12345' },
            ]),
          },
        ]
      }
      if (key === 'model.defaultAiProviderId') {
        return [{ valueJson: JSON.stringify('provider-1') }]
      }
      return []
    },
  })
}

async function renderReadyChat(): Promise<void> {
  renderWithProviders(<ChatSurface conversationId={undefined} />)
  await screen.findByLabelText('Chat message')
}

function triggerChatRender(value: string): void {
  fireEvent.change(screen.getByLabelText('Chat message'), { target: { value } })
}

function expectThinkingIndicator(): void {
  const thinking = screen.getByLabelText('Thinking')
  const thinkingText = thinking.querySelector('[data-slot="marker-content"]')

  expect(thinking).not.toBeNull()
  expect(thinkingText?.textContent).toBe('Thinking…')
  expect(thinkingText?.classList.contains('animate-pulse')).toBe(true)
}

describe('ChatSurface', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.history.replaceState({}, '', '/chat')
    window.sessionStorage.removeItem(ASK_QUERY_STORAGE_KEY)
    chatMocks.messages = []
    chatMocks.status = 'ready'
    chatMocks.useChatConfig = null
    chatMocks.setMessages.mockImplementation(() => undefined)
    transportMocks.createCalls = 0
    transportMocks.options = null
    chatMocks.sendMessage.mockResolvedValue(undefined)
    installChatBridgeWithProvider()
  })

  it('stops an in-flight Chat when the brain workspace unmounts', async () => {
    const rendered = renderWithProviders(<ChatSurface conversationId={undefined} />)
    await screen.findByLabelText('Chat message')

    rendered.unmount()

    expect(chatMocks.stop).toHaveBeenCalledTimes(1)
  })

  it('prompts users to add an AI provider before chatting', async () => {
    installFakeBridge({ queryRows: [] })
    renderWithProviders(<ChatSurface conversationId={undefined} />)

    expect(screen.queryByLabelText('Chat message')).toBeNull()
    expect(await screen.findByText(/Add an AI provider to start chatting/)).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Add an AI provider' }))
    await waitFor(() => expect(window.location.pathname + window.location.search).toBe('/settings?section=ai-providers'))
    expect(screen.queryByLabelText('Chat message')).toBeNull()
  })

  it('sends a new UI message instead of replacing a missing message id', async () => {
    await renderReadyChat()

    const textarea = screen.getByLabelText('Chat message')
    expect(textarea.getAttribute('placeholder')).toBe(CHAT_COMPOSER_PLACEHOLDER)

    fireEvent.change(textarea, {
      target: { value: 'What changed this week?' },
    })
    fireEvent.click(screen.getByRole('button', { name: /Send/ }))

    await waitFor(() => expect(chatMocks.sendMessage).toHaveBeenCalled())
    const [message] = chatMocks.sendMessage.mock.calls[0] as [Record<string, unknown>]
    expect(message).toMatchObject({
      role: 'user',
      parts: [{ type: 'text', text: 'What changed this week?' }],
    })
    expect(message['id']).toEqual(expect.any(String))
    expect(message).not.toHaveProperty('messageId')
  })

  it('configures automatic continuation after tool approval', async () => {
    await renderReadyChat()

    const config = chatMocks.useChatConfig as Record<string, unknown>
    expect(config['sendAutomaticallyWhen']).toEqual(expect.any(Function))
  })

  it('invalidates the conversation rail when a generated title is saved', async () => {
    await renderReadyChat()
    const invalidateSpy = vi.spyOn(QueryClient.prototype, 'invalidateQueries')

    transportMocks.options?.onConversationTitleUpdated?.('chat-1')

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['chat-conversations'] })
    invalidateSpy.mockRestore()
  })

  it('lets the chat composer choose another configured provider model', async () => {
    await renderReadyChat()

    const trigger = screen.getByRole('button', { name: 'Model' })
    fireEvent.keyDown(trigger, { key: 'Enter' })
    const mini = await screen.findByRole('menuitem', { name: 'GPT-5.4 mini' })
    fireEvent.click(mini)

    await waitFor(() =>
      expect(transportMocks.options?.getModelSelection?.()).toEqual({
        configId: 'provider-1',
        modelId: 'gpt-5.4-mini',
      }),
    )
    expect(transportMocks.createCalls).toBe(1)
  })

  it('renders settled assistant text as markdown (bold and list)', async () => {
    chatMocks.messages = [
      assistantMessage('a1', '**Bold** answer.\n\n- item one\n- item two'),
    ]
    await renderReadyChat()

    // react-markdown should turn **Bold** into a <strong> element
    expect(screen.getByText('Bold')).not.toBeNull()
    // List items should be rendered
    expect(screen.getByText('item one')).not.toBeNull()
    expect(screen.getByText('item two')).not.toBeNull()
  })

  it('renders streaming assistant text as live markdown', async () => {
    chatMocks.status = 'streaming'
    chatMocks.messages = [
      assistantMessage('a1', '**Bold** text still streaming', 'streaming'),
    ]
    await renderReadyChat()

    const boldEl = screen.getByText('Bold')
    expect(boldEl.tagName).toBe('STRONG')
    expect(screen.getByText(/text still streaming/)).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Copy reply' })).toBeNull()
  })

  it('hides the Thinking indicator once streaming content is visible', async () => {
    chatMocks.status = 'streaming'
    chatMocks.messages = [
      assistantMessage('a1', 'Here is what I found…', 'streaming'),
    ]
    await renderReadyChat()

    expect(screen.queryByLabelText('Thinking')).toBeNull()
  })

  it('hides the Thinking indicator once streaming reasoning is visible', async () => {
    chatMocks.status = 'streaming'
    chatMocks.messages = [
      {
        id: 'a1',
        role: 'assistant',
        parts: [{ type: 'reasoning', text: 'Checking local context…' }],
      } as unknown as UIMessage,
    ]
    await renderReadyChat()

    const reasoning = screen.getByText('Checking local context…').closest('[data-slot="marker"]')

    expect(reasoning?.classList.contains('text-xs')).toBe(true)
    expect(screen.queryByLabelText('Thinking')).toBeNull()
  })

  it('shows Thinking indicator when streaming but no content yet', async () => {
    chatMocks.status = 'streaming'
    chatMocks.messages = [
      { id: 'a1', role: 'assistant', parts: [] } as unknown as UIMessage,
    ]
    await renderReadyChat()

    expectThinkingIndicator()
  })

  it('shows Thinking indicator when submitted (before streaming starts)', async () => {
    chatMocks.status = 'submitted'
    chatMocks.messages = []
    await renderReadyChat()

    expectThinkingIndicator()
  })

  it('renders messages inside the shadcn message scroller', async () => {
    chatMocks.messages = [assistantMessage('a1', 'Initial answer')]
    await renderReadyChat()

    const scroller = screen.getByLabelText('Chat messages')
    const scrollButton = screen.getByRole('button', { name: 'Scroll to end' })

    expect(scroller.getAttribute('data-slot')).toBe('message-scroller-viewport')
    expect(scrollButton.getAttribute('data-slot')).toBe('message-scroller-button')
    expect(screen.getByText('Initial answer')).not.toBeNull()
  })

  it('updates streaming content inside the shadcn message scroller', async () => {
    chatMocks.messages = [assistantMessage('a1', 'Initial answer')]
    await renderReadyChat()

    chatMocks.status = 'streaming'
    chatMocks.messages = [assistantMessage('a1', 'Initial answer with more streamed content', 'streaming')]
    triggerChatRender('tick')

    expect(screen.getByText('Initial answer with more streamed content')).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Scroll to end' })).not.toBeNull()
  })

  it('keeps settled markdown mounted while a later message streams', async () => {
    const settled = assistantMessage('a1', '[Reference](https://example.com)')
    chatMocks.status = 'streaming'
    chatMocks.messages = [settled, assistantMessage('a2', 'Working', 'streaming')]
    await renderReadyChat()

    const reference = screen.getByRole('link', { name: 'Reference' })
    reference.focus()
    expect(document.activeElement).toBe(reference)

    chatMocks.messages = [settled, assistantMessage('a2', 'Working… still', 'streaming')]
    triggerChatRender('preserve focus')

    expect(screen.getByRole('link', { name: 'Reference' })).toBe(reference)
    expect(document.activeElement).toBe(reference)
    expect(screen.getByText('Working… still')).not.toBeNull()
  })

  it('renders a newly submitted user message as a scroller item', async () => {
    chatMocks.messages = [assistantMessage('a1', 'Initial answer')]
    await renderReadyChat()

    chatMocks.messages = [assistantMessage('a1', 'Initial answer'), userMessage('u1', 'Follow up')]
    triggerChatRender('follow up')

    const scrollerItems = document.querySelectorAll('[data-slot="message-scroller-item"]')

    expect(screen.getByText('Follow up')).not.toBeNull()
    expect(scrollerItems.length).toBe(2)
  })

  it('renders earlier text parts as live markdown when a tool part follows during streaming', async () => {
    chatMocks.status = 'streaming'
    chatMocks.messages = [
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          { type: 'text', text: '**Bold** text before tool', state: 'done' },
          {
            type: 'tool-search_records',
            toolCallId: 'tc-1',
            state: 'input-streaming',
            input: { query: 'test' },
          },
        ],
      } as unknown as UIMessage,
    ]
    await renderReadyChat()

    const boldEl = screen.getByText('Bold')
    expect(boldEl.tagName).toBe('STRONG')
    expect(screen.getByText(/text before tool/)).not.toBeNull()
  })

  it('renders a pending search_records tool chip', async () => {
    chatMocks.messages = [
      toolMessage('a1', 'search_records', 'input-available', { query: 'Maya budget' }),
    ]
    await renderReadyChat()

    expect(screen.getByText(/Searched "Maya budget"/)).not.toBeNull()
  })

  it('renders a settled search_records tool chip and opens citation pills in the inspector sheet without leaving chat', async () => {
    chatMocks.messages = [
      toolMessage(
        'a1',
        'search_records',
        'output-available',
        { query: 'Maya budget' },
        {
          records: [
            {
              recordType: 'interaction',
              recordId: 'i1',
              recordRef: 'interaction:i1',
              title: 'Call with Maya',
              date: '2026-06-18T00:00:00.000Z',
              evidence: [{ chunkId: 'chunk-1', snippet: 'budget' }],
            },
          ],
          count: 1,
        },
      ),
    ]
    renderWithProviders(
      <InspectorSheetProvider
        renderers={{
          interaction: (id) => <div data-testid="inspected-interaction">Inspecting {id}</div>,
        }}
      >
        <ChatSurface conversationId={undefined} />
      </InspectorSheetProvider>,
    )
    await screen.findByLabelText('Chat message')

    expect(screen.getByText(/Searched "Maya budget"/)).not.toBeNull()
    expect(screen.getByText(/1 result/)).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Call with Maya/ }))
    expect(await screen.findByTestId('inspected-interaction')).not.toBeNull()
    expect(screen.getByTestId('inspected-interaction').textContent).toBe('Inspecting i1')
    expect(window.location.pathname).toBe('/chat')
  })

  it('does not validate a citation from a different assistant message', async () => {
    chatMocks.messages = [
      toolMessage(
        'a1',
        'search_records',
        'output-available',
        { query: 'Maya budget' },
        {
          records: [{
            recordType: 'interaction',
            recordId: 'i1',
            recordRef: 'interaction:i1',
            title: 'Call with Maya',
            evidence: [{ chunkId: 'chunk-1', snippet: 'budget' }],
          }],
          count: 1,
        },
      ),
      assistantMessage(
        'a2',
        'Cross-turn [[record:interaction:i1#chunk-1]] must remain inert.',
      ),
    ]
    await renderReadyChat()

    expect(screen.getByText(/\[\[record:interaction:i1#chunk-1\]\]/)).not.toBeNull()
  })

  it('renders a list_projects tool chip', async () => {
    chatMocks.messages = [
      toolMessage('a1', 'list_projects', 'output-available', {}, { projects: [], count: 3 }),
    ]
    await renderReadyChat()

    expect(screen.getByText(/Listed projects/)).not.toBeNull()
    expect(screen.getByText(/3 projects/)).not.toBeNull()
  })

  it('adds explicit spacing between stacked approval cards', async () => {
    chatMocks.messages = [
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          {
            type: 'tool-create_task',
            toolCallId: 'tc-1',
            state: 'approval-requested',
            input: { title: 'Send the investor update' },
            approval: { id: 'approval-1' },
          },
          {
            type: 'tool-create_task',
            toolCallId: 'tc-2',
            state: 'approval-requested',
            input: { title: 'Schedule the review' },
            approval: { id: 'approval-2' },
          },
        ],
      } as unknown as UIMessage,
    ]
    await renderReadyChat()

    const approvals = screen.getAllByText('Create task')
    expect(approvals).toHaveLength(2)
    const content = approvals[0]?.closest('[data-slot="bubble-content"]')
    expect(content).not.toBeNull()
    expect(approvals[1]?.closest('[data-slot="bubble-content"]')).toBe(content)
    expect(content?.classList.contains('flex')).toBe(true)
    expect(content?.classList.contains('flex-col')).toBe(true)
    expect(content?.classList.contains('gap-2')).toBe(true)
  })

  it('executes approved write tools immediately and updates the approval chip', async () => {
    const calls: Array<{ command: string; args: Record<string, unknown> }> = []
    installFakeBridge({
      respond: (command, args) => {
        calls.push({ command, args })
        return undefined
      },
      query: (_sql, params) => {
        const key = params[0]
        if (key === 'model.aiProviders') {
          return [
            {
              valueJson: JSON.stringify([
                { id: 'provider-1', provider: 'openai', model: 'gpt-5.1', keyHint: '12345' },
              ]),
            },
          ]
        }
        if (key === 'model.defaultAiProviderId') {
          return [{ valueJson: JSON.stringify('provider-1') }]
        }
        return []
      },
    })
    chatMocks.messages = [
      toolMessage(
        'a1',
        'create_task',
        'approval-requested',
        { title: 'Send budget' },
        undefined,
        { id: 'approval-1' },
      ),
    ]
    await renderReadyChat()
    rememberChatApprovalDatabaseIdentity('approval-1', {
      databasePath: '/test/brain.sqlite',
      generation: 1,
    })

    expect(screen.getByText('Create task')).not.toBeNull()
    expect(screen.getByText('Send budget')).not.toBeNull()
    expect(screen.queryByText('Approve')).toBeNull()
    const approveButton = screen.getByRole('button', { name: /Approve create task/ })
    fireEvent.click(approveButton)
    fireEvent.click(approveButton)

    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.command === 'db_execute' &&
            String(call.args['sql']).includes('insert into "tasks"'),
        ),
      ).toBe(true),
    )
    expect(
      calls.filter(
        (call) =>
          call.command === 'db_execute' &&
          String(call.args['sql']).includes('insert into "tasks"'),
      ),
    ).toHaveLength(1)
    await waitFor(() => expect(chatMocks.setMessages).toHaveBeenCalled())
    const nextMessages = chatMocks.setMessages.mock.calls.at(-1)?.[0] as UIMessage[]
    const nextPart = nextMessages[0]?.parts[0] as Record<string, unknown> | undefined
    expect(nextPart).toMatchObject({
      type: 'tool-create_task',
      state: 'output-available',
      approval: { id: 'approval-1', approved: true },
      output: { kind: 'task', action: 'created' },
    })
    await waitFor(() =>
      expect(
        calls.some(
          (call) => {
            const statements = call.args['statements']
            return call.command === 'db_batch' &&
              Array.isArray(statements) &&
              statements.some(
                (statement) =>
                  typeof statement === 'object' &&
                  statement !== null &&
                  String((statement as Record<string, unknown>)['sql']).includes('update "chat_messages"'),
              )
          },
        ),
      ).toBe(true),
    )
    expect(chatMocks.addToolApprovalResponse).not.toHaveBeenCalled()
  })

  it('keeps the input editable but blocks submit while tool approval is pending', async () => {
    chatMocks.messages = [
      toolMessage(
        'a1',
        'create_task',
        'approval-requested',
        { title: 'Send budget' },
        undefined,
        { id: 'approval-1' },
      ),
    ]
    await renderReadyChat()

    const textarea = screen.getByLabelText('Chat message')
    const sendButton = screen.getByRole('button', { name: /Send/ })
    const config = chatMocks.useChatConfig as {
      sendAutomaticallyWhen?: (options: { messages: UIMessage[] }) => boolean
    }
    expect(config.sendAutomaticallyWhen?.({ messages: chatMocks.messages })).toBe(false)
    expect(textarea).toHaveProperty('disabled', false)
    expect(sendButton).toHaveProperty('disabled', true)
    fireEvent.change(textarea, { target: { value: 'Start a new turn' } })
    expect(textarea).toHaveProperty('value', 'Start a new turn')
    fireEvent.click(sendButton)
    expect(chatMocks.sendMessage).not.toHaveBeenCalled()
  })

  it('settles a restored stale approval with retry guidance and unlocks the composer', async () => {
    const calls: Array<{ command: string; args: Record<string, unknown> }> = []
    installFakeBridge({
      respond: (command, args) => {
        calls.push({ command, args })
        return undefined
      },
      query: (_sql, params) => {
        const key = params[0]
        if (key === 'model.aiProviders') {
          return [{
            valueJson: JSON.stringify([
              { id: 'provider-1', provider: 'openai', model: 'gpt-5.1', keyHint: '12345' },
            ]),
          }]
        }
        if (key === 'model.defaultAiProviderId') {
          return [{ valueJson: JSON.stringify('provider-1') }]
        }
        return []
      },
    })
    chatMocks.setMessages.mockImplementation((messages: UIMessage[]) => {
      chatMocks.messages = messages
    })
    chatMocks.messages = [
      toolMessage(
        'a1',
        'create_task',
        'approval-requested',
        { title: 'Send budget', description: 'Contains private forecast details.' },
        undefined,
        { id: 'approval-restored' },
      ),
    ]
    await renderReadyChat()

    expect(screen.getByText('description')).not.toBeNull()
    expect(screen.getByText('Contains private forecast details.')).not.toBeNull()
    const textarea = screen.getByLabelText('Chat message')
    fireEvent.change(textarea, { target: { value: 'Try that again' } })
    fireEvent.click(screen.getByRole('button', { name: /Approve create task/ }))

    expect(await screen.findByText(/This approval is no longer valid\. Retry the request\./)).not.toBeNull()
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Send/ })).toHaveProperty('disabled', false)
    })
    expect(textarea).toHaveProperty('value', 'Try that again')
    expect(
      calls.some(
        (call) =>
          call.command === 'db_execute' &&
          String(call.args['sql']).includes('insert into "tasks"'),
      ),
    ).toBe(false)
    expect(chatMocks.addToolApprovalResponse).not.toHaveBeenCalled()
  })

  it('unlocks the composer without executing when approval persistence fails', async () => {
    const calls: Array<{ command: string; args: Record<string, unknown> }> = []
    installFakeBridge({
      respond: (command, args) => {
        calls.push({ command, args })
        const statements = args['statements']
        if (
          command === 'db_batch' &&
          Array.isArray(statements) &&
          statements.some((statement) =>
            typeof statement === 'object' &&
            statement !== null &&
            String((statement as Record<string, unknown>)['sql']).includes('update "chat_messages"'),
          )
        ) {
          return Promise.reject(new Error('disk full'))
        }
        return undefined
      },
      query: (_sql, params) => {
        const key = params[0]
        if (key === 'model.aiProviders') {
          return [{
            valueJson: JSON.stringify([
              { id: 'provider-1', provider: 'openai', model: 'gpt-5.1', keyHint: '12345' },
            ]),
          }]
        }
        if (key === 'model.defaultAiProviderId') {
          return [{ valueJson: JSON.stringify('provider-1') }]
        }
        return []
      },
    })
    chatMocks.setMessages.mockImplementation((messages: UIMessage[]) => {
      chatMocks.messages = messages
    })
    chatMocks.messages = [
      toolMessage(
        'a1',
        'create_task',
        'approval-requested',
        { title: 'Send budget' },
        undefined,
        { id: 'approval-persist-failure' },
      ),
    ]
    await renderReadyChat()
    rememberChatApprovalDatabaseIdentity('approval-persist-failure', {
      databasePath: '/test/brain.sqlite',
      generation: 1,
    })

    const textarea = screen.getByLabelText('Chat message')
    fireEvent.change(textarea, { target: { value: 'Try that again' } })
    fireEvent.click(screen.getByRole('button', { name: /Approve create task/ }))

    expect(await screen.findByText(/Could not save this approval\. Retry the request\./)).not.toBeNull()
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Send/ })).toHaveProperty('disabled', false)
    })
    expect(
      calls.some(
        (call) =>
          call.command === 'db_execute' &&
          String(call.args['sql']).includes('insert into "tasks"'),
      ),
    ).toBe(false)
  })

  it('keeps the input editable but blocks submit while an approved write tool is executing', async () => {
    let insertStarted = false
    let resolveInsert: () => void = () => {
      throw new Error('Expected task insert to be pending.')
    }
    installFakeBridge({
      respond: (command, args) => {
        if (command === 'db_execute' && String(args['sql']).includes('insert into "tasks"')) {
          insertStarted = true
          return new Promise<number>((resolve) => {
            resolveInsert = () => resolve(1)
          })
        }
        return undefined
      },
      query: (_sql, params) => {
        const key = params[0]
        if (key === 'model.aiProviders') {
          return [
            {
              valueJson: JSON.stringify([
                { id: 'provider-1', provider: 'openai', model: 'gpt-5.1', keyHint: '12345' },
              ]),
            },
          ]
        }
        if (key === 'model.defaultAiProviderId') {
          return [{ valueJson: JSON.stringify('provider-1') }]
        }
        return []
      },
    })
    chatMocks.setMessages.mockImplementation((messages: UIMessage[]) => {
      chatMocks.messages = messages
    })
    chatMocks.messages = [
      toolMessage(
        'a1',
        'create_task',
        'approval-requested',
        { title: 'Send budget' },
        undefined,
        { id: 'approval-1' },
      ),
    ]
    await renderReadyChat()
    rememberChatApprovalDatabaseIdentity('approval-1', {
      databasePath: '/test/brain.sqlite',
      generation: 1,
    })

    fireEvent.click(screen.getByRole('button', { name: /Approve create task/ }))
    await waitFor(() => expect(insertStarted).toBe(true))
    await waitFor(() => {
      const message = chatMocks.messages[0]
      const part = message?.parts[0] as Record<string, unknown> | undefined
      expect(part).toMatchObject({ state: 'approval-responded' })
    })

    const textarea = screen.getByLabelText('Chat message')
    const sendButton = screen.getByRole('button', { name: /Send/ })
    expect(textarea).toHaveProperty('disabled', false)
    expect(sendButton).toHaveProperty('disabled', true)
    fireEvent.change(textarea, { target: { value: 'Start a new turn' } })
    expect(textarea).toHaveProperty('value', 'Start a new turn')
    fireEvent.click(sendButton)
    expect(chatMocks.sendMessage).not.toHaveBeenCalled()

    resolveInsert()
    await waitFor(() => {
      const message = chatMocks.messages[0]
      const part = message?.parts[0] as Record<string, unknown> | undefined
      expect(part).toMatchObject({ state: 'output-available' })
    })
  })

  it('keeps the input editable, blocks submit, and shows Stop while chat is streaming', async () => {
    chatMocks.status = 'streaming'
    chatMocks.messages = [
      assistantMessage('a1', 'Checking local context...', 'streaming'),
    ]
    await renderReadyChat()

    const textarea = screen.getByLabelText('Chat message')
    const stopButton = screen.getByRole('button', { name: 'Stop' })
    expect(screen.queryByRole('button', { name: /Send/ })).toBeNull()
    expect(textarea).toHaveProperty('disabled', false)
    fireEvent.change(textarea, { target: { value: 'Follow up' } })
    expect(textarea).toHaveProperty('value', 'Follow up')
    fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(chatMocks.sendMessage).not.toHaveBeenCalled()

    fireEvent.click(stopButton)
    expect(chatMocks.stop).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(textarea, { key: 'Escape' })
    expect(chatMocks.stop).toHaveBeenCalledTimes(2)
  })

  it('renders persisted tool chip correctly (reloaded conversation)', async () => {
    // Simulates messages already hydrated (e.g. restored from DB via setMessages).
    // conversationId is undefined here so displayedMessages = messages immediately.
    chatMocks.messages = [
      toolMessage(
        'a1',
        'search_records',
        'output-available',
        { query: 'Atlas deadline' },
        { hits: [], count: 0 },
      ),
    ]
    await renderReadyChat()

    expect(screen.getByText(/Searched "Atlas deadline"/)).not.toBeNull()
    expect(screen.getByText(/0 results/)).not.toBeNull()
  })

  it('deletes the active conversation from the Threads popover after confirmation', async () => {
    const calls: Array<{ command: string; args: Record<string, unknown> }> = []
    installFakeBridge({
      respond: (command, args) => {
        calls.push({ command, args })
        return undefined
      },
      query: (sql, params) => {
        const key = params[0]
        if (key === 'model.aiProviders') {
          return [
            {
              valueJson: JSON.stringify([
                { id: 'provider-1', provider: 'openai', model: 'gpt-5.1', keyHint: '12345' },
              ]),
            },
          ]
        }
        if (key === 'model.defaultAiProviderId') {
          return [{ valueJson: JSON.stringify('provider-1') }]
        }
        if (sql.includes('from "chat_conversations"')) {
          return [
            {
              id: 'chat-1',
              title: 'Northwind planning',
              createdAt: '2026-06-21T00:00:00.000Z',
              updatedAt: '2026-06-21T00:00:00.000Z',
              archivedAt: null,
            },
          ]
        }
        if (sql.includes('from "chat_messages"')) return []
        return []
      },
    })
    window.history.replaceState({}, '', '/chat?conversation=chat-1')

    renderWithProviders(<ChatSurface conversationId="chat-1" />)

    expect(await screen.findByText('Northwind planning')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Threads' }))
    const actionsButton = await screen.findByLabelText('Conversation actions for Northwind planning')
    actionsButton.focus()
    fireEvent.keyDown(actionsButton, { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitem', { name: /Delete conversation/ }))
    expect(await screen.findByText('Delete conversation?')).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.command === 'db_execute' &&
            String(call.args['sql']).includes('update "chat_conversations"') &&
            ((call.args['params'] as unknown[]) ?? []).includes('chat-1'),
        ),
      ).toBe(true),
    )
    await waitFor(() => expect(window.location.pathname + window.location.search).toBe('/chat'))
    expect(chatMocks.setMessages).toHaveBeenCalledWith([])
  })

  it('filters and renames threads inside the Threads popover', async () => {
    const calls: Array<{ command: string; args: Record<string, unknown> }> = []
    installFakeBridge({
      respond: (command, args) => {
        calls.push({ command, args })
        return undefined
      },
      query: (sql, params) => {
        const key = params[0]
        if (key === 'model.aiProviders') {
          return [
            {
              valueJson: JSON.stringify([
                { id: 'provider-1', provider: 'openai', model: 'gpt-5.4', keyHint: '12345' },
              ]),
            },
          ]
        }
        if (key === 'model.defaultAiProviderId') {
          return [{ valueJson: JSON.stringify('provider-1') }]
        }
        if (sql.includes('from "chat_conversations"')) {
          return [
            {
              id: 'chat-1',
              title: 'Northwind planning',
              createdAt: '2026-06-21T00:00:00.000Z',
              updatedAt: '2026-06-21T00:00:00.000Z',
              archivedAt: null,
            },
            {
              id: 'chat-2',
              title: 'House remodel',
              createdAt: '2026-06-20T00:00:00.000Z',
              updatedAt: '2026-06-20T00:00:00.000Z',
              archivedAt: null,
            },
          ]
        }
        return []
      },
    })

    renderWithProviders(<ChatSurface conversationId={undefined} />)
    await screen.findByLabelText('Chat message')

    fireEvent.click(screen.getByRole('button', { name: 'Threads' }))
    const search = await screen.findByLabelText('Search threads')
    fireEvent.change(search, { target: { value: 'House' } })
    expect(screen.getByText('House remodel')).not.toBeNull()
    expect(screen.queryByText('Northwind planning')).toBeNull()

    const actions = screen.getByLabelText('Conversation actions for House remodel')
    actions.focus()
    fireEvent.keyDown(actions, { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitem', { name: /Rename thread/ }))

    const titleInput = await screen.findByLabelText('Thread title')
    fireEvent.change(titleInput, { target: { value: 'Kitchen remodel' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.command === 'db_execute' &&
            String(call.args['sql']).includes('update "chat_conversations"') &&
            ((call.args['params'] as unknown[]) ?? []).includes('Kitchen remodel'),
        ),
      ).toBe(true),
    )
  })

  it('shows smart recall starter chips on a fresh thread and submits on click', async () => {
    await renderReadyChat()

    expect(screen.getByText('Ask your brain')).not.toBeNull()
    for (const prompt of ASK_STARTER_PROMPTS) {
      expect(screen.getByRole('button', { name: prompt })).not.toBeNull()
    }

    fireEvent.click(screen.getByRole('button', { name: 'What am I waiting on?' }))
    await waitFor(() => expect(chatMocks.sendMessage).toHaveBeenCalledTimes(1))
    expect(chatMocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        role: 'user',
        parts: [{ type: 'text', text: 'What am I waiting on?' }],
      }),
    )
  })

  it('adds top breathing room and max-w-3xl lane to loaded message lists', async () => {
    chatMocks.messages = [userMessage('u1', 'First message'), assistantMessage('a1', 'Answer')]
    await renderReadyChat()

    const content = document.querySelector('[data-slot="message-scroller-content"]')
    expect(content).not.toBeNull()
    expect(content?.classList.contains('pt-6')).toBe(true)
    expect(content?.classList.contains('max-w-3xl')).toBe(true)
  })

  it('auto-submits a ?q= query handoff once and clears the URL parameter', async () => {
    window.history.replaceState({}, '', '/chat?q=Summarize%20open%20House%20items')
    renderWithProviders(<ChatSurface conversationId={undefined} />)

    await waitFor(() => expect(chatMocks.sendMessage).toHaveBeenCalledTimes(1))
    expect(chatMocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        role: 'user',
        parts: [{ type: 'text', text: 'Summarize open House items' }],
      }),
    )
    expect(new URLSearchParams(window.location.search).has('q')).toBe(false)
  })

  it('handles in-place local-brain:ask-query events when already on /chat', async () => {
    await renderReadyChat()

    act(() => {
      window.dispatchEvent(
        new CustomEvent<string>(ASK_QUERY_EVENT, { detail: "What's on my calendar this week?" }),
      )
    })

    await waitFor(() => expect(chatMocks.sendMessage).toHaveBeenCalledTimes(1))
    expect(chatMocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        role: 'user',
        parts: [{ type: 'text', text: "What's on my calendar this week?" }],
      }),
    )
  })

  it('falls back gracefully when the saved model is missing or deprecated', async () => {
    installFakeBridge({
      query: (_sql, params) => {
        const key = params[0]
        if (key === 'model.aiProviders') {
          return [
            {
              valueJson: JSON.stringify([
                { id: 'provider-1', provider: 'openai', model: 'deprecated-model-x', keyHint: '12345' },
              ]),
            },
          ]
        }
        if (key === 'model.defaultAiProviderId') {
          return [{ valueJson: JSON.stringify('provider-1') }]
        }
        return []
      },
    })

    await renderReadyChat()

    const modelTrigger = screen.getByRole('button', { name: 'Model' })
    expect(modelTrigger.textContent?.trim()).not.toBe('')
    expect(transportMocks.options?.getModelSelection?.()).toEqual({
      configId: 'provider-1',
      modelId: 'gpt-5.6',
    })
  })

  it('opens CitationList pills in the slide-over inspector sheet without navigating away', async () => {
    window.history.replaceState({}, '', '/chat')
    renderWithProviders(
      <InspectorSheetProvider
        renderers={{
          document: (id) => <div data-testid="inspected-doc">Document {id}</div>,
        }}
      >
        <CitationList
          citations={[
            {
              id: 'c1',
              note: null,
              quote: 'Countertop install scheduled for Tuesday.',
              sourceType: 'document',
              sourceId: 'doc-42',
              sourceTitle: 'House renovation log',
            },
          ]}
        />
      </InspectorSheetProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'House renovation log' }))
    expect(await screen.findByTestId('inspected-doc')).not.toBeNull()
    expect(screen.getByTestId('inspected-doc').textContent).toBe('Document doc-42')
    expect(window.location.pathname).toBe('/chat')
  })

  it('shows a Copy reply button on settled assistant messages and omits it while streaming', async () => {
    chatMocks.status = 'ready'
    chatMocks.messages = [assistantMessage('a1', 'Final markdown reply')]
    await renderReadyChat()

    expect(screen.getByRole('button', { name: 'Copy reply' })).not.toBeNull()
  })

  it('renders an unfinished tool chip as Stopped once the assistant message has settled', async () => {
    chatMocks.status = 'ready'
    chatMocks.messages = [
      toolMessage('a1', 'search_records', 'input-available', { query: 'budget' }),
    ]
    await renderReadyChat()

    expect(screen.getByText(/Searched "budget"/)).not.toBeNull()
    expect(screen.getByText(/Stopped/)).not.toBeNull()
  })

  it('queues dropped images, claims non-image drops, and submits photo-only messages', async () => {
    const rendered = renderWithProviders(<ChatSurface conversationId={undefined} />)
    await screen.findByLabelText('Chat message')
    const root = rendered.container.firstElementChild as HTMLElement

    // Non-image file drop must still call preventDefault so the webview does not navigate.
    const pdfFile = new File(['%PDF-1.4'], 'notes.pdf', { type: 'application/pdf' })
    const pdfDrop = createEvent.drop(root)
    Object.defineProperty(pdfDrop, 'dataTransfer', {
      value: { files: [pdfFile], types: ['Files'] },
    })
    fireEvent(root, pdfDrop)
    expect(pdfDrop.defaultPrevented).toBe(true)
    expect(screen.queryByLabelText('Attached images')).toBeNull()

    // Image dragover and drop queues the attachment and allows photo-only submit.
    const dragOver = createEvent.dragOver(root)
    Object.defineProperty(dragOver, 'dataTransfer', {
      value: { types: ['Files'] },
    })
    fireEvent(root, dragOver)
    expect(dragOver.defaultPrevented).toBe(true)

    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], 'whiteboard.png', {
      type: 'image/png',
    })
    const imageDrop = createEvent.drop(root)
    Object.defineProperty(imageDrop, 'dataTransfer', {
      value: { files: [pngFile], types: ['Files'] },
    })
    fireEvent(root, imageDrop)
    expect(imageDrop.defaultPrevented).toBe(true)

    expect(await screen.findByAltText('whiteboard.png')).not.toBeNull()
    const sendButton = screen.getByRole('button', { name: 'Send' })
    expect(sendButton).toHaveProperty('disabled', false)

    fireEvent.click(sendButton)
    await waitFor(() => expect(chatMocks.sendMessage).toHaveBeenCalledTimes(1))
    expect(chatMocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        role: 'user',
        parts: [
          expect.objectContaining({
            type: 'file',
            mediaType: 'image/png',
            filename: 'whiteboard.png',
            url: expect.stringMatching(/^data:image\/png;base64,/),
          }),
        ],
      }),
    )
    await waitFor(() => expect(screen.queryByLabelText('Attached images')).toBeNull())
  })

  it('loads persisted chat.modelSelection and saves model picker changes', async () => {
    const writes: Array<{ sql: string; params: unknown[] }> = []
    installFakeBridge({
      respond: (command, args) => {
        if (command === 'db_execute') {
          writes.push({
            sql: String(args['sql'] ?? ''),
            params: (args['params'] as unknown[]) ?? [],
          })
        }
        return undefined
      },
      query: (_sql, params) => {
        const key = params[0]
        if (key === 'model.aiProviders') {
          return [
            {
              valueJson: JSON.stringify([
                { id: 'provider-1', provider: 'openai', model: 'gpt-5.6', keyHint: '12345' },
              ]),
            },
          ]
        }
        if (key === 'model.defaultAiProviderId') {
          return [{ valueJson: JSON.stringify('provider-1') }]
        }
        if (key === 'chat.modelSelection') {
          return [
            {
              valueJson: JSON.stringify({
                configId: 'provider-1',
                modelId: 'gpt-5.4-mini',
              }),
            },
          ]
        }
        return []
      },
    })

    await renderReadyChat()
    await waitFor(() =>
      expect(transportMocks.options?.getModelSelection?.()).toEqual({
        configId: 'provider-1',
        modelId: 'gpt-5.4-mini',
      }),
    )
    expect(transportMocks.createCalls).toBe(1)

    const trigger = screen.getByRole('button', { name: 'Model' })
    fireEvent.keyDown(trigger, { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'GPT-5.6 Sol' }))

    await waitFor(() =>
      expect(
        writes.some(
          (write) =>
            write.sql.includes('into "settings"') &&
            write.params.includes('chat.modelSelection') &&
            write.params.includes(JSON.stringify({ configId: 'provider-1', modelId: 'gpt-5.6' })),
        ),
      ).toBe(true),
    )
  })

  it('auto-resumes the latest conversation when idle within 6 hours and stays fresh after New', async () => {
    const recentIso = new Date(Date.now() - 30 * 60 * 1000).toISOString()
    installFakeBridge({
      query: (sql, params) => {
        const key = params[0]
        if (key === 'model.aiProviders') {
          return [
            {
              valueJson: JSON.stringify([
                { id: 'provider-1', provider: 'openai', model: 'gpt-5.1', keyHint: '12345' },
              ]),
            },
          ]
        }
        if (key === 'model.defaultAiProviderId') {
          return [{ valueJson: JSON.stringify('provider-1') }]
        }
        if (sql.includes('from "chat_conversations"')) {
          return [
            {
              id: 'recent-chat',
              title: 'Recent thread',
              createdAt: recentIso,
              updatedAt: recentIso,
              archivedAt: null,
            },
          ]
        }
        if (sql.includes('from "chat_messages"')) return []
        return []
      },
    })

    await renderReadyChat()
    await waitFor(() =>
      expect(window.location.pathname + window.location.search).toBe('/chat?conversation=recent-chat'),
    )

    fireEvent.click(screen.getByRole('button', { name: 'New chat' }))
    await waitFor(() => expect(window.location.pathname + window.location.search).toBe('/chat'))
  })

  it('starts fresh when the latest conversation has been idle longer than 6 hours', async () => {
    const staleIso = new Date(Date.now() - CHAT_IDLE_CUTOFF_MS - 60_000).toISOString()
    installFakeBridge({
      query: (sql, params) => {
        const key = params[0]
        if (key === 'model.aiProviders') {
          return [
            {
              valueJson: JSON.stringify([
                { id: 'provider-1', provider: 'openai', model: 'gpt-5.1', keyHint: '12345' },
              ]),
            },
          ]
        }
        if (key === 'model.defaultAiProviderId') {
          return [{ valueJson: JSON.stringify('provider-1') }]
        }
        if (sql.includes('from "chat_conversations"')) {
          return [
            {
              id: 'stale-chat',
              title: 'Old thread',
              createdAt: staleIso,
              updatedAt: staleIso,
              archivedAt: null,
            },
          ]
        }
        return []
      },
    })

    await renderReadyChat()
    await waitFor(() => expect(screen.getByText('Ask your brain')).not.toBeNull())
    expect(window.location.pathname + window.location.search).toBe('/chat')
  })

  it('deduplicates Ask handoffs that match the active thread text-only opening question', async () => {
    chatMocks.messages = [
      userMessage('u1', 'Summarize open House items'),
      assistantMessage('a1', 'Two tasks remain open.'),
    ]
    await renderReadyChat()

    act(() => {
      window.dispatchEvent(
        new CustomEvent<string>(ASK_QUERY_EVENT, { detail: '  Summarize open House items  ' }),
      )
    })

    await waitFor(() => expect(screen.getByText('Two tasks remain open.')).not.toBeNull())
    expect(chatMocks.sendMessage).not.toHaveBeenCalled()
    expect(chatMocks.setMessages).not.toHaveBeenCalledWith([])
  })
})
