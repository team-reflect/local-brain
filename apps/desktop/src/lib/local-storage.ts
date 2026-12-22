/**
 * Best-effort access to `localStorage` for install-wide preferences and flags.
 * A missing or locked-down store must never break the app: reads fall back to
 * `null` and writes are dropped, so the value just isn't remembered next launch.
 */

/** Read a stored string, or `null` when unset or when storage is unavailable. */
export function readLocal(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null
  } catch {
    return null
  }
}

/** Store a string, or remove the key when `value` is `null`. Failures are ignored. */
export function writeLocal(key: string, value: string | null): void {
  try {
    if (value === null) globalThis.localStorage?.removeItem(key)
    else globalThis.localStorage?.setItem(key, value)
  } catch {
    // Best effort: see the module comment.
  }
}
