// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { CHAT_SYSTEM_PROMPT_KEY } from '@local-brain/core'
import { AiProvidersSettings } from './ai-providers-settings'
import { installFakeBridge, renderWithProviders } from '../test/utils'

function installChatSettingsBridge(initial: Record<string, string> = {}) {
  const store: Record<string, string> = { ...initial }
  const writes: Array<{ key: string; valueJson: string }> = []
  installFakeBridge({
    query: (_sql, params) => {
      const key = typeof params[0] === 'string' ? params[0] : ''
      const valueJson = store[key]
      return valueJson === undefined ? [] : [{ valueJson }]
    },
    respond: (command, args) => {
      if (command === 'db_execute') {
        const params = (args['params'] as unknown[]) ?? []
        const key = typeof params[0] === 'string' ? params[0] : ''
        const valueJson = typeof params[1] === 'string' ? params[1] : ''
        if (key) {
          store[key] = valueJson
          writes.push({ key, valueJson })
        }
        return 1
      }
      return undefined
    },
  })
  return { store, writes }
}

describe('AiProvidersSettings — Chat instructions', () => {
  it('loads persisted custom chat instructions and supports clearing them', async () => {
    const { store, writes } = installChatSettingsBridge({
      [CHAT_SYSTEM_PROMPT_KEY]: JSON.stringify('Lead with open commitments.'),
    })

    renderWithProviders(<AiProvidersSettings />)

    const textarea = screen.getByRole('textbox', { name: 'Chat instructions' }) as HTMLTextAreaElement
    await waitFor(() => expect(textarea.value).toBe('Lead with open commitments.'))

    const saveButton = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(saveButton.disabled).toBe(true)

    const clearButton = screen.getByRole('button', { name: 'Clear' })
    fireEvent.click(clearButton)

    await waitFor(() => expect(writes).toHaveLength(1))
    expect(writes[0]).toEqual({
      key: CHAT_SYSTEM_PROMPT_KEY,
      valueJson: JSON.stringify(''),
    })
    expect(store[CHAT_SYSTEM_PROMPT_KEY]).toBe(JSON.stringify(''))
    await waitFor(() => expect(textarea.value).toBe(''))
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull()
  })

  it('saves normalized custom chat instructions when edited', async () => {
    const { store, writes } = installChatSettingsBridge()

    renderWithProviders(<AiProvidersSettings />)

    const textarea = screen.getByRole('textbox', { name: 'Chat instructions' }) as HTMLTextAreaElement
    const saveButton = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(saveButton.disabled).toBe(true)
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull()

    fireEvent.change(textarea, {
      target: { value: '  Be concise.\nHighlight next actions first.  ' },
    })

    expect(saveButton.disabled).toBe(false)
    expect(screen.getByRole('button', { name: 'Clear' })).toBeDefined()

    fireEvent.click(saveButton)

    await waitFor(() => expect(writes).toHaveLength(1))
    expect(writes[0]).toEqual({
      key: CHAT_SYSTEM_PROMPT_KEY,
      valueJson: JSON.stringify('Be concise.\nHighlight next actions first.'),
    })
    expect(store[CHAT_SYSTEM_PROMPT_KEY]).toBe(
      JSON.stringify('Be concise.\nHighlight next actions first.'),
    )
    await waitFor(() => expect(textarea.value).toBe('Be concise.\nHighlight next actions first.'))
    await waitFor(() => expect(saveButton.disabled).toBe(true))
  })
})

describe('AiProvidersSettings — CLI override fields', () => {
  it.each([
    { label: 'Claude CLI model', key: 'model.cliModels', saved: { claude: 'opus', codex: null } },
    {
      label: 'Claude CLI binary path',
      key: 'model.cliBinaryPaths',
      saved: { claude: 'opus', codex: null },
    },
  ])('$label reverts on Escape and saves the trimmed value from Save', async ({ label, key, saved }) => {
    const statements: string[] = []
    installFakeBridge({
      respond: (command, args) => {
        if (command === 'db_batch') statements.push(JSON.stringify(args))
        return undefined
      },
    })
    renderWithProviders(<AiProvidersSettings />)
    fireEvent.click(screen.getByRole('button', { name: /Advanced: custom binary paths/ }))
    const input = screen.getByLabelText(label) as HTMLInputElement
    await waitFor(() => expect(input.disabled).toBe(false))
    const field = within(input.parentElement as HTMLElement)

    expect(field.queryByRole('button', { name: 'Save' })).toBeNull()
    fireEvent.change(input, { target: { value: 'draft' } })
    expect(field.getByRole('button', { name: 'Save' })).toBeDefined()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(input.value).toBe('')
    expect(field.queryByRole('button', { name: 'Save' })).toBeNull()

    fireEvent.change(input, { target: { value: '   ' } })
    fireEvent.blur(input)
    expect(input.value).toBe('')
    expect(statements).toEqual([])

    fireEvent.change(input, { target: { value: '  opus ' } })
    fireEvent.click(field.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(statements).toHaveLength(1))
    expect(statements[0]).toContain(key)
    expect(statements[0]).toContain(JSON.stringify(JSON.stringify(saved)))
  })

  it('offers curated models as suggestions but none for binary paths', () => {
    installFakeBridge()
    renderWithProviders(<AiProvidersSettings />)
    fireEvent.click(screen.getByRole('button', { name: /Advanced: custom binary paths/ }))
    const model = screen.getByLabelText('Codex CLI model')
    const list = document.getElementById(model.getAttribute('list') ?? '')
    expect(list?.querySelectorAll('option').length).toBeGreaterThan(0)
    expect(screen.getByLabelText('Codex CLI binary path').hasAttribute('list')).toBe(false)
  })
})

describe('AiProvidersSettings — overrides', () => {
  it('keeps the next field editable while a blurred field is being saved', async () => {
    let finishSave: () => void = () => {}
    installFakeBridge({
      respond: (command) =>
        command === 'db_batch'
          ? new Promise((resolve) => {
              finishSave = () => resolve([1, 1, 1])
            })
          : undefined,
    })
    renderWithProviders(<AiProvidersSettings />)

    const claude = (await screen.findByLabelText('Claude CLI model')) as HTMLInputElement
    const codex = screen.getByLabelText('Codex CLI model') as HTMLInputElement
    const preferred = screen.getByLabelText('Preferred CLI') as HTMLSelectElement
    await waitFor(() => expect(claude.disabled).toBe(false))

    claude.focus()
    fireEvent.change(claude, { target: { value: 'opus' } })
    codex.focus()

    // Only the field being saved is locked, so its refetched value can't clobber typing.
    await waitFor(() => expect(claude.disabled).toBe(true))
    expect(codex.disabled).toBe(false)
    expect(preferred.disabled).toBe(false)
    expect(document.activeElement).toBe(codex)

    fireEvent.change(codex, { target: { value: 'gpt' } })
    finishSave()
    await waitFor(() => expect(claude.disabled).toBe(false))
    expect(codex.value).toBe('gpt')
  })
})
