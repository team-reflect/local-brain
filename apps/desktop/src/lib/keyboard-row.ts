import type { KeyboardEvent } from 'react'

/**
 * Activate a clickable table/list row on Enter or Space, ignoring events
 * originating from nested interactive controls inside the row.
 */
export function activateRowFromKeyboard<T extends HTMLElement>(
  event: KeyboardEvent<T>,
  activate: () => void,
): void {
  if (event.target !== event.currentTarget) return
  if (event.key !== 'Enter' && event.key !== ' ') return
  event.preventDefault()
  activate()
}
