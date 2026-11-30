import { describe, expect, it } from 'vitest'
import { setBridge } from '../../ipc/bridge'
import { captureDbBridge } from '../../test/bridge'
import {
  CHAT_MODEL_SELECTION_KEY,
  CHAT_SYSTEM_PROMPT_KEY,
  CHAT_SYSTEM_PROMPT_MAX_LENGTH,
  chatModelSelectionSchema,
  getChatSettings,
  normalizeChatSystemPrompt,
  setChatModelSelection,
  setChatSystemPrompt,
} from './chat'

function installSettingsBridge(store: Record<string, string>): void {
  setBridge({
    invoke: (command, args) => {
      if (command === 'db_query') {
        const params = (args['params'] as unknown[]) ?? []
        const key = typeof params[0] === 'string' ? params[0] : ''
        const valueJson = store[key]
        return Promise.resolve(valueJson === undefined ? [] : [{ valueJson }])
      }
      if (command === 'db_execute') {
        const params = (args['params'] as unknown[]) ?? []
        const key = typeof params[0] === 'string' ? params[0] : ''
        const valueJson = typeof params[1] === 'string' ? params[1] : ''
        if (key) {
          store[key] = valueJson
        }
        return Promise.resolve(1)
      }
      return Promise.resolve(null)
    },
  })
}

describe('normalizeChatSystemPrompt', () => {
  it('trims surrounding whitespace while preserving internal newlines', () => {
    expect(normalizeChatSystemPrompt('  \nLine one.\nLine two.  \n')).toBe('Line one.\nLine two.')
    expect(normalizeChatSystemPrompt('   \t\n  ')).toBe('')
  })

  it('caps prompts to CHAT_SYSTEM_PROMPT_MAX_LENGTH characters', () => {
    const oversized = `  ${'a'.repeat(CHAT_SYSTEM_PROMPT_MAX_LENGTH + 250)}  `
    const normalized = normalizeChatSystemPrompt(oversized)
    expect(normalized).toHaveLength(CHAT_SYSTEM_PROMPT_MAX_LENGTH)
    expect(normalized).toBe('a'.repeat(CHAT_SYSTEM_PROMPT_MAX_LENGTH))
  })
})

describe('chatModelSelectionSchema', () => {
  it('accepts valid selections and null', () => {
    expect(chatModelSelectionSchema.parse({ provider: 'codex', model: 'gpt-5.4' })).toEqual({
      provider: 'codex',
      model: 'gpt-5.4',
    })
    expect(chatModelSelectionSchema.parse({ provider: 'claude', model: null })).toEqual({
      provider: 'claude',
      model: null,
    })
    expect(chatModelSelectionSchema.parse({ provider: 'claude', model: '   ' })).toEqual({
      provider: 'claude',
      model: null,
    })
    expect(chatModelSelectionSchema.parse(null)).toBeNull()
  })

  it('degrades invalid values to null', () => {
    expect(chatModelSelectionSchema.parse(undefined)).toBeNull()
    expect(chatModelSelectionSchema.parse('gpt-5.4')).toBeNull()
    expect(chatModelSelectionSchema.parse({ provider: 'openai', model: 'gpt-5.4' })).toBeNull()
    expect(chatModelSelectionSchema.parse({ provider: '', model: 'gpt-5.4' })).toBeNull()
    expect(chatModelSelectionSchema.parse({ provider: 'claude' })).toBeNull()
  })
})

describe('chat settings persistence', () => {
  it('returns defaults when no settings exist', async () => {
    installSettingsBridge({})
    await expect(getChatSettings()).resolves.toEqual({
      modelSelection: null,
      systemPrompt: '',
    })
  })

  it('round-trips model selection and normalized custom system prompt', async () => {
    const store: Record<string, string> = {}
    installSettingsBridge(store)

    await setChatModelSelection({ provider: 'claude', model: 'claude-sonnet-4-6' })
    await setChatSystemPrompt('  Focus on action items.\nKeep replies concise.  ')

    expect(store[CHAT_MODEL_SELECTION_KEY]).toBe(
      JSON.stringify({ provider: 'claude', model: 'claude-sonnet-4-6' }),
    )
    expect(store[CHAT_SYSTEM_PROMPT_KEY]).toBe(
      JSON.stringify('Focus on action items.\nKeep replies concise.'),
    )

    await expect(getChatSettings()).resolves.toEqual({
      modelSelection: { provider: 'claude', model: 'claude-sonnet-4-6' },
      systemPrompt: 'Focus on action items.\nKeep replies concise.',
    })

    await setChatModelSelection(null)
    await setChatSystemPrompt('   ')

    await expect(getChatSettings()).resolves.toEqual({
      modelSelection: null,
      systemPrompt: '',
    })
  })

  it('degrades corrupt stored values to safe defaults', async () => {
    installSettingsBridge({
      [CHAT_MODEL_SELECTION_KEY]: JSON.stringify({ provider: '', model: 123 }),
      [CHAT_SYSTEM_PROMPT_KEY]: JSON.stringify({ unexpected: true }),
    })

    await expect(getChatSettings()).resolves.toEqual({
      modelSelection: null,
      systemPrompt: '',
    })
  })

  it('forwards DatabaseIdentity to db_execute writes', async () => {
    const calls = captureDbBridge()
    const identity = { databasePath: '/data/brain.sqlite', generation: 7 }

    await setChatModelSelection({ provider: 'codex', model: 'gpt-5.4' }, identity)
    await setChatSystemPrompt('Be direct.', identity)

    expect(calls).toHaveLength(2)
    expect(calls[0]?.command).toBe('db_execute')
    expect(calls[0]?.args['expectedDatabasePath']).toBe('/data/brain.sqlite')
    expect(calls[0]?.args['expectedGeneration']).toBe(7)
    expect(calls[1]?.command).toBe('db_execute')
    expect(calls[1]?.args['expectedDatabasePath']).toBe('/data/brain.sqlite')
    expect(calls[1]?.args['expectedGeneration']).toBe(7)
  })
})
