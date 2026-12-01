/**
 * Pure, fence-aware top-level Markdown block splitter for streaming chat
 * rendering. Splits a document into independent top-level blocks so settled
 * preceding blocks stay memoized while new tokens arrive in the final block.
 */

interface FenceState {
  char: '`' | '~'
  length: number
}

interface LinkDefinition {
  label: string
  raw: string
}

interface MarkdownBlockSegment {
  text: string
  /** True for code blocks or blocks ending in an unclosed code fence. */
  skipLinkDefinitions: boolean
}

type BlockKind =
  | 'none'
  | 'paragraph'
  | 'fence'
  | 'list'
  | 'blockquote'
  | 'table'
  | 'indented-code'

const ATX_HEADING_RE = /^[ ]{0,3}#{1,6}(?:[ \t]+|$)/
const SETEXT_UNDERLINE_RE = /^[ ]{0,3}(?:=+|-+)[ \t]*$/
const THEMATIC_BREAK_RE = /^[ ]{0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/
const OPENING_FENCE_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/
const INNER_OPENING_FENCE_RE = /^[ \t]*(`{3,}|~{3,})(.*)$/
const CLOSING_FENCE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/
const INNER_CLOSING_FENCE_RE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/
const LIST_MARKER_RE = /^([ ]{0,3})([-*+]|(\d{1,9})([.)]))(?:[ \t]+|$)/
const BLOCKQUOTE_RE = /^[ ]{0,3}>/
const INDENTED_CODE_RE = /^(?:[ ]{4}|\t)/
const CONTINUATION_INDENT_RE = /^(?:[ ]{2,}|\t)/
const LINK_REF_DEF_RE =
  /^[ ]{0,3}\[([^\]\n]+)\]:[ \t]*(?:<[^>\n]+>|\S+)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?[ \t]*$/
const TABLE_DELIMITER_RE = /^[ ]{0,3}\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)*\|?[ \t]*$/
const BRACKET_LABEL_RE = /\[([^\]\n]+)\]/g

function isBlankLine(line: string): boolean {
  return /^[ \t]*$/.test(line)
}

function normalizeLinkLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase()
}

function parseOpeningFence(line: string, allowDeepIndent: boolean): FenceState | null {
  const match = (allowDeepIndent ? INNER_OPENING_FENCE_RE : OPENING_FENCE_RE).exec(line)
  if (!match) return null
  const marker = match[1]
  const info = match[2] ?? ''
  if (!marker) return null
  const char = marker[0] as '`' | '~'
  // CommonMark: backtick fence info strings cannot contain backticks.
  if (char === '`' && info.includes('`')) return null
  return { char, length: marker.length }
}

function isClosingFence(line: string, fence: FenceState, allowDeepIndent: boolean): boolean {
  const match = (allowDeepIndent ? INNER_CLOSING_FENCE_RE : CLOSING_FENCE_RE).exec(line)
  if (!match) return false
  const marker = match[1]
  return Boolean(marker && marker[0] === fence.char && marker.length >= fence.length)
}

interface ParsedListMarker {
  /** Marker signature: '-', '*', '+', '.', or ')' so CommonMark list switches split cleanly. */
  signature: string
  /** Whether this marker can interrupt a paragraph (unordered or ordered starting at 1). */
  canInterruptParagraph: boolean
}

function parseListMarker(line: string): ParsedListMarker | null {
  if (THEMATIC_BREAK_RE.test(line)) return null
  const match = LIST_MARKER_RE.exec(line)
  if (!match) return null
  const marker = match[2]
  const digits = match[3]
  const orderedDelimiter = match[4]
  if (!marker) return null
  if (orderedDelimiter) {
    return {
      signature: orderedDelimiter,
      canInterruptParagraph: digits === '1',
    }
  }
  return {
    signature: marker,
    canInterruptParagraph: true,
  }
}

function isTableStart(lines: readonly string[], index: number): boolean {
  const header = lines[index]
  const delimiter = lines[index + 1]
  if (header === undefined || delimiter === undefined) return false
  if (!header.includes('|') || !delimiter.includes('|')) return false
  if (isBlankLine(header) || !TABLE_DELIMITER_RE.test(delimiter)) return false
  if (ATX_HEADING_RE.test(header) || BLOCKQUOTE_RE.test(header)) return false
  return true
}

function nextNonBlankIndex(lines: readonly string[], startIndex: number): number {
  for (let i = startIndex; i < lines.length; i += 1) {
    const line = lines[i]
    if (line !== undefined && !isBlankLine(line)) return i
  }
  return -1
}

function stripBlockquotePrefix(line: string): string {
  return line.replace(/^[ ]{0,3}>[ ]?/, '')
}

function appendMatchingLinkDefinitions(
  blocks: readonly MarkdownBlockSegment[],
  definitions: ReadonlyMap<string, LinkDefinition>,
): string[] {
  if (definitions.size === 0) return blocks.map((block) => block.text)

  return blocks.map((block) => {
    if (block.skipLinkDefinitions) return block.text
    const matched: string[] = []
    const seen = new Set<string>()
    BRACKET_LABEL_RE.lastIndex = 0
    let match = BRACKET_LABEL_RE.exec(block.text)
    while (match !== null) {
      const rawLabel = match[1]
      if (rawLabel) {
        const normalized = normalizeLinkLabel(rawLabel)
        const definition = definitions.get(normalized)
        if (definition && !seen.has(normalized)) {
          seen.add(normalized)
          matched.push(definition.raw)
        }
      }
      match = BRACKET_LABEL_RE.exec(block.text)
    }
    return matched.length > 0 ? `${block.text}\n\n${matched.join('\n')}` : block.text
  })
}

/**
 * Split a Markdown document into independent top-level blocks without breaking
 * fenced code blocks, loose/nested lists, blockquotes, or GFM tables.
 * Preserves reference-style link definitions on blocks that reference them so
 * reference links continue to resolve when blocks render independently.
 */
export function splitMarkdownBlocks(markdown: string): string[] {
  const normalized = markdown.replace(/\r\n?/g, '\n')
  if (normalized.trim().length === 0) return []

  const lines = normalized.split('\n')
  const blocks: MarkdownBlockSegment[] = []
  const linkDefinitions = new Map<string, LinkDefinition>()

  let kind: BlockKind = 'none'
  let buffer: string[] = []
  let fence: FenceState | null = null
  let listSignature: string | null = null

  const flush = (): void => {
    while (buffer.length > 0 && isBlankLine(buffer[buffer.length - 1] ?? '')) {
      buffer.pop()
    }
    if (buffer.length > 0) {
      blocks.push({
        text: buffer.join('\n'),
        skipLinkDefinitions: kind === 'fence' || kind === 'indented-code' || fence !== null,
      })
    }
    buffer = []
    kind = 'none'
    fence = null
    listSignature = null
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''

    // 1. Inside a top-level fenced code block: keep everything until matching closing fence.
    if (kind === 'fence' && fence !== null) {
      buffer.push(line)
      if (isClosingFence(line, fence, false)) {
        flush()
      }
      continue
    }

    // 2. Inside a list: track inner fenced code blocks and loose-list blank lines.
    if (kind === 'list') {
      if (fence !== null) {
        buffer.push(line)
        if (isClosingFence(line, fence, true)) {
          fence = null
        }
        continue
      }

      if (isBlankLine(line)) {
        const nextIdx = nextNonBlankIndex(lines, i + 1)
        if (nextIdx === -1) {
          flush()
          break
        }
        const nextLine = lines[nextIdx] ?? ''
        const nextList = parseListMarker(nextLine)
        const continuesList =
          CONTINUATION_INDENT_RE.test(nextLine) ||
          (nextList !== null && nextList.signature === listSignature)
        if (continuesList) {
          buffer.push(line)
          continue
        }
        flush()
        continue
      }

      const innerFence = CONTINUATION_INDENT_RE.test(line) ? parseOpeningFence(line, true) : null
      if (innerFence !== null) {
        fence = innerFence
        buffer.push(line)
        continue
      }

      // Top-level structural interrupts end the list.
      const topFence = parseOpeningFence(line, false)
      const listMarker = parseListMarker(line)
      if (
        ATX_HEADING_RE.test(line) ||
        THEMATIC_BREAK_RE.test(line) ||
        topFence !== null ||
        BLOCKQUOTE_RE.test(line) ||
        (listMarker !== null && listMarker.signature !== listSignature)
      ) {
        flush()
        i -= 1
        continue
      }

      buffer.push(line)
      continue
    }

    // 3. Inside a blockquote: track inner fences and lazy continuations.
    if (kind === 'blockquote') {
      if (fence !== null) {
        buffer.push(line)
        const inner = BLOCKQUOTE_RE.test(line) ? stripBlockquotePrefix(line) : line
        if (isClosingFence(inner, fence, true)) {
          fence = null
        }
        continue
      }

      if (isBlankLine(line)) {
        flush()
        continue
      }

      if (BLOCKQUOTE_RE.test(line)) {
        const inner = stripBlockquotePrefix(line)
        const innerFence = parseOpeningFence(inner, true)
        if (innerFence !== null) {
          fence = innerFence
        }
        buffer.push(line)
        continue
      }

      if (
        ATX_HEADING_RE.test(line) ||
        THEMATIC_BREAK_RE.test(line) ||
        parseOpeningFence(line, false) !== null ||
        parseListMarker(line)?.canInterruptParagraph
      ) {
        flush()
        i -= 1
        continue
      }

      buffer.push(line)
      continue
    }

    // 4. Inside a GFM table.
    if (kind === 'table') {
      if (
        isBlankLine(line) ||
        ATX_HEADING_RE.test(line) ||
        THEMATIC_BREAK_RE.test(line) ||
        parseOpeningFence(line, false) !== null ||
        BLOCKQUOTE_RE.test(line) ||
        parseListMarker(line) !== null
      ) {
        flush()
        if (!isBlankLine(line)) i -= 1
        continue
      }
      buffer.push(line)
      continue
    }

    // 5. Inside an indented code block.
    if (kind === 'indented-code') {
      if (INDENTED_CODE_RE.test(line)) {
        buffer.push(line)
        continue
      }
      if (isBlankLine(line)) {
        const nextIdx = nextNonBlankIndex(lines, i + 1)
        if (nextIdx !== -1 && INDENTED_CODE_RE.test(lines[nextIdx] ?? '')) {
          buffer.push(line)
          continue
        }
        flush()
        continue
      }
      flush()
      i -= 1
      continue
    }

    // 6. Blank line outside special blocks flushes any active paragraph.
    if (isBlankLine(line)) {
      flush()
      continue
    }

    // 7. Setext heading underline attaches to an active paragraph.
    if (kind === 'paragraph' && SETEXT_UNDERLINE_RE.test(line)) {
      buffer.push(line)
      flush()
      continue
    }

    // 8. Reference-style link definition at block boundary.
    if (kind === 'none') {
      const refMatch = LINK_REF_DEF_RE.exec(line)
      if (refMatch && refMatch[1]) {
        const label = normalizeLinkLabel(refMatch[1])
        if (!linkDefinitions.has(label)) {
          linkDefinitions.set(label, { label, raw: line })
        }
        continue
      }
    }

    // 9. Opening fenced code block (can interrupt a paragraph).
    const openFence = parseOpeningFence(line, false)
    if (openFence !== null) {
      flush()
      kind = 'fence'
      fence = openFence
      buffer.push(line)
      continue
    }

    // 10. ATX heading (single-line block, can interrupt a paragraph).
    if (ATX_HEADING_RE.test(line)) {
      flush()
      blocks.push({ text: line, skipLinkDefinitions: false })
      continue
    }

    // 11. Thematic break (single-line block; Setext `---` already handled above).
    if (THEMATIC_BREAK_RE.test(line)) {
      flush()
      blocks.push({ text: line, skipLinkDefinitions: true })
      continue
    }

    // 12. Blockquote (can interrupt a paragraph).
    if (BLOCKQUOTE_RE.test(line)) {
      flush()
      kind = 'blockquote'
      const innerFence = parseOpeningFence(stripBlockquotePrefix(line), true)
      if (innerFence !== null) {
        fence = innerFence
      }
      buffer.push(line)
      continue
    }

    // 13. GFM table header + delimiter row.
    if (isTableStart(lines, i)) {
      flush()
      kind = 'table'
      buffer.push(line, lines[i + 1] ?? '')
      i += 1
      continue
    }

    // 14. List block.
    const listMarker = parseListMarker(line)
    if (listMarker !== null && (kind === 'none' || listMarker.canInterruptParagraph)) {
      flush()
      kind = 'list'
      listSignature = listMarker.signature
      buffer.push(line)
      continue
    }

    // 15. Indented code block at block boundary.
    if (kind === 'none' && INDENTED_CODE_RE.test(line)) {
      kind = 'indented-code'
      buffer.push(line)
      continue
    }

    // 16. Default: paragraph line.
    if (kind === 'none') {
      kind = 'paragraph'
    }
    buffer.push(line)
  }

  flush()
  return appendMatchingLinkDefinitions(blocks, linkDefinitions)
}
