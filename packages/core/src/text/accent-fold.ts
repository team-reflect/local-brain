/**
 * Accent- and case-insensitive matching for the places that compare text outside
 * FTS5. SQLite's `lower()` and `LIKE` fold ASCII only, so `élodie` misses
 * `Élodie` and `jose` misses `José` unless both sides are folded here.
 */

import { sql, type RawBuilder } from 'kysely'

/** Longer needles are prose, not names; expanding them would exceed SQLite's pattern limit. */
export const MAX_GLOB_NEEDLE_CHARS = 128

/**
 * Lowercase and drop the accents on Latin letters. Marks on other scripts stay:
 * they carry meaning there and `unicode61` keeps them in its tokens too.
 */
export function foldAccents(text: string): string {
  return text
    .normalize('NFD')
    .replace(/([a-z])[\u0300-\u036f]+/giu, '$1')
    .normalize('NFC')
    .toLowerCase()
}

let accentedByBase: Map<string, string> | null = null

/** Every precomposed accented form of each ASCII letter, both cases. */
function accentedVariants(): Map<string, string> {
  if (accentedByBase) return accentedByBase
  const variants = new Map<string, string>()
  for (const [first, last] of [[0xc0, 0x24f], [0x1e00, 0x1eff]] as const) {
    for (let codePoint = first; codePoint <= last; codePoint += 1) {
      const letter = String.fromCodePoint(codePoint)
      const base = foldAccents(letter)
      if (/^[a-z]$/.test(base)) variants.set(base, (variants.get(base) ?? '') + letter)
    }
  }
  accentedByBase = variants
  return variants
}

/**
 * A SQLite `GLOB` fragment matching `needle` in any case, with or without Latin
 * accents. GLOB is the only built-in operator with character classes. Classes are
 * slow over long bodies, so use this on names, titles, and similar short fields.
 */
export function foldedGlob(needle: string): string {
  const variants = accentedVariants()
  return Array.from(foldAccents(needle), (char) => {
    const upper = char.toUpperCase()
    if (upper !== char && [...upper].length === 1) {
      return `[${char}${upper}${variants.get(char) ?? ''}]`
    }
    return '*?['.includes(char) ? `[${char}]` : char
  }).join('')
}

/** SQL condition: `column` contains `needle`, ignoring case and Latin accents. */
export function foldedNameContains(column: RawBuilder<unknown>, needle: string): RawBuilder<unknown> {
  const trimmed = needle.trim()
  if (!trimmed || trimmed.length > MAX_GLOB_NEEDLE_CHARS) return sql`0`
  return sql`COALESCE(${column}, '') GLOB ${`*${foldedGlob(trimmed)}*`}`
}

/** SQL condition: `column` starts with `prefix`, ignoring case and Latin accents. */
export function foldedNameStartsWith(column: RawBuilder<unknown>, prefix: string): RawBuilder<unknown> {
  const trimmed = prefix.trim()
  if (!trimmed || trimmed.length > MAX_GLOB_NEEDLE_CHARS) return sql`0`
  return sql`COALESCE(${column}, '') GLOB ${`${foldedGlob(trimmed)}*`}`
}

/** SQL condition: `column` is exactly `name`, ignoring case and Latin accents. */
export function foldedNameEquals(column: RawBuilder<unknown>, name: string): RawBuilder<unknown> {
  const trimmed = name.trim()
  if (trimmed.length > MAX_GLOB_NEEDLE_CHARS) {
    return sql`lower(trim(COALESCE(${column}, ''))) = ${trimmed.toLowerCase()}`
  }
  return sql`trim(COALESCE(${column}, '')) GLOB ${foldedGlob(trimmed)}`
}
