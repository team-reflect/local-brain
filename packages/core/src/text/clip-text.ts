import { safeSlice } from './safe-slice'

/**
 * Shorten text to at most `maxLength` characters, ending in `…` when anything was
 * cut. An emoji at the cut is dropped whole. Whitespace is the caller's choice:
 * clean the text first if it matters.
 */
export function clipText(text: string, maxLength: number): string {
  return text.length <= maxLength ? text : `${safeSlice(text, maxLength - 1).trimEnd()}…`
}
