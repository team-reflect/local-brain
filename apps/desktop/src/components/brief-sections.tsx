import { useMemo, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, LoaderCircle, RefreshCw } from 'lucide-react'
import type { DailyBriefNote } from '@local-brain/core'
import { sectionLabel } from '../lib/ui'
import { cn } from '../lib/utils'
import { Alert } from './alert'
import { Button } from './button'
import { ChatMarkdown } from './chat/chat-markdown'
import { Loading } from './loading'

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

/**
 * Editorial daily brief renderer: keeps the primary section expanded in clean
 * `.lb-prose` typography and collapses secondary `##` sections into scannable
 * accordions with bullet-count badges.
 */
export function BriefSections({ content }: { content: string }): ReactNode {
  const parsed = useMemo(() => parseDailyBriefSections(content), [content])
  const [openSections, setOpenSections] = useState<ReadonlySet<string>>(() => new Set())

  const toggleSection = (id: string): void => {
    setOpenSections((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  if (parsed.sections.length === 0) {
    return <ChatMarkdown text={parsed.intro || content} className="lb-prose" />
  }

  const [primarySection, ...secondarySections] = parsed.sections

  return (
    <div className="flex flex-col gap-3">
      {parsed.intro ? <ChatMarkdown text={parsed.intro} className="lb-prose" /> : null}

      {primarySection ? (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-2">
            <h3 className="text-[13px] font-semibold tracking-[-0.01em] text-foreground">
              {primarySection.title}
            </h3>
            {primarySection.bulletCount > 0 ? (
              <span className="lb-tabular select-none rounded-full border border-border/75 bg-secondary/75 px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground">
                {primarySection.bulletCount}
              </span>
            ) : null}
          </div>
          <ChatMarkdown text={primarySection.body} className="lb-prose" />
        </div>
      ) : null}

      {secondarySections.length > 0 ? (
        <div className="divide-y divide-border/65 border-t border-border/65 pt-1">
          {secondarySections.map((section) => {
            const expanded = openSections.has(section.id)
            return (
              <div key={section.id} className="py-1">
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => toggleSection(section.id)}
                  className="flex w-full cursor-default select-none items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-foreground/[0.045]"
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    {expanded ? (
                      <ChevronDown aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRight aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <span className="truncate text-[13px] font-medium text-foreground">
                      {section.title}
                    </span>
                  </span>
                  {section.bulletCount > 0 ? (
                    <span
                      className={cn(
                        'lb-tabular shrink-0 rounded-full border px-1.5 py-0.5 font-mono text-[10px] leading-none',
                        expanded
                          ? 'border-primary/25 bg-accent/75 text-accent-foreground'
                          : 'border-border/75 bg-secondary/70 text-muted-foreground',
                      )}
                    >
                      {section.bulletCount}
                    </span>
                  ) : null}
                </button>
                {expanded ? (
                  <div className="px-5 pt-1 pb-2">
                    <ChatMarkdown text={section.body} className="lb-prose" />
                  </div>
                ) : null}
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

/** Props for {@link DailyBriefPanel}. */
export interface DailyBriefPanelProps {
  note: DailyBriefNote | null
  loading: boolean
  generating: boolean
  error: Error | null
  loadError: Error | null
  detectionError?: Error | null
  providersReady: boolean
  settingsLoading: boolean
  onGenerate: () => void
  onRetry: () => void
  onRetryDetection?: () => void
  onConfigure: () => void
}

/** Framed Morning Brief card with subtle `Updated … · Regenerate` header controls. */
export function DailyBriefPanel({
  note,
  loading,
  generating,
  error,
  loadError,
  detectionError = null,
  providersReady,
  settingsLoading,
  onGenerate,
  onRetry,
  onRetryDetection,
  onConfigure,
}: DailyBriefPanelProps): ReactNode {
  const hasBrief = note !== null
  const briefTimestamp = note?.generatedAt ?? note?.updatedAt ?? note?.createdAt ?? null
  const disabled = loading || generating || settingsLoading

  const headerAction = hasBrief ? (
    providersReady ? (
      <Button
        size="sm"
        variant="ghost"
        disabled={disabled}
        onClick={onGenerate}
        className="h-auto px-0 text-[11px] font-medium text-muted-foreground underline-offset-4 hover:bg-transparent hover:text-foreground hover:underline"
      >
        {generating ? <LoaderCircle aria-hidden className="size-3 animate-spin" /> : null}
        {!generating ? <RefreshCw aria-hidden className="size-3" /> : null}
        {generating ? 'Generating' : 'Regenerate'}
      </Button>
    ) : detectionError ? (
      onRetryDetection ? (
        <Button
          size="sm"
          variant="ghost"
          disabled={settingsLoading}
          onClick={onRetryDetection}
          className="h-auto px-0 text-[11px] font-medium text-muted-foreground underline-offset-4 hover:bg-transparent hover:text-foreground hover:underline"
        >
          Retry AI check
        </Button>
      ) : null
    ) : (
      <Button
        size="sm"
        variant="ghost"
        disabled={settingsLoading}
        onClick={onConfigure}
        className="h-auto px-0 text-[11px] font-medium text-muted-foreground underline-offset-4 hover:bg-transparent hover:text-foreground hover:underline"
      >
        Configure AI
      </Button>
    )
  ) : null

  const emptyAction = providersReady ? (
    <Button size="sm" variant="primary" disabled={disabled} onClick={onGenerate}>
      {generating ? <LoaderCircle aria-hidden className="size-3.5 animate-spin" /> : null}
      {generating ? 'Generating' : 'Generate'}
    </Button>
  ) : detectionError ? (
    onRetryDetection ? (
      <Button size="sm" variant="outline" disabled={settingsLoading} onClick={onRetryDetection}>
        Retry AI check
      </Button>
    ) : null
  ) : (
    <Button size="sm" variant="primary" disabled={settingsLoading} onClick={onConfigure}>
      Configure AI
    </Button>
  )

  return (
    <section aria-label="Daily brief" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className={sectionLabel}>Daily brief</h2>
        <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
          {briefTimestamp ? (
            <span className="lb-tabular font-mono text-[10.5px] text-muted-foreground">
              Updated {formatGeneratedAt(briefTimestamp)}
            </span>
          ) : null}
          {briefTimestamp && headerAction ? (
            <span aria-hidden className="text-border">
              ·
            </span>
          ) : null}
          {headerAction}
        </div>
      </div>

      <div
        className={cn(
          'lb-card-elevated rounded-xl px-5 py-4',
          !hasBrief && 'flex min-h-36 flex-col items-center justify-center gap-3 text-center',
        )}
      >
        {loadError ? (
          <Alert variant="error" className="mb-3">
            Could not load the daily brief.
            <Button className="ml-2" size="sm" variant="outline" onClick={onRetry}>
              Retry
            </Button>
          </Alert>
        ) : error ? (
          <Alert variant="error" className="mb-3">
            {error.message}
          </Alert>
        ) : detectionError ? (
          <Alert variant="error" className="mb-3">
            Could not check local AI CLI status.
            {onRetryDetection ? (
              <Button className="ml-2" size="sm" variant="outline" onClick={onRetryDetection}>
                Retry
              </Button>
            ) : null}
          </Alert>
        ) : null}

        {loadError && !hasBrief ? null : generating && !hasBrief ? (
          <div
            role="status"
            aria-label="Generating daily brief"
            className="flex items-center gap-2 text-sm text-muted-foreground"
          >
            <LoaderCircle aria-hidden className="size-4 animate-spin" />
            <span>Generating brief...</span>
          </div>
        ) : loading ? (
          <Loading />
        ) : hasBrief ? (
          <BriefSections content={note.content} />
        ) : (
          <>
            <p className="max-w-md text-sm leading-6 text-muted-foreground">
              Generate a grounded brief from recent email context, interactions, waiting items,
              tasks, and active projects.
            </p>
            {emptyAction}
          </>
        )}
      </div>
    </section>
  )
}

function formatGeneratedAt(value: string): string {
  return new Date(value).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}
