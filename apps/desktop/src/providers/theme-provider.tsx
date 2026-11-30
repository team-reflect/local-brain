import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  type ReactNode,
} from 'react'
import { hasBridge, setWindowAppearance } from '@local-brain/core'
import { hasMacosTitleBarOverlay } from '../lib/window-chrome'

/** The user's theme choice. `system` follows the OS appearance. */
export type ThemePreference = 'system' | 'light' | 'dark'

// Appearance settings are app-level preferences, NOT per-brain: switching or
// creating a brain remounts the workspace, so a per-brain setting would reset
// them. We persist them in `localStorage`, which is scoped to the desktop
// webview origin (the install/profile) and shared across every brain DB — the
// same store the first-run flag uses.
const STORAGE_KEY = 'appearance.theme'
const TRANSLUCENT_STORAGE_KEY = 'appearance.translucent'

function readPreference(): ThemePreference {
  try {
    const value = globalThis.localStorage?.getItem(STORAGE_KEY)
    return value === 'light' || value === 'dark' || value === 'system' ? value : 'system'
  } catch {
    return 'system'
  }
}

function readTranslucentPreference(): boolean {
  try {
    const value = globalThis.localStorage?.getItem(TRANSLUCENT_STORAGE_KEY)
    if (value === 'true') {
      return true
    }
    if (value === 'false') {
      return false
    }
    return hasMacosTitleBarOverlay
  } catch {
    return hasMacosTitleBarOverlay
  }
}

function systemPrefersDark(): boolean {
  return globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false
}

/** Toggle the `.dark` scope the design tokens key off (see globals.css). */
function applyTheme(preference: ThemePreference): void {
  const root = globalThis.document?.documentElement
  if (!root) {
    return
  }
  const dark = preference === 'dark' || (preference === 'system' && systemPrefersDark())
  root.classList.toggle('dark', dark)
}

/** Toggle `data-translucent` on `<html>` so material tokens switch between frosted and solid. */
function applyTranslucent(enabled: boolean): void {
  const root = globalThis.document?.documentElement
  if (!root) {
    return
  }
  root.dataset['translucent'] = String(enabled)
}

// Apply stored preferences once at import — before React's first paint — so
// the window never flashes the wrong theme or opaque chrome on launch.
applyTheme(readPreference())
applyTranslucent(readTranslucentPreference())

/** Value exposed by {@link useTheme}. */
export interface ThemeContextValue {
  theme: ThemePreference
  setTheme: (preference: ThemePreference) => void
  translucent: boolean
  setTranslucent: (enabled: boolean) => void
}

const ThemeContext = createContext<ThemeContextValue | null>(null)

/**
 * Owns appearance preferences (theme + window translucency): applies them to
 * the document, persists them in localStorage, keeps theme in sync with OS
 * appearance in `system` mode, and forwards native window appearance updates
 * to the Tauri host when the IPC bridge is installed. Mounted once at the app
 * root.
 */
export function ThemeProvider({ children }: { children: ReactNode }): ReactNode {
  const [theme, setThemeState] = useState<ThemePreference>(() => readPreference())
  const [translucent, setTranslucentState] = useState<boolean>(() => readTranslucentPreference())

  useLayoutEffect(() => {
    applyTheme(theme)
  }, [theme])

  useLayoutEffect(() => {
    applyTranslucent(translucent)
  }, [translucent])

  useEffect(() => {
    if (theme !== 'system') {
      return
    }
    const media = globalThis.matchMedia?.('(prefers-color-scheme: dark)')
    if (!media) {
      return
    }
    const onChange = (): void => applyTheme('system')
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  }, [theme])

  useEffect(() => {
    if (!hasBridge()) {
      return
    }
    try {
      void setWindowAppearance({ theme, translucent }).catch(() => {
        // Best effort: non-Tauri or test bridges without window commands
        // should never reject into the UI.
      })
    } catch {
      // Best effort: ignore synchronous bridge failures in non-native environments.
    }
  }, [theme, translucent])

  const setTheme = useCallback((preference: ThemePreference): void => {
    setThemeState(preference)
    try {
      globalThis.localStorage?.setItem(STORAGE_KEY, preference)
    } catch {
      // Best effort: if the store rejects the write, the choice still applies
      // for this session and simply isn't remembered next launch.
    }
  }, [])

  const setTranslucent = useCallback((enabled: boolean): void => {
    setTranslucentState(enabled)
    try {
      globalThis.localStorage?.setItem(TRANSLUCENT_STORAGE_KEY, String(enabled))
    } catch {
      // Best effort: if the store rejects the write, the choice still applies
      // for this session and simply isn't remembered next launch.
    }
  }, [])

  return (
    <ThemeContext.Provider value={{ theme, setTheme, translucent, setTranslucent }}>
      {children}
    </ThemeContext.Provider>
  )
}

/** Read and update appearance preferences. Must be used within {@link ThemeProvider}. */
export function useTheme(): ThemeContextValue {
  const context = useContext(ThemeContext)
  if (!context) {
    throw new Error('useTheme must be used within a ThemeProvider')
  }
  return context
}
