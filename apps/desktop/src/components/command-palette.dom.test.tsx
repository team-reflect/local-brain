// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { CommandPalette } from './command-palette'
import { registerAppCommands } from '../lib/commands/app-commands'
import { resetCommands } from '../lib/commands/registry'
import type { CommandContext } from '../lib/commands/types'
import { installFakeBridge, renderWithProviders } from '../test/utils'

function context(): CommandContext {
  return {
    navigate: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    openPalette: vi.fn(),
    openTaskCreate: vi.fn(),
  }
}

function getResultsList(): HTMLElement {
  return screen.getByRole('listbox')
}

function getPreviewPane(): HTMLElement {
  return screen.getByLabelText('Record preview')
}

describe('CommandPalette', () => {
  beforeEach(() => {
    resetCommands()
    registerAppCommands()
    installFakeBridge({ queryRows: [] })
    HTMLElement.prototype.scrollIntoView = vi.fn()
    window.history.replaceState({}, '', '/today')
  })

  it('filters commands by query and runs the selected one on Enter', () => {
    const ctx = context()
    renderWithProviders(<CommandPalette open onClose={() => {}} context={ctx} />)

    const input = screen.getByPlaceholderText(/Search records or run a command/)
    fireEvent.change(input, { target: { value: 'graph' } })

    const list = getResultsList()
    expect(within(list).getByText('Open Graph')).toBeDefined()
    expect(within(list).queryByText('Go to Today')).toBeNull()

    fireEvent.keyDown(input, { key: 'Enter' })
    expect(ctx.navigate).toHaveBeenCalledWith({ kind: 'network', tab: 'graph' })
  })

  it('moves the selection with the arrow keys', () => {
    const ctx = context()
    renderWithProviders(<CommandPalette open onClose={() => {}} context={ctx} />)
    const input = screen.getByPlaceholderText(/Search records or run a command/)

    // Empty query lists every command; ArrowDown moves off the first (Go to Today).
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(ctx.navigate).toHaveBeenCalledWith({ kind: 'tasks' })
  })

  it('closes on Escape via the dialog primitive', () => {
    const onClose = vi.fn()
    renderWithProviders(<CommandPalette open onClose={onClose} context={context()} />)

    const input = screen.getByPlaceholderText(/Search records or run a command/)
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(onClose).toHaveBeenCalled()
  })

  it('renders nothing while closed', () => {
    renderWithProviders(<CommandPalette open={false} onClose={() => {}} context={context()} />)
    expect(screen.queryByPlaceholderText(/Search records or run a command/)).toBeNull()
  })

  it('searches records and opens the selected one', async () => {
    const ctx = context()
    installFakeBridge({
      query: (sql) =>
        sql.includes('FROM people') && sql.includes('full_name LIKE')
          ? [{ id: 'p1', title: 'Ada Lovelace', subtitle: 'Mathematician', recordDate: '2026-06-01T00:00:00.000Z' }]
          : [],
    })

    renderWithProviders(<CommandPalette open onClose={() => {}} context={ctx} />)
    const input = screen.getByPlaceholderText(/Search records or run a command/)
    fireEvent.change(input, { target: { value: 'Ada' } })

    const list = getResultsList()
    await waitFor(() => expect(within(list).getByText('Ada Lovelace')).toBeDefined())
    expect(within(list).getByText('Records')).toBeDefined()

    fireEvent.click(within(list).getByText('Ada Lovelace'))
    expect(ctx.navigate).toHaveBeenCalledWith({ kind: 'person', id: 'p1' })
  })

  it('uses sanitized snippets, avoids duplicate kind labels, and lists records before commands', async () => {
    installFakeBridge({
      query: (sql) =>
        sql.includes('documents_fts')
          ? [
              {
                id: 'd1',
                title: 'Chat research note',
                subtitle: 'document',
                snippet: '---\ntitle: raw\n---\ndeadbeef1234| [Chat] research 2026-06-01T10:15:00.000Z',
                recordDate: '2026-06-01T00:00:00.000Z',
                bm25: -8,
              },
            ]
          : [],
    })

    renderWithProviders(<CommandPalette open onClose={() => {}} context={context()} />)
    const input = screen.getByPlaceholderText(/Search records or run a command/)
    fireEvent.change(input, { target: { value: 'chat' } })

    const list = getResultsList()
    await waitFor(() => expect(within(list).getByText('Chat research note')).toBeDefined())
    expect(
      within(list).getByText((_, element) => element?.textContent === 'Chat research'),
    ).toBeDefined()
    // Single concise kind label — never duplicated as "Document · document" + "Document".
    expect(within(list).getAllByText('Document')).toHaveLength(1)
    expect(within(list).queryByText(/deadbeef1234/)).toBeNull()
    expect(within(list).queryByText(/2026-06-01T10:15/)).toBeNull()
    expect(within(list).getByText('Go to Ask')).toBeDefined()

    const records = within(list).getByText('Records')
    const commands = within(list).getByText('Commands')
    expect(Boolean(records.compareDocumentPosition(commands) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
  })

  it('opens a semantic-only palette result', async () => {
    const ctx = context()
    installFakeBridge({
      respond: (command) => {
        if (command === 'embed_status') return { status: 'ready', model: 'embeddinggemma-300m-q8_0-d256' }
        if (command === 'embed_query') return [0.1, 0.2, 0.3]
        return undefined
      },
      query: (sql, params) => {
        if (sql.includes('settings')) {
          const key = params[0]
          if (key === 'embeddings.enabled') return [{ valueJson: 'true' }]
          return []
        }
        if (sql.includes('chunk_vectors')) {
          return [
            {
              chunkId: 'c1',
              text: 'semantic strategy context',
              recordType: 'document',
              recordId: 'd1',
              recordTitle: 'Strategy memo',
              recordDate: '2026-06-01T00:00:00.000Z',
              chunkIndex: 0,
              distance: 0.2,
            },
          ]
        }
        return []
      },
    })

    renderWithProviders(<CommandPalette open onClose={() => {}} context={ctx} />)
    const input = screen.getByPlaceholderText(/Search records or run a command/)
    fireEvent.change(input, { target: { value: 'competitive moat' } })

    const list = getResultsList()
    await waitFor(() => expect(within(list).getByText('Strategy memo')).toBeDefined())
    expect(within(list).getByText('semantic strategy context')).toBeDefined()

    fireEvent.click(within(list).getByText('Strategy memo'))
    expect(ctx.navigate).toHaveBeenCalledWith({ kind: 'document', id: 'd1' })
  })

  it('waits for palette search before showing no matches', async () => {
    let resolveQuery: (rows: unknown[]) => void = () => {}
    const pendingQuery = new Promise<unknown[]>((resolve) => {
      resolveQuery = resolve
    })
    installFakeBridge({ query: () => pendingQuery })

    renderWithProviders(<CommandPalette open onClose={() => {}} context={context()} />)
    const input = screen.getByPlaceholderText(/Search records or run a command/)
    fireEvent.change(input, { target: { value: 'zzzznotfound' } })

    expect(screen.queryByText('No matches')).toBeNull()

    resolveQuery([])
    await waitFor(() => expect(screen.getByText('No matches')).toBeDefined())
  })

  it('does not steal a user-selected command when record results arrive', async () => {
    const ctx = context()
    let resolveDocuments: (rows: unknown[]) => void = () => {}
    const documentQuery = new Promise<unknown[]>((resolve) => {
      resolveDocuments = resolve
    })
    installFakeBridge({
      query: (sql) =>
        sql.includes('documents_fts')
          ? documentQuery
          : [],
    })

    renderWithProviders(<CommandPalette open onClose={() => {}} context={ctx} />)
    const input = screen.getByPlaceholderText(/Search records or run a command/)
    fireEvent.change(input, { target: { value: 'go' } })

    const list = getResultsList()
    expect(within(list).getByText('Go to Today')).toBeDefined()
    fireEvent.keyDown(input, { key: 'ArrowDown' })

    resolveDocuments([
      {
        id: 'd1',
        title: 'Go market notes',
        subtitle: 'note',
        snippet: '[Go] market',
        recordDate: '2026-06-01T00:00:00.000Z',
        bm25: -8,
      },
    ])
    await waitFor(() => expect(within(list).getByText('Go market notes')).toBeDefined())

    fireEvent.keyDown(input, { key: 'Enter' })
    expect(ctx.navigate).toHaveBeenCalledWith({ kind: 'tasks' })
  })

  it('keeps > as command-only mode', () => {
    const query = vi.fn(() => [])
    installFakeBridge({ query })

    renderWithProviders(<CommandPalette open onClose={() => {}} context={context()} />)
    const input = screen.getByPlaceholderText(/Search records or run a command/)
    fireEvent.change(input, { target: { value: '>graph' } })

    const list = getResultsList()
    expect(within(list).getByText('Open Graph')).toBeDefined()
    expect(within(list).queryByText('Records')).toBeNull()
    expect(query).not.toHaveBeenCalled()
  })

  it('filters results by type chips and cycles cleanly with Tab', async () => {
    installFakeBridge({
      query: (sql) => {
        if (sql.includes('FROM people') && sql.includes('full_name LIKE')) {
          return [{ id: 'p1', title: 'Vince Rivera', subtitle: 'Architect', recordDate: '2026-06-01T00:00:00.000Z' }]
        }
        if (sql.includes('FROM tasks') && sql.includes('title LIKE')) {
          return [{ id: 't1', title: 'Vince countertop estimate', subtitle: 'open', recordDate: '2026-06-02T00:00:00.000Z' }]
        }
        if (sql.includes('interactions_fts')) {
          return [
            {
              id: 'i1',
              title: 'Vince email thread',
              subtitle: 'email',
              snippet: '[Vince] sent updated quote',
              recordDate: '2026-06-03T00:00:00.000Z',
              bm25: -6,
            },
          ]
        }
        return []
      },
    })

    renderWithProviders(<CommandPalette open onClose={() => {}} context={context()} />)
    const input = screen.getByPlaceholderText(/Search records or run a command/)
    fireEvent.change(input, { target: { value: 'Vince' } })

    const list = getResultsList()
    await waitFor(() => expect(within(list).getByText('Vince Rivera')).toBeDefined())
    expect(within(list).getByText('Vince countertop estimate')).toBeDefined()
    expect(within(list).getByText('Vince email thread')).toBeDefined()

    // Tab advances from All -> People
    fireEvent.keyDown(input, { key: 'Tab' })
    expect(screen.getByRole('button', { name: /People/ }).getAttribute('aria-pressed')).toBe('true')
    expect(within(list).getByText('Vince Rivera')).toBeDefined()
    expect(within(list).queryByText('Vince countertop estimate')).toBeNull()
    expect(within(list).queryByText('Vince email thread')).toBeNull()

    // Clicking Emails chip filters to email interactions only
    fireEvent.click(screen.getByRole('button', { name: /Emails/ }))
    expect(screen.getByRole('button', { name: /Emails/ }).getAttribute('aria-pressed')).toBe('true')
    expect(within(list).getByText('Vince email thread')).toBeDefined()
    expect(within(list).queryByText('Vince Rivera')).toBeNull()
  })

  it('searches a chip\u2019s own type instead of filtering the unscoped page', async () => {
    const email = {
      id: 'i-email',
      title: 'Contractor thread',
      subtitle: 'email',
      snippet: 'the [budget] is approved',
      recordDate: '2026-06-01T00:00:00.000Z',
      bm25: -2,
    }
    const meetings = Array.from({ length: 6 }, (_, index) => ({
      ...email,
      id: `i-${index}`,
      title: `Budget sync ${index}`,
      subtitle: 'meeting',
    }))
    installFakeBridge({
      // Unscoped, meetings fill the interactions page and the email is cut off.
      query: (sql, params) =>
        sql.includes('interactions_fts') ? (params.includes('email') ? [email] : meetings) : [],
    })

    renderWithProviders(<CommandPalette open onClose={() => {}} context={context()} />)
    const input = screen.getByPlaceholderText(/Search records or run a command/)
    fireEvent.change(input, { target: { value: 'budget' } })
    const list = getResultsList()
    await waitFor(() => expect(within(list).getByText('Budget sync 0')).toBeDefined())
    expect(within(list).queryByText('Contractor thread')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Emails/ }))
    await waitFor(() => expect(within(list).getByText('Contractor thread')).toBeDefined())
    expect(within(list).queryByText('Budget sync 0')).toBeNull()
  })

  it('escalates typed query to Ask Brain on ⌘Enter via typed chat route', () => {
    const ctx = context()
    const onClose = vi.fn()

    renderWithProviders(<CommandPalette open onClose={onClose} context={ctx} />)
    const input = screen.getByPlaceholderText(/Search records or run a command/)
    fireEvent.change(input, { target: { value: "What is Vince's phone?" } })

    expect(screen.getByText(/Ask Brain:/)).toBeDefined()
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true })

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(ctx.navigate).toHaveBeenCalledWith({
      kind: 'chat',
      initialQuery: "What is Vince's phone?",
    })
  })

  it('shows live person preview with 1-click CopyChips for email and phone', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    installFakeBridge({
      query: (sql) => {
        if (sql.includes('FROM people') && sql.includes('full_name LIKE')) {
          return [{ id: 'p-vince', title: 'Vince Rivera', subtitle: 'Kitchen contractor', recordDate: '2026-06-05T00:00:00.000Z' }]
        }
        if (sql.includes('from "people"')) {
          return [
            {
              id: 'p-vince',
              fullName: 'Vince Rivera',
              preferredName: null,
              headline: 'Kitchen contractor',
              summary: 'Handling kitchen renovation and quartz countertops.',
              primaryEmail: 'vince@riverabuild.com',
              primaryPhone: '+1 (415) 555-0192',
              location: 'Austin, TX',
              city: null,
              region: null,
              country: null,
              timezone: null,
              linkedinUrl: null,
              website: null,
              isSelf: 0,
              importantDatesJson: null,
              notes: null,
              currentOrganizationId: null,
              currentTitle: null,
              currentDepartment: null,
              roleFamily: null,
              seniority: null,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-06-05T00:00:00.000Z',
              archivedAt: null,
              relationshipStrength: 4,
              lastInteractionAt: '2026-06-04T15:00:00.000Z',
              lastSeenAt: '2026-06-04T15:00:00.000Z',
            },
          ]
        }
        return []
      },
    })

    renderWithProviders(<CommandPalette open onClose={() => {}} context={context()} />)
    const input = screen.getByPlaceholderText(/Search records or run a command/)
    fireEvent.change(input, { target: { value: 'Vince' } })

    const preview = getPreviewPane()
    await waitFor(() => expect(within(preview).getByText('+1 (415) 555-0192')).toBeDefined())
    expect(within(preview).getByText('vince@riverabuild.com')).toBeDefined()
    expect(within(preview).getByText('VR')).toBeDefined()
    expect(within(preview).getByText(/Handling kitchen renovation/)).toBeDefined()

    fireEvent.click(within(preview).getByRole('button', { name: 'Copy +1 (415) 555-0192' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('+1 (415) 555-0192'))
    await waitFor(() =>
      expect(within(preview).getByRole('button', { name: 'Copied +1 (415) 555-0192' })).toBeDefined(),
    )
  })
})
