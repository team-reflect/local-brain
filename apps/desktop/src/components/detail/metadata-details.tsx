import type { ReactNode } from 'react'

/** Collapsed raw metadata, such as provenance or enrichment JSON. */
export function MetadataDetails({
  summary,
  content,
}: {
  summary: string
  content: string
}): ReactNode {
  return (
    <details className="text-sm">
      <summary className="cursor-default text-muted-foreground">{summary}</summary>
      <pre className="mt-2 max-h-40 overflow-auto rounded-md bg-secondary p-2 font-mono text-[11px] leading-4 text-muted-foreground">
        {content}
      </pre>
    </details>
  )
}
