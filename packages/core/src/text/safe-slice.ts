/**
 * Take at most the first `end` UTF-16 units of `text` without ending on an
 * unpaired high surrogate, so a cut inside an emoji drops that emoji whole.
 *
 * A lone surrogate survives in JS but not over IPC: `JSON.stringify` emits it as
 * a bare `\ud83d` escape, which serde_json rejects, failing the entire command.
 */
export function safeSlice(text: string, end: number): string {
  const sliced = text.slice(0, Math.max(0, end))
  const lastUnit = sliced.charCodeAt(sliced.length - 1)
  return lastUnit >= 0xd800 && lastUnit <= 0xdbff ? sliced.slice(0, -1) : sliced
}
