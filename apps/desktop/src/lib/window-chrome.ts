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
