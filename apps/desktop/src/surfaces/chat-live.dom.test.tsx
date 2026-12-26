// @vitest-environment jsdom
/**
 * Chat end to end: the real session provider, router, AI SDK chat state, and
 * SQLite schema. Only the native CLI process is faked, so these tests cover the
 * timing between a live stream, saved rows, approvals, and in-app history.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  appendChatMessage,
  archiveConversation,
  createConversation,
  setBridge,
  type CliAiEvent,
  type CliAiStartRequest,
} from '@local-brain/core'
import { InspectorSheetProvider } from '../components/inspector-sheet'
import { ChatSessionProvider } from '../providers/chat-session'
import { RouterProvider, useRouter } from '../routing/router'
import { ChatSurface } from './chat'

interface Statement {
  all: (...params: unknown[]) => Record<string, unknown>[]
  run: (...params: unknown[]) => { changes: number | bigint }
}

interface TestDatabase {
  prepare: (sql: string) => Statement
  exec: (sql: string) => void
  close: () => void
}

interface CliRun {
  request: CliAiStartRequest
  emit: (event: CliAiEvent) => Promise<void>
}

const CREATE_MILK = '<tool_call>{"name":"create_task","arguments":{"title":"Buy milk"}}</tool_call>'
const CREATE_CALL = '<tool_call>{"name":"create_task","arguments":{"title":"Call Ana"}}</tool_call>'

let database: TestDatabase
let runs: CliRun[]
let held: { command: string; text: string; started: boolean; gate: Promise<void> } | null

/** Keep the next native command that mentions `text` open until `release` is called. */
function holdCommand(command: string, text: string): { started: () => boolean; release: () => Promise<void> } {
  let open: () => void = () => undefined
  const entry = { command, text, started: false, gate: new Promise<void>((resolve) => { open = resolve }) }
  held = entry
  return {
    started: () => entry.started,
    release: () => act(async () => open()),
  }
}

function sqlParam(value: unknown): unknown {
  if (typeof value === 'boolean') return value ? 1 : 0
  return value ?? null
}

function runStatement(sql: string, params: readonly unknown[]): number {
  return Number(database.prepare(sql).run(...params.map(sqlParam)).changes)
}

function agent(id: 'claude' | 'codex') {
  return {
    id,
    installed: true,
    authenticated: true,
    available: true,
    binaryPath: `/bin/${id}`,
    version: '1',
    authSummary: null,
    detail: null,
  }
}

function installBridge(): void {
  const listeners = new Map<string, (payload: unknown) => void>()
  setBridge({
    invoke: async (command, args) => {
      if (held?.command === command && JSON.stringify(args).includes(held.text)) {
        held.started = true
        await held.gate
      }
      switch (command) {
        case 'db_query':
          return database
            .prepare(args['sql'] as string)
            .all(...(args['params'] as unknown[]).map(sqlParam))
        case 'db_execute':
          return runStatement(args['sql'] as string, args['params'] as unknown[])
        case 'db_batch':
          return (args['statements'] as Array<{ sql: string; params: unknown[] }>).map((statement) =>
            runStatement(statement.sql, statement.params),
          )
        case 'active_database_identity':
          return { databasePath: '/test/brain.sqlite', generation: 1 }
        case 'cli_ai_detect':
          return { claude: agent('claude'), codex: agent('codex') }
        case 'cli_ai_start': {
          const request = args['request'] as CliAiStartRequest
          runs.push({
            request,
            emit: (event) =>
              act(async () => {
                listeners.get(`cli-ai:${request.runId}`)?.(event)
                await Promise.resolve()
              }),
          })
          return null
        }
        default:
          return null
      }
    },
    listen: async (event, handler) => {
      listeners.set(event, handler)
      return () => listeners.delete(event)
    },
  })
}

function Surface() {
  const { route, navigate, back, canForward } = useRouter()
  return (
    <>
      <button type="button" onClick={back}>Go back</button>
      <button type="button" onClick={() => navigate({ kind: 'projects' })}>Go to projects</button>
      <button type="button" onClick={() => navigate({ kind: 'chat' })}>Go to chat</button>
      <button type="button" onClick={() => navigate({ kind: 'chat', initialQuery: 'Quick question' })}>
        Quick ask
      </button>
      <output data-testid="forward">{String(canForward)}</output>
      {route.kind === 'chat' ? <ChatSurface conversationId={route.conversationId} /> : <p>Other page</p>}
    </>
  )
}

