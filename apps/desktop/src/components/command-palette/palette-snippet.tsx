import type { ReactNode } from 'react'
import { cn } from '../../lib/utils'

/** Render a sanitized search snippet with `[bracketed]` match highlights. */
export function PaletteSnippet({ text }: { text: string }): ReactNode {
  return (
    <span className="mt-0.5 block truncate text-xs text-muted-foreground">
      {text.split(/(\[[^\]]+\])/g).map((part, index) => {
        const highlighted = part.startsWith('[') && part.endsWith(']')
        return (
          <span
            key={`${part}:${index}`}
            className={cn(highlighted && 'rounded-sm bg-accent px-0.5 text-foreground')}
          >
            {highlighted ? part.slice(1, -1) : part}
          </span>
        )
      })}
    </span>
  )
}
