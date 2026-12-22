/**
 * Shorten text to at most `maxLength` characters, ending in `…` when anything was
 * cut. Whitespace is the caller's choice: clean the text first if it matters.
 */
export function clipText(text: string, maxLength: number): string {
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1).trimEnd()}…`
}
