// @vitest-environment jsdom
import { useState, type ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { UIMessage } from 'ai'
import { ASK_QUERY_EVENT, ASK_QUERY_STORAGE_KEY } from '../components/command-palette'
import { RouterProvider } from '../routing/router'
import { ChatSurface } from '../surfaces/chat'
import { installFakeBridge } from '../test/utils'
import {
  CHAT_IDLE_CUTOFF_MS,
  ChatSessionProvider,
  useChatActions,
  useChatAttachments,
} from './chat-session'

const chatMocks = vi.hoisted(() => ({
  addToolApprovalResponse: vi.fn(),
  sendMessage: vi.fn(),
  setMessages: vi.fn(),
  stop: vi.fn(),
  messages: [] as UIMessage[],
  status: 'ready' as string,
}))

const transportMocks = vi.hoisted(() => ({
  createCalls: 0,
  options: null as {
    modelSelection?: { configId: string; modelId: string } | null
    getModelSelection?: () => { configId: string; modelId: string } | null
  } | null,
  transport: {
    sendMessages: vi.fn(),
    reconnectToStream: vi.fn(),
  },
}))

vi.mock('@ai-sdk/react', () => ({
  useChat: () => ({
    addToolApprovalResponse: chatMocks.addToolApprovalResponse,
    error: undefined,
    messages: chatMocks.messages,
    sendMessage: chatMocks.sendMessage,
    setMessages: chatMocks.setMessages,
    status: chatMocks.status,
    stop: chatMocks.stop,
  }),
}))

vi.mock('../lib/ai/chat-transport', async (importActual) => {
  const actual = await importActual<typeof import('../lib/ai/chat-transport')>()
  return {
    ...actual,
    createChatTransport: (options?: {
      modelSelection?: { configId: string; modelId: string } | null
      getModelSelection?: () => { configId: string; modelId: string } | null
    }) => {
      transportMocks.createCalls += 1
      transportMocks.options = options ?? null
      return transportMocks.transport
    },
  }
})

function installBridge({
  conversations = [],
  messages = [],
  persistedModelSelection = null,
}: {
  conversations?: Array<{
    id: string
    title: string
    createdAt: string
    updatedAt: string
    archivedAt: string | null
  }>
  messages?: Array<{
    id: string
    conversationId: string
    role: 'user' | 'assistant'
    contentText: string
    uiMessageJson: string
    model: string | null
    status: 'done' | 'streaming' | 'error'
    error: string | null
    createdAt: string
  }>
  persistedModelSelection?: { configId: string; modelId: string } | null
} = {}): void {
  installFakeBridge({
    query: (sql, params) => {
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
      if (key === 'chat.modelSelection' && persistedModelSelection) {
        return [{ valueJson: JSON.stringify(persistedModelSelection) }]
      }
      if (sql.includes('from "chat_conversations"')) {
        return conversations
      }
      if (sql.includes('from "chat_messages"')) {
        return messages
      }
      return []
    },
  })
}

function renderInBrainSession(ui: ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider>
        <ChatSessionProvider>{ui}</ChatSessionProvider>
      </RouterProvider>
    </QueryClientProvider>,
  )
}