function mountApp(): void {
  // The app's default cache lifetime matters here: reopening a thread reuses it.
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider>
        <ChatSessionProvider>
          <InspectorSheetProvider>
            <Surface />
          </InspectorSheetProvider>
        </ChatSessionProvider>
      </RouterProvider>
    </QueryClientProvider>,
  )
}

function click(name: string | RegExp): void {
  fireEvent.click(screen.getByRole('button', { name }))
}

/** Send a composer message and return the CLI run that answers it. */
async function ask(text: string): Promise<CliRun> {
  fireEvent.change(await screen.findByLabelText('Chat message'), { target: { value: text } })
  await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toHaveProperty('disabled', false))
  click('Send')
  return runFor(text)
}

function runFor(text: string): Promise<CliRun> {
  return waitFor(() => {
    const run = runs.find((candidate) => isTurn(candidate) && candidate.request.prompt.includes(text))
    if (!run) throw new Error(`No CLI run for "${text}"`)
    return run
  })
}

/** Title generation is the only structured-output call. */
function isTurn(run: CliRun): boolean {
  return !run.request.jsonSchema
}

async function finish(run: CliRun, text: string): Promise<void> {
  await run.emit({ type: 'text-delta', text })
  await run.emit({ type: 'done', text: '' })
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull())
}

function rows(sql: string): Record<string, unknown>[] {
  return database.prepare(sql).all()
}

function messageTexts(): unknown[] {
  return rows('select content_text from chat_messages order by created_at, rowid').map(
    (row) => row['content_text'],
  )
}

function address(): string {
  return window.location.pathname + window.location.search
}

async function openThread(title: string): Promise<void> {
  click('Threads')
  fireEvent.click(await screen.findByText(title))
}

beforeEach(async () => {
  const { freshDatabase } = (await import(
    /* @vite-ignore */ '@local-brain/db/testing' as string
  )) as { freshDatabase: () => TestDatabase }
  database = freshDatabase()
  runs = []
  held = null
  installBridge()
  window.history.replaceState({}, '', '/chat')
})

afterEach(() => {
  cleanup()
  database.close()
})

describe('Chat approvals during a live reply', () => {
  it('accepts decisions only after the reply settles, then runs each write once', async () => {
    mountApp()
    const run = await ask('Add two tasks')
    await run.emit({ type: 'text-delta', text: CREATE_MILK })

    const early = await screen.findByRole('button', { name: 'Approve create task' })
    expect(early).toHaveProperty('disabled', true)
    expect(screen.getByRole('button', { name: 'Deny create task' })).toHaveProperty('disabled', true)
    fireEvent.click(early)

    await finish(run, `\n${CREATE_CALL}`)
    expect(rows('select title from tasks')).toEqual([])
    const [first, second] = await waitFor(() => {
      const buttons = screen.getAllByRole('button', { name: 'Approve create task' })
      expect(buttons).toHaveLength(2)
      expect(buttons[1]).toHaveProperty('disabled', false)
      return buttons
    })
    if (!first || !second) throw new Error('Expected two approval cards.')
    fireEvent.click(first)
    fireEvent.click(first)
    await waitFor(() => expect(rows('select title from tasks')).toEqual([{ title: 'Buy milk' }]))
    fireEvent.click(second)

    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: 'Approved create task' })).toHaveLength(2),
    )
    expect(rows('select title from tasks order by title')).toEqual([
      { title: 'Buy milk' },
      { title: 'Call Ana' },
    ])
    await waitFor(() => {
      const saved = rows("select status, ui_message_json from chat_messages where role = 'assistant'")
      expect(saved).toHaveLength(1)
      expect(saved[0]?.['status']).toBe('done')
      expect(String(saved[0]?.['ui_message_json']).match(/output-available/g)).toHaveLength(2)
    })
  })

  it('saves the result of an approved write after the user switches threads', async () => {
    mountApp()
    await finish(await ask('Add a task'), CREATE_MILK)
    const write = holdCommand('db_batch', 'Buy milk')
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Approve create task' })).toHaveProperty('disabled', false),
    )
    click('Approve create task')
    await waitFor(() => expect(write.started()).toBe(true))

    click('New chat')
    await screen.findByText('Ask your brain')
    await write.release()

    await waitFor(() =>
      expect(String(rows("select ui_message_json from chat_messages where role = 'assistant'")[0]?.['ui_message_json'])).toContain(
        'output-available',
      ),
    )
    expect(rows('select title from tasks')).toEqual([{ title: 'Buy milk' }])
  })
})

