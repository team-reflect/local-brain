import { describe, expect, it, vi } from 'vitest'
import { validateApiKey } from './validate-key'

describe('validateApiKey', () => {
  it('returns valid on 2xx and sends provider-specific auth headers', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}', { status: 200 }))

    expect(await validateApiKey('openai', 'sk-123', fetchMock)).toBe('valid')
    expect(fetchMock).toHaveBeenCalledWith('https://api.openai.com/v1/models', {
      method: 'GET',
      headers: { authorization: 'Bearer sk-123' },
    })

    expect(await validateApiKey('anthropic', 'sk-ant', fetchMock)).toBe('valid')
    expect(fetchMock).toHaveBeenCalledWith('https://api.anthropic.com/v1/models', {
      method: 'GET',
      headers: {
        'x-api-key': 'sk-ant',
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
    })

    expect(await validateApiKey('google', 'gm-key', fetchMock)).toBe('valid')
    expect(fetchMock).toHaveBeenCalledWith(
      'https://generativelanguage.googleapis.com/v1beta/models',
      {
        method: 'GET',
        headers: { 'x-goog-api-key': 'gm-key' },
      },
    )
  })

  it('returns invalid for auth rejection statuses and unreachable for 5xx or network errors', async () => {
    const statusFetch = (status: number) =>
      vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status }))

    expect(await validateApiKey('openai', 'bad', statusFetch(401))).toBe('invalid')
    expect(await validateApiKey('anthropic', 'bad', statusFetch(403))).toBe('invalid')
    expect(await validateApiKey('google', 'bad', statusFetch(400))).toBe('invalid')
    expect(await validateApiKey('openai', 'bad', statusFetch(400))).toBe('unreachable')
    expect(await validateApiKey('openai', 'ok', statusFetch(503))).toBe('unreachable')

    const networkError = vi.fn<typeof fetch>().mockRejectedValue(new Error('ECONNREFUSED'))
    expect(await validateApiKey('anthropic', 'ok', networkError)).toBe('unreachable')
  })
})
