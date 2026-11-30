import { afterEach, describe, expect, it } from 'vitest'
import { getModelStatus } from './boundary'
import { extractJsonObject } from './extractor'
import { setModelProvider } from './provider'

describe('extractJsonObject', () => {
  it('parses a bare JSON object', () => {
    expect(extractJsonObject('{"people":[]}')).toEqual({ people: [] })
  })

  it('pulls the object out of code fences and surrounding prose', () => {
    const text = 'Here you go:\n```json\n{"memories":[{"claim":"x"}]}\n```\nDone.'
    expect(extractJsonObject(text)).toEqual({ memories: [{ claim: 'x' }] })
  })

  it('respects braces inside strings', () => {
    expect(extractJsonObject('{"claim":"a } b { c"}')).toEqual({ claim: 'a } b { c' })
  })

  it('throws when there is no object', () => {
    expect(() => extractJsonObject('no json here')).toThrow(/no JSON object/)
  })

  it('throws on an unterminated object', () => {
    expect(() => extractJsonObject('{"a":1')).toThrow(/unterminated/)
  })
})

describe('getModelStatus', () => {
  afterEach(() => {
    setModelProvider(null)
  })

  it('points to Claude/Codex CLI and Settings → AI when no provider is registered', async () => {
    const status = await getModelStatus()
    expect(status.canRun).toBe(false)
    expect(status.configured).toBe(false)
    expect(status.reason).toContain('Claude CLI')
    expect(status.reason).toContain('Codex CLI')
    expect(status.reason).toContain('Settings → AI')
  })

  it('reports unavailable provider status with Settings → AI guidance', async () => {
    setModelProvider({
      id: 'claude',
      label: 'Claude CLI',
      model: 'sonnet',
      isAvailable: () => false,
      generate: () => Promise.resolve({ text: '{}', model: 'sonnet' }),
    })

    const status = await getModelStatus()
    expect(status.canRun).toBe(false)
    expect(status.providerId).toBe('claude')
    expect(status.reason).toContain('Claude CLI')
    expect(status.reason).toContain('Settings → AI')
  })

  it('reports ready when the registered provider is available', async () => {
    setModelProvider({
      id: 'codex',
      label: 'Codex CLI',
      model: 'gpt-5.4',
      isAvailable: () => true,
      generate: () => Promise.resolve({ text: '{}', model: 'gpt-5.4' }),
    })

    await expect(getModelStatus()).resolves.toEqual({
      providerId: 'codex',
      model: 'gpt-5.4',
      configured: true,
      canRun: true,
      reason: 'Ready.',
    })
  })
})
