import { ASK_QUERY_STORAGE_KEY } from '../components/command-palette'

/** Read a pending Ask handoff query from `?q=` or sessionStorage. */
export function readPendingAskQuery(): string | null {
  if (typeof window === 'undefined') return null
  const urlQuery = new URLSearchParams(window.location.search).get('q')?.trim() || null
  if (urlQuery) return urlQuery
  try {
    return window.sessionStorage.getItem(ASK_QUERY_STORAGE_KEY)?.trim() || null
  } catch {
    return null
  }
}

/** Clear `?q=` from the URL and remove any stored Ask handoff query. */
export function clearPendingAskQuery(): void {
  if (typeof window === 'undefined') return
  const params = new URLSearchParams(window.location.search)
  if (params.has('q')) {
    params.delete('q')
    const nextSearch = params.toString()
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}`,
    )
  }
  try {
    window.sessionStorage.removeItem(ASK_QUERY_STORAGE_KEY)
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
}