describe('Chat threads left mid-reply', () => {
  it('shows and sends the stopped exchange when the thread is reopened', async () => {
    mountApp()
    await finish(await ask('First question'), 'First answer.')
    const second = await ask('Second question')
    await second.emit({ type: 'text-delta', text: 'Partial second reply' })
    await screen.findByText('Partial second reply')

    click('New chat')
    await screen.findByText('Ask your brain')
    await openThread('First question')

    expect(await screen.findByText('Partial second reply')).not.toBeNull()
    expect(screen.getByText('Second question')).not.toBeNull()
    const third = await ask('Third question')
    expect(third.request.prompt).toContain('Partial second reply')
  })

  it('adopts a stopped reply that is saved only after the thread was reopened', async () => {
    mountApp()
    await finish(await ask('First question'), 'First answer.')
    const run = await ask('Second question')
    await run.emit({ type: 'text-delta', text: 'Late partial reply' })
    await screen.findByText('Late partial reply')
    const save = holdCommand('db_batch', 'Late partial reply')

    click('New chat')
    await screen.findByText('Ask your brain')
    await openThread('First question')
    await screen.findByText('Second question')
    expect(screen.queryByText('Late partial reply')).toBeNull()
    await waitFor(() => expect(save.started()).toBe(true))
    await save.release()

    expect(await screen.findByText('Late partial reply')).not.toBeNull()
  })

  it('keeps answering after a lookup was stopped before it returned', async () => {
    await createConversation({ id: 'chat-1', title: 'Stopped lookup' })
    await appendChatMessage({
      id: 'u1',
      conversationId: 'chat-1',
      role: 'user',
      contentText: 'Find Ana',
      uiMessageJson: { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Find Ana' }] },
    })
    await appendChatMessage({
      id: 'a1',
      conversationId: 'chat-1',
      role: 'assistant',
      contentText: '',
      uiMessageJson: {
        id: 'a1',
        role: 'assistant',
        parts: [
          { type: 'step-start' },
          {
            type: 'tool-search_records',
            toolCallId: 'tc-1',
            state: 'input-available',
            input: { query: 'Ana' },
          },
        ],
      },
    })
    window.history.replaceState({}, '', '/chat?conversation=chat-1')
    mountApp()
    await screen.findByText('Find Ana')

    await finish(await ask('Try again'), 'Ana is at Northwind.')

    expect(screen.getByText('Ana is at Northwind.')).not.toBeNull()
    expect(messageTexts()).toContain('Ana is at Northwind.')
  })
})

describe('Chat failures', () => {
  it('shows the CLI error, saves it, and shows it again after a reload', async () => {
    mountApp()
    const run = await ask('Will this work?')
    await run.emit({ type: 'error', message: 'usage limit reached' })

    expect(await screen.findByText('usage limit reached')).not.toBeNull()
    await waitFor(() =>
      expect(rows("select status, error from chat_messages where role = 'assistant'")).toEqual([
        { status: 'error', error: 'usage limit reached' },
      ]),
    )

    cleanup()
    mountApp()
    expect(await screen.findByText('usage limit reached')).not.toBeNull()
  })
})

describe('Chat image attachments', () => {
  async function attach(image: File): Promise<void> {
    fireEvent.drop(await screen.findByLabelText('Chat message'), {
      dataTransfer: { files: [image], types: ['Files'] },
    })
  }

  async function sendImage(name: string, bytes: number): Promise<CliRun> {
    const content = new Uint8Array(bytes)
    content.set([137, 80, 78, 71, 13, 10, 26, 10])
    await attach(new File([content], name, { type: 'image/png' }))
    await screen.findByAltText(name)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toHaveProperty('disabled', false))
    click('Send')
    return await runFor(name)
  }

  it('sends the image to the CLI and keeps the earlier history', async () => {
    mountApp()
    await finish(await ask('My codeword is heron'), 'Noted.')
    // Larger than a whole history budget if its base64 were counted as text.
    const { request } = await sendImage('shot.png', 600_000)
    expect(request.images).toHaveLength(1)
    expect(atob(request.images?.[0] ?? '')).toHaveLength(600_000)
    expect(request.prompt).toContain('[Attached image 1, named "shot.png"]')
    expect(request.prompt).toContain('My codeword is heron')
    expect(request.prompt).not.toContain('base64')
  })

  it('sends an earlier image again with the next question', async () => {
    mountApp()
    await finish(await sendImage('shot.png', 64), 'A heron.')
    const { request } = await ask('What colour was it?')
    expect(request.images).toHaveLength(1)
    expect(request.prompt).toContain('[Attached image 1, named "shot.png"]')
  })

  it('says above the answer that a CLI could not use the image', async () => {
    mountApp()
    const refused = await sendImage('shot.png', 64)
    await refused.emit({ type: 'error', message: "error: unexpected argument '--image' found" })
    const retry = await waitFor(() => {
      const run = runs.at(-1)
      if (!run || run === refused) throw new Error('No retry yet')
      return run
    })
    expect(retry.request.images).toEqual([])
    expect(retry.request.prompt).toContain('not visible to you')
    await finish(retry, 'I cannot see that image.')

    expect(screen.getByText(/could not use the attached images/)).not.toBeNull()
    expect(screen.getByText('I cannot see that image.')).not.toBeNull()
  })

  it('names a refused file in the composer', async () => {
    mountApp()
    await attach(new File(['\0\0\0\x18ftypheic'], 'IMG_1.HEIC', { type: 'image/heic' }))

    expect((await screen.findByRole('alert')).textContent).toBe(
      'IMG_1.HEIC is not a supported image. Use PNG, JPEG, GIF, or WebP.',
    )
    expect(screen.queryByLabelText('Attached images')).toBeNull()
  })
})

