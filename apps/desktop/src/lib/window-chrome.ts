import { isTauri } from '@tauri-apps/api/core'

/** True when running inside the Tauri desktop shell on macOS (not iPad/web). */
export function isMacosDesktop(): boolean {
  return (
    isTauri() &&
    typeof navigator !== 'undefined' &&
    navigator.userAgent.includes('Macintosh') &&
    navigator.maxTouchPoints === 0
  )
}

/**
 * Whether the window draws content under a transparent macOS title bar
 * (`titleBarStyle: "Overlay"` in tauri.conf.json), with the traffic lights
 * floating over the top-left of the webview.
 */
export const hasMacosTitleBarOverlay: boolean = isMacosDesktop()

/** Options for {@link installNativeChromeBehaviors}, primarily for tests. */
export interface NativeChromeBehaviorOptions {
  /** Override whether non-editable chrome suppresses the WKWebView context menu. */
  suppressChromeContextMenu?: boolean
}

const EDITABLE_SELECTOR =
  'input, textarea, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]'

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) {
    return false
  }
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    return true
  }
  if (target instanceof HTMLElement && target.isContentEditable) {
    return true
  }
  return target.closest(EDITABLE_SELECTOR) !== null
}

/**
 * Install app-wide native macOS chrome lifecycle behaviors on the window:
 *
 * 1. Keeps `document.documentElement.dataset.windowFocused` (`'true' | 'false'`)
 *    in sync with `window` focus/blur so CSS can subtly dim inactive chrome.
 * 2. On macOS Tauri desktop, suppresses WKWebView's default browser context
 *    menu ("Reload", etc.) on non-editable chrome when no text is selected,
 *    while preserving native Copy/Paste/Look Up menus on text selections and
 *    editable fields.
 *
 * Safe to call in browser and jsdom environments. Returns a cleanup function
 * that unregisters all listeners.
 */
export function installNativeChromeBehaviors(
  options?: NativeChromeBehaviorOptions,
): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => {}
  }

  const root = document.documentElement
  const setFocused = (focused: boolean): void => {
    root.dataset['windowFocused'] = String(focused)
  }

  setFocused(typeof document.hasFocus === 'function' ? document.hasFocus() : true)

  const onFocus = (): void => setFocused(true)
  const onBlur = (): void => setFocused(false)

  window.addEventListener('focus', onFocus)
  window.addEventListener('blur', onBlur)

  const shouldSuppressContextMenu =
    options?.suppressChromeContextMenu ?? hasMacosTitleBarOverlay

  let onContextMenu: ((event: MouseEvent) => void) | null = null
  if (shouldSuppressContextMenu) {
    onContextMenu = (event: MouseEvent): void => {
      if (event.defaultPrevented) {
        return
      }
      if (isEditableTarget(event.target)) {
        return
      }
      const selectedText = window.getSelection()?.toString() ?? ''
      if (selectedText.trim().length > 0) {
        return
      }
      event.preventDefault()
    }
    window.addEventListener('contextmenu', onContextMenu)
  }

  return () => {
    window.removeEventListener('focus', onFocus)
    window.removeEventListener('blur', onBlur)
    if (onContextMenu) {
      window.removeEventListener('contextmenu', onContextMenu)
    }
  }
}
