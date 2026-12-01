/** A parsed `##` section of a daily brief markdown note. */
export interface BriefSection {
  id: string
  title: string
  body: string
  bulletCount: number
}

/** Structured representation of a daily brief after title stripping & cleanup. */
export interface ParsedBrief {
  intro: string
  sections: BriefSection[]
}

const REDUNDANT_BRIEF_TITLE =
  /^(?:#\s+|(?:\*\*|__))?daily\s+brief\b[^\n]*(?:\*\*|__)?\s*$/i

/**
 * Strip redundant `# Daily Brief — ...` titles and tighten awkwardly padded
 * inline metadata (e.g. `(  due 2026-11-30  )` -> `(\`due 2026-11-30\`)`) before
 * rendering inside `.lb-prose`.
 */
export function cleanBriefMarkdown(raw: string): string {
  const lines = raw.replace(/\r\n/g, '\n').split('\n')

  while (lines.length > 0 && (lines[0]?.trim() ?? '') === '') {
    lines.shift()
  }
  if (lines.length > 0 && REDUNDANT_BRIEF_TITLE.test((lines[0] ?? '').trim())) {
    lines.shift()
    while (lines.length > 0 && (lines[0]?.trim() ?? '') === '') {
      lines.shift()
    }
  }

  let inFence = false
  const cleaned = lines.map((line) => {
    const trimmed = line.trim()
    if (trimmed.startsWith('```')) {
      inFence = !inFence
      return line
    }
    if (inFence) return line

    return line
      .replace(/\(\s+/g, '(')
      .replace(/\s+\)/g, ')')
      .replace(/`\s+([^`\n]+?)\s+`/g, '`$1`')
      .replace(
        /\(((?:due|overdue|scheduled|waiting|updated|priority)\s+[^()\n`]{2,32})\)/gi,
        '(`$1`)',
      )
  })

  return cleaned.join('\n').trim()
}

/** Parse a daily brief into an optional intro plus `##` sections with bullet counts. */
export function parseDailyBriefSections(markdown: string): ParsedBrief {
  const cleaned = cleanBriefMarkdown(markdown)
  if (!cleaned) return { intro: '', sections: [] }

  const lines = cleaned.split('\n')
  const introLines: string[] = []
  const sections: Array<{ title: string; lines: string[] }> = []
  let inFence = false

  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      inFence = !inFence
    }

    const headingMatch = !inFence ? /^##\s+(.+?)\s*$/.exec(line) : null
    if (headingMatch?.[1]) {
      sections.push({ title: headingMatch[1].trim(), lines: [] })
      continue
    }

    const current = sections[sections.length - 1]
    if (current) {
      current.lines.push(line)
    } else {
      introLines.push(line)
    }
  }

  return {
    intro: introLines.join('\n').trim(),
    sections: sections.map((section, index) => {
      const body = section.lines.join('\n').trim()
      return {
        id: `brief-section-${index}-${section.title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
        title: section.title,
        body,
        bulletCount: countMarkdownBullets(body),
      }
    }),
  }
}

function countMarkdownBullets(body: string): number {
  let count = 0
  let inFence = false
  for (const line of body.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    if (/^(?:[-*+]|\d+\.)\s+/.test(trimmed)) {
      count += 1
    }
  }
  return count
}