describe('Chat titles', () => {
  it('keeps a title typed while the first reply is still being titled', async () => {
    mountApp()
    await finish(await ask('What did Ana say?'), 'Ana said yes.')
    const titleRun = await waitFor(() => {
      const run = runs.find((candidate) => !isTurn(candidate))
      if (!run) throw new Error('No title run')
      return run
    })
    database.prepare('update chat_conversations set title = ?').run('My own title')
    await titleRun.emit({ type: 'text-delta', text: '{"title":"Ana friend summary"}' })
    await titleRun.emit({ type: 'done', text: '{"title":"Ana friend summary"}' })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(rows('select title from chat_conversations')).toEqual([{ title: 'My own title' }])
  })

  it('never cuts an emoji in half in the placeholder title', async () => {
    mountApp()
    await ask(`${'a'.repeat(56)}🎉 and more text after it`)

    expect(rows('select title from chat_conversations')).toEqual([{ title: `${'a'.repeat(56)}...` }])
  })
})

describe('Chat and in-app history', () => {
  it('opens a new chat instead of a deleted thread', async () => {
    await createConversation({ id: 'chat-1', title: 'Deleted thread' })
    await appendChatMessage({
      id: 'u1',
      conversationId: 'chat-1',
      role: 'user',
      contentText: 'Old question',
      uiMessageJson: { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Old question' }] },
    })
    await archiveConversation('chat-1')
    window.history.replaceState({}, '', '/chat?conversation=chat-1')
    mountApp()

    await screen.findByText('Ask your brain')
    expect(address()).toBe('/chat')
    expect(screen.queryByText('Old question')).toBeNull()
    await ask('Fresh question')
    expect(
      rows("select count(*) as n from chat_messages where conversation_id = 'chat-1'"),
    ).toEqual([{ n: 1 }])
    expect(rows('select title from chat_conversations where archived_at is null')).toEqual([
      { title: 'Fresh question' },
    ])
  })

  it('does not save a stopped reply into a thread deleted meanwhile', async () => {
    mountApp()
    const run = await ask('Delete me')
    await run.emit({ type: 'text-delta', text: 'Partial' })
    await screen.findByText('Partial')
    await archiveConversation(String(rows('select id from chat_conversations')[0]?.['id']))

    click('Stop')
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull())

    expect(messageTexts()).toEqual(['Delete me'])
  })

  it('leaves Chat with one Back after a thread resumes, a question, or a quick ask', async () => {
    window.history.replaceState({}, '', '/projects')
    mountApp()

    click('Go to chat')
    const run = await ask('Typed question')
    await finish(run, 'Typed answer.')
    expect(address()).toContain('/chat?conversation=')
    click('Go back')
    await screen.findByText('Other page')

    // The active thread resumes on return.
    click('Go to chat')
    await screen.findByText('Typed answer.')
    await waitFor(() => expect(address()).toContain('/chat?conversation='))
    click('Go back')
    await screen.findByText('Other page')
    expect(address()).toBe('/projects')

    click('Quick ask')
    await finish(await runFor('Quick question'), 'Quick answer.')
    await waitFor(() => expect(address()).toContain('/chat?conversation='))
    click('Go back')
    await screen.findByText('Other page')
    expect(address()).toBe('/projects')
    expect(screen.getByTestId('forward').textContent).toBe('true')
    expect(runs.filter((candidate) => isTurn(candidate))).toHaveLength(2)
  })
})
