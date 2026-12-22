/**
 * Import artifacts stripped before showing note text. Both patterns must be sure
 * of what they match: anything they remove is hidden from the user.
 */

// A key is one lowercase-led word, so prose labels ("Agenda:", "Next step:") are not
// frontmatter. FTS snippets may wrap a matched key in `[…]`.
const YAML_PAIR_RE = /^\[?[a-z][\w-]*\]?:[ \t]+\S/
const YAML_LINE_RE = /^(?:\[?[a-z][\w-]*\]?:(?:[ \t]|$)|[ \t]+\S|-[ \t]|#|[\]}])/
const FENCED_BLOCK_RE = /^\s*---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/

// Fully or partly space-collapsed frontmatter, as summaries and FTS snippets carry it:
// `--- title: X updated: Y --- Body`.
const COLLAPSED_BLOCK_RE = /^\s*---\s+([\s\S]*?)\s+---(?:\s+|$)/

function isYamlBlock(block: string): boolean {
  const lines = block.split(/\r?\n/).filter((line) => line.trim().length > 0)
  if (lines.length === 0) return true
  return (
    lines.some((line) => YAML_PAIR_RE.test(line)) && lines.every((line) => YAML_LINE_RE.test(line))
  )
}

/** Drop leading YAML frontmatter, keeping prose that merely sits between two rules. */
export function stripFrontmatter(text: string): string {
  const dropYaml = (match: string, block?: string): string =>
    isYamlBlock(block ?? '') ? '' : match
  return text.replace(FENCED_BLOCK_RE, dropYaml).replace(COLLAPSED_BLOCK_RE, dropYaml)
}

/**
 * Source of a UUID/hex-id run before a `|`. It must mix letters and digits, so
 * dates (`2026-01-05 |`), plain numbers, and words like `facade` are kept.
 */
export const HEX_ID_PIPE_SOURCE = String.raw`(?=[0-9a-f-]*[a-f])(?=[a-f-]*[0-9])[0-9a-f][0-9a-f-]{5,}[ \t]*\|[ \t]*`

const LINE_HEX_ID_PIPE_RE = new RegExp(`^([ \\t]*)${HEX_ID_PIPE_SOURCE}`, 'gim')

/** Drop leading frontmatter and per-line `<hex id> |` prefixes, keeping line breaks. */
export function stripImportArtifacts(text: string): string {
  return stripFrontmatter(text).replace(LINE_HEX_ID_PIPE_RE, '$1').trim()
}