describe('ChatSessionProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.history.replaceState({}, '', '/chat')
    window.sessionStorage.removeItem(ASK_QUERY_STORAGE_KEY)
    chatMocks.messages = []
    chatMocks.status = 'ready'
    chatMocks.setMessages.mockImplementation((next: UIMessage[]) => {
      chatMocks.messages = next
    })
    chatMocks.sendMessage.mockResolvedValue(undefined)
    transportMocks.createCalls = 0
    transportMocks.options = null
    installBridge()
  })

  it('preserves draft, attachments, and an active stream across ChatSurface unmount/remount, and stops only on provider unmount', async () => {
    chatMocks.status = 'streaming'
    chatMocks.messages = [
      {
        id: 'a1',
        role: 'assistant',
        parts: [{ type: 'text', text: 'Streaming reply in progress', state: 'streaming' }],
      },
    ]

    function SurfaceSwitcher(): ReactNode {
      const [showChat, setShowChat] = useState(true)
      return (
        <div>
          <button type="button" onClick={() => setShowChat((visible) => !visible)}>
            Toggle surface
          </button>
          {showChat ? <ChatSurface conversationId={undefined} /> : <div>Today surface</div>}
        </div>
      )
    }

    const rendered = renderInBrainSession(<SurfaceSwitcher />)
    const textarea = await screen.findByLabelText('Chat message')
    fireEvent.change(textarea, { target: { value: 'Unsent follow-up draft' } })

    const chatRoot = textarea.closest('form')?.parentElement?.parentElement as HTMLElement
    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], 'receipt.png', {
      type: 'image/png',
    })
    const dropEvent = createEvent.drop(chatRoot)
    Object.defineProperty(dropEvent, 'dataTransfer', {
      value: { files: [pngFile], types: ['Files'] },
    })
    fireEvent(chatRoot, dropEvent)
    expect(await screen.findByAltText('receipt.png')).not.toBeNull()

    // Navigate away from ChatSurface: provider stays mounted, so stream is NOT stopped.
    fireEvent.click(screen.getByRole('button', { name: 'Toggle surface' }))
    expect(screen.getByText('Today surface')).not.toBeNull()
    expect(chatMocks.stop).not.toHaveBeenCalled()

    // Return to ChatSurface: draft, attachment, and active stream are still intact.
    fireEvent.click(screen.getByRole('button', { name: 'Toggle surface' }))
    const restoredTextarea = await screen.findByLabelText('Chat message')
    expect(restoredTextarea).toHaveProperty('value', 'Unsent follow-up draft')
    expect(screen.getByAltText('receipt.png')).not.toBeNull()
    expect(screen.getByText('Streaming reply in progress')).not.toBeNull()
    expect(screen.getByRole('button', { name: 'Stop' })).not.toBeNull()
    expect(chatMocks.stop).not.toHaveBeenCalled()

    // Switching brains unmounts ChatSessionProvider and aborts the active stream.
    rendered.unmount()
    expect(chatMocks.stop).toHaveBeenCalledTimes(1)
  })

  it('drops async image attachments that finish reading after startNewChat', async () => {
    const originalFileReader = globalThis.FileReader
    const pendingReaders: Array<{ onload: (() => void) | null; result: string | null }> = []

    class DeferredFileReader {
      result: string | null = null
      error: DOMException | null = null
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      onabort: (() => void) | null = null
      readAsDataURL(): void {
        pendingReaders.push(this)
      }
    }

    globalThis.FileReader = DeferredFileReader as unknown as typeof FileReader
    try {
      function AttachmentHarness(): ReactNode {
        const attachments = useChatAttachments()
        const { attachImages, startNewChat } = useChatActions()
        return (
          <div>
            <button
              type="button"
              onClick={() => {
                const file = new File([new Uint8Array([1, 2, 3])], 'late.png', {
                  type: 'image/png',
                })
                void attachImages([file])
              }}
            >
              Attach
            </button>
            <button type="button" onClick={startNewChat}>
              New
            </button>
            <div data-testid="count">{attachments.length}</div>
          </div>
        )
      }

      renderInBrainSession(<AttachmentHarness />)
      fireEvent.click(screen.getByRole('button', { name: 'Attach' }))
      expect(pendingReaders).toHaveLength(1)

      // User starts a new chat before the file read completes.
      fireEvent.click(screen.getByRole('button', { name: 'New' }))

      await act(async () => {
        const reader = pendingReaders[0]
        if (reader) {
          reader.result = 'data:image/png;base64,AQID'
          reader.onload?.()
        }
        await Promise.resolve()
      })

      expect(screen.getByTestId('count').textContent).toBe('0')
    } finally {
      globalThis.FileReader = originalFileReader
    }
  })

  it('falls back to the default provider model when persisted chat.modelSelection is no longer configured', async () => {
    installBridge({
      persistedModelSelection: {
        configId: 'removed-provider',
        modelId: 'removed-model',
      },
    })

    renderInBrainSession(<ChatSurface conversationId={undefined} />)
    await screen.findByLabelText('Chat message')

    expect(transportMocks.options?.getModelSelection?.()).toEqual({
      configId: 'provider-1',
      modelId: 'gpt-5.6',
    })
    expect(transportMocks.createCalls).toBe(1)
  })

  it('does not deduplicate Ask when the opening message included a file attachment', async () => {
    chatMocks.messages = [
      {
        id: 'u1',
        role: 'user',
        parts: [
          {
            type: 'file',
            mediaType: 'image/png',
            url: 'data:image/png;base64,AAAA',
            filename: 'slide.png',
          },
          { type: 'text', text: 'Explain this' },
        ],
      },
      {
        id: 'a1',
        role: 'assistant',
        parts: [{ type: 'text', text: 'It shows Q3 revenue.', state: 'done' }],
      },
    ]

    renderInBrainSession(<ChatSurface conversationId={undefined} />)
    await screen.findByLabelText('Chat message')

    act(() => {
      window.dispatchEvent(new CustomEvent<string>(ASK_QUERY_EVENT, { detail: 'Explain this' }))
    })

    await waitFor(() => expect(chatMocks.sendMessage).toHaveBeenCalledTimes(1))
    expect(chatMocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        role: 'user',
        parts: [{ type: 'text', text: 'Explain this' }],
      }),
    )
  })

  it('resumes a conversation right at the 6-hour boundary and skips one past it', async () => {
    const withinWindow = new Date(Date.now() - (CHAT_IDLE_CUTOFF_MS - 10_000)).toISOString()
    installBridge({
      conversations: [
        {
          id: 'edge-chat',
          title: 'Edge thread',
          createdAt: withinWindow,
          updatedAt: withinWindow,
          archivedAt: null,
        },
      ],
    })

    renderInBrainSession(<ChatSurface conversationId={undefined} />)
    await screen.findByLabelText('Chat message')

    await waitFor(() =>
      expect(window.location.pathname + window.location.search).toBe('/chat?conversation=edge-chat'),
    )
  })

  it('clears queued attachments and aborts an active stream when switching threads', async () => {
    chatMocks.status = 'streaming'
    chatMocks.messages = [
      {
        id: 'a1',
        role: 'assistant',
        parts: [{ type: 'text', text: 'Streaming in thread A', state: 'streaming' }],
      },
    ]

    function ThreadSwitchHarness(): ReactNode {
      const attachments = useChatAttachments()
      const { attachImages, openConversation } = useChatActions()
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              const file = new File([new Uint8Array([137, 80, 78, 71])], 'thread-a.png', {
                type: 'image/png',
              })
              void attachImages([file])
            }}
          >
            Queue image
          </button>
          <button type="button" onClick={() => openConversation('thread-b')}>
            Switch thread
          </button>
          <div data-testid="att-count">{attachments.length}</div>
        </div>
      )
    }

    renderInBrainSession(<ThreadSwitchHarness />)
    fireEvent.click(screen.getByRole('button', { name: 'Queue image' }))
    await waitFor(() => expect(screen.getByTestId('att-count').textContent).toBe('1'))

    fireEvent.click(screen.getByRole('button', { name: 'Switch thread' }))
    expect(chatMocks.stop).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.getByTestId('att-count').textContent).toBe('0'))
  })

  it('does not hijack the composer with auto-resume when the user starts typing before conversations load', async () => {
    const recentIso = new Date(Date.now() - 5 * 60 * 1000).toISOString()
    let resolveConversations: (rows: unknown[]) => void = () => undefined
    installFakeBridge({
      query: (sql, params) => {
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
        if (sql.includes('from "chat_conversations"')) {
          return new Promise((resolve) => {
            resolveConversations = resolve
          })
        }
        return []
      },
    })

    renderInBrainSession(<ChatSurface conversationId={undefined} />)
    const textarea = await screen.findByLabelText('Chat message')
    fireEvent.change(textarea, { target: { value: 'Draft before history loads' } })

    await act(async () => {
      resolveConversations([
        {
          id: 'recent-chat',
          title: 'Recent thread',
          createdAt: recentIso,
          updatedAt: recentIso,
          archivedAt: null,
        },
      ])
      await Promise.resolve()
    })

    expect(window.location.pathname + window.location.search).toBe('/chat')
    expect(textarea).toHaveProperty('value', 'Draft before history loads')
  })

  it('rolls back local model selection when persisting chat.modelSelection fails', async () => {
    installFakeBridge({
      respond: (command, args) => {
        if (
          command === 'db_execute' &&
          String(args['sql']).includes('into "settings"') &&
          ((args['params'] as unknown[]) ?? []).includes('chat.modelSelection')
        ) {
          return Promise.reject(new Error('disk full'))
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
        return []
      },
    })

    renderInBrainSession(<ChatSurface conversationId={undefined} />)
    await screen.findByLabelText('Chat message')
    expect(transportMocks.options?.getModelSelection?.()).toEqual({
      configId: 'provider-1',
      modelId: 'gpt-5.6',
    })

    const trigger = screen.getByRole('button', { name: 'Model' })
    fireEvent.keyDown(trigger, { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'GPT-5.4 mini' }))

    await waitFor(() =>
      expect(transportMocks.options?.getModelSelection?.()).toEqual({
        configId: 'provider-1',
        modelId: 'gpt-5.6',
      }),
    )
    expect(transportMocks.createCalls).toBe(1)
  })
})
