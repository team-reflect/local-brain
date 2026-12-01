import type { ZodType } from 'zod'

export interface ProviderJsonRequest<TOutput> {
  providerLabel: string
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
  schema: ZodType<TOutput, unknown>
  fetchImpl?: typeof fetch
}

/**
 * Shared HTTP POST + Zod JSON response boundary for BYOK provider adapters.
 * Rejects on missing `fetch`, non-2xx responses, invalid JSON, or unexpected
 * response shapes.
 */
export async function postProviderJson<TOutput>(
  request: ProviderJsonRequest<TOutput>,
): Promise<TOutput> {
  const fetchImpl = request.fetchImpl ?? globalThis.fetch
  if (!fetchImpl) throw new Error('no fetch implementation available')

  const response = await fetchImpl(request.url, {
    method: 'POST',
    headers: request.headers,
    body: JSON.stringify(request.body),
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(
      `${request.providerLabel} request failed (${response.status}): ${detail.slice(0, 200)}`,
    )
  }

  let raw: unknown
  try {
    raw = await response.json()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`${request.providerLabel} returned invalid JSON: ${message}`)
  }

  const parsed = request.schema.safeParse(raw)
  if (!parsed.success) {
    throw new Error(
      `${request.providerLabel} returned unexpected response shape: ${parsed.error.message}`,
    )
  }
  return parsed.data
}
