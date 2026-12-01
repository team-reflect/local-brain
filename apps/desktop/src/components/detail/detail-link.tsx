import type { ReactNode } from 'react'
import { ExternalLink } from 'lucide-react'
import { normalizeUrl } from '../../lib/record-format'

/** External link anchor with normalized URL scheme (`http:`, `https:`, `mailto:`, `tel:`). */
export function ExternalAnchor({
  href,
  children,
}: {
  href: string
  children: ReactNode
}): ReactNode {
  return (
    <a
      href={normalizeUrl(href)}
      target="_blank"
      rel="noreferrer"
      className="inline-flex min-w-0 items-center gap-1 text-foreground underline-offset-2 hover:underline"
    >
      <span className="truncate">{children}</span>
      <ExternalLink className="size-3 shrink-0 text-muted-foreground" />
    </a>
  )
}

/** Detail field link renderer with dash fallback when unset. */
export function DetailLink({ href }: { href?: string | null }): ReactNode {
  if (!href) return '—'
  return <ExternalAnchor href={href}>{href}</ExternalAnchor>
}
