import { ASK_QUERY_STORAGE_KEY } from '../lib/ask-handoff'
import type { ChatSurfaceRouterBridge } from './chat-session-types'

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

/**
 * Drop the Ask handoff query from the current route and session storage. The URL
 * must change through the router: a direct `history.replaceState` would leave its
 * entry out of step with the address and make the next Back discard the history.
 */
export function clearPendingAskQuery(bridge: ChatSurfaceRouterBridge | null): void {
  if (typeof window === 'undefined') return
  if (bridge?.route.kind === 'chat' && bridge.route.initialQuery !== undefined) {
    const { conversationId } = bridge.route
    bridge.replace({ kind: 'chat', ...(conversationId ? { conversationId } : {}) })
  }
  try {
    window.sessionStorage.removeItem(ASK_QUERY_STORAGE_KEY)
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
}
