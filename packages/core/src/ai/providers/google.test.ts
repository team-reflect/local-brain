import { describe, expect, it, vi } from 'vitest'
import { buildGoogleBody, createGoogleProvider, readGoogleText } from './google'

describe('Google Gemini provider', () => {
  it('shapes the generateContent request body with system instruction and role mapping', () => {
    const body = buildGoogleBody({
      system: 'Be concise.',
      messages: [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi there' },
      ],
      maxTokens: 256,
      temperature: 0.2,
    })

    expect(body).toEqual({
      systemInstruction: { parts: [{ text: 'Be concise.' }] },
      contents: [
        { role: 'user', parts: [{ text: 'Hello' }] },
        { role: 'model', parts: [{ text: 'Hi there' }] },
      ],
      generationConfig: {
        maxOutputTokens: 256,
        temperature: 0.2,
      },
    })
  })

  it('concatenates text parts from the first candidate', () => {
    expect(
      readGoogleText({
        candidates: [{ content: { parts: [{ text: 'Hello ' }, {}, { text: 'world' }] } }],
      }),
    ).toBe('Hello world')
    expect(readGoogleText({})).toBe('')
  })

  it('posts with x-goog-api-key header and parses usage metadata', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'Done.' }] } }],
          usageMetadata: { promptTokenCount: 14, candidatesTokenCount: 3 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )

    const provider = createGoogleProvider({
      apiKey: 'gm-test-key',
      model: 'gemini-2.5-flash',
      fetchImpl: fetchMock,
    })

    expect(provider.isAvailable()).toBe(true)
    const result = await provider.generate({
      system: 'sys',
      messages: [{ role: 'user', content: 'ping' }],
    })

    expect(fetchMock).toHaveBeenCalledWith(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
      expect.objectContaining({
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': 'gm-test-key',
        },
      }),
    )
    expect(result).toEqual({
      text: 'Done.',
      model: 'gemini-2.5-flash',
      usage: { inputTokens: 14, outputTokens: 3 },
    })
  })

  it('rejects non-2xx responses and malformed JSON shapes via Zod', async () => {
    const failing = createGoogleProvider({
      apiKey: 'gm-test-key',
      model: 'gemini-2.5-flash',
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response('denied', { status: 403 })),
    })
    await expect(
      failing.generate({ system: 's', messages: [{ role: 'user', content: 'hi' }] }),
    ).rejects.toThrow(/google request failed \(403\)/)

    const malformed = createGoogleProvider({
      apiKey: 'gm-test-key',
      model: 'gemini-2.5-flash',
      fetchImpl: vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(JSON.stringify({ candidates: 'not-an-array' }), { status: 200 })),
    })
    await expect(
      malformed.generate({ system: 's', messages: [{ role: 'user', content: 'hi' }] }),
    ).rejects.toThrow(/unexpected response shape/)
  })
})
