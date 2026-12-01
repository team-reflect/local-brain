import { z } from 'zod'
import type { ModelCompletion, ModelProvider, ModelRequest } from '../provider'
import { postProviderJson } from './http'

export interface GoogleOptions {
  apiKey: string
  model: string
  fetchImpl?: typeof fetch
  baseUrl?: string
}

const DEFAULT_BASE = 'https://generativelanguage.googleapis.com/v1beta/models'

const googleResponseSchema = z.object({
  candidates: z
    .array(
      z.object({
        content: z
          .object({
            parts: z
              .array(
                z.object({
                  text: z.string().optional(),
                }),
              )
              .optional(),
          })
          .optional(),
      }),
    )
    .optional(),
  usageMetadata: z
    .object({
      promptTokenCount: z.number().optional(),
      candidatesTokenCount: z.number().optional(),
    })
    .optional(),
})

type GoogleResponse = z.infer<typeof googleResponseSchema>

function googleRole(role: ModelRequest['messages'][number]['role']): 'user' | 'model' {
  return role === 'assistant' ? 'model' : 'user'
}

export function buildGoogleBody(request: ModelRequest): Record<string, unknown> {
  return {
    systemInstruction: { parts: [{ text: request.system }] },
    contents: request.messages.map((message) => ({
      role: googleRole(message.role),
      parts: [{ text: message.content }],
    })),
    generationConfig: {
      maxOutputTokens: request.maxTokens ?? 1024,
      temperature: request.temperature ?? 0,
    },
  }
}

export function readGoogleText(body: GoogleResponse): string {
  return (body.candidates?.[0]?.content?.parts ?? [])
    .map((part) => part.text ?? '')
    .join('')
}

export function createGoogleProvider(options: GoogleOptions): ModelProvider {
  const baseUrl = options.baseUrl ?? DEFAULT_BASE

  return {
    id: 'google',
    label: 'Google Gemini',
    model: options.model,
    isAvailable: () => options.apiKey.trim().length > 0,
    async generate(request: ModelRequest): Promise<ModelCompletion> {
      const body = await postProviderJson({
        providerLabel: 'google',
        url: `${baseUrl}/${options.model}:generateContent`,
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': options.apiKey,
        },
        body: buildGoogleBody(request),
        schema: googleResponseSchema,
        ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      })
      const usage: ModelCompletion['usage'] = {}
      if (typeof body.usageMetadata?.promptTokenCount === 'number') {
        usage.inputTokens = body.usageMetadata.promptTokenCount
      }
      if (typeof body.usageMetadata?.candidatesTokenCount === 'number') {
        usage.outputTokens = body.usageMetadata.candidatesTokenCount
      }
      return { text: readGoogleText(body), model: options.model, usage }
    },
  }
}
