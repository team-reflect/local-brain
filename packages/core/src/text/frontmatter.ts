// Standard multiline YAML frontmatter at the start of a document or chunk.
const MULTILINE_FRONTMATTER_RE = /^\s*---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/

// Single-line / space-collapsed YAML frontmatter (e.g. from FTS snippets) containing key: value pairs.
const INLINE_FRONTMATTER_RE = /^\s*---\s+(?=[\s\S]*?:)[\s\S]*?\s+---(?:\s+|$)/

/** Replace leading YAML frontmatter, in either its multiline or collapsed form. */
export function replaceFrontmatter(text: string, replacement: string): string {
  return text
    .replace(MULTILINE_FRONTMATTER_RE, replacement)
    .replace(INLINE_FRONTMATTER_RE, replacement)
}
