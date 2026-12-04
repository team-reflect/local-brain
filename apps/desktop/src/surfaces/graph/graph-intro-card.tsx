import type { ReactNode } from 'react'
import type { IntroPath, IntroPathResult, IntroTarget } from '@local-brain/core'
import { ArrowRight, Route as RouteIcon, X } from 'lucide-react'
import { Badge } from '../../components/badge'
import { StrengthMeter } from '../../components/detail/strength-meter'
import { metaText } from '../../lib/ui'
import { cn } from '../../lib/utils'

export interface GraphIntroCardProps {
  target: IntroTarget
  targetLabel: string
  result: IntroPathResult | undefined
  isLoading: boolean
  isError: boolean
  selectedPathIndex: number
  onSelectPath: (index: number) => void
  onOpenPerson: (personId: string) => void
  onClear: () => void
}

function summarizeHopEvidence(path: IntroPath): string {
  const parts = path.hops
    .map((hop) => hop.summary.trim())
    .filter((summary) => summary.length > 0)
  return parts.join(' · ')
}

/** Floating glass card over the graph canvas listing ranked warm-intro paths to the chosen target. */
export function GraphIntroCard({
  target,
  targetLabel,
  result,
  isLoading,
  isError,
  selectedPathIndex,
  onSelectPath,
  onOpenPerson,
  onClear,
}: GraphIntroCardProps): ReactNode {
  const paths = result?.paths ?? []

  return (
    <aside
      aria-label="Warm intro paths"
      data-testid="graph-intro-card"
      className="lb-glass-popover absolute right-3 top-3 z-20 flex max-h-[calc(100%-6rem)] w-80 max-w-[calc(100%-1.5rem)] flex-col overflow-hidden rounded-xl"
    >
      <div className="flex items-start justify-between gap-2 border-b border-border/70 px-3 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <RouteIcon aria-hidden className="size-3.5 shrink-0 text-primary" />
            <span className="select-none text-[11px] font-medium text-muted-foreground">
              Warm intro
            </span>
            <Badge tone="neutral">{target.kind === 'organization' ? 'Organization' : 'Person'}</Badge>
          </div>
          <p className="mt-0.5 truncate text-sm font-semibold tracking-tight text-foreground">
            {result?.target.name ?? targetLabel}
          </p>
        </div>
        <button
          type="button"
          onClick={onClear}
          aria-label="Clear intro path"
          title="Clear intro path"
          className="-mr-1 -mt-0.5 inline-flex size-6 shrink-0 cursor-default select-none items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
        >
          <X aria-hidden className="size-3.5" />
        </button>
      </div>

      <div className="flex flex-col overflow-y-auto p-1.5">
        {isLoading ? (
          <p className="px-2 py-3 text-xs text-muted-foreground">Finding intro paths…</p>
        ) : isError ? (
          <p className="px-2 py-3 text-xs text-destructive">Could not compute intro paths.</p>
        ) : paths.length === 0 ? (
          <p className="px-2 py-3 text-xs text-muted-foreground">
            No warm intro paths found within 2 hops.
          </p>
        ) : (
          <ul className="flex flex-col gap-1">
            {paths.map((path, index) => {
              const active = index === selectedPathIndex
              const evidence = summarizeHopEvidence(path)
              return (
                <li key={path.nodeIds.join('->')}>
                  <div
                    role="button"
                    tabIndex={0}
                    aria-pressed={active}
                    onClick={() => onSelectPath(index)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        onSelectPath(index)
                      }
                    }}
                    className={cn(
                      'flex flex-col gap-1 rounded-lg border px-2.5 py-2 text-left transition-colors',
                      active
                        ? 'border-primary/35 bg-accent/55'
                        : 'border-transparent hover:bg-foreground/[0.04]',
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-1 text-xs font-medium text-foreground">
                        <span className="text-muted-foreground">You</span>
                        {path.connectors.map((connector) => (
                          <span key={connector.id} className="inline-flex items-center gap-1">
                            <ArrowRight aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation()
                                onOpenPerson(connector.id)
                              }}
                              className="cursor-pointer truncate text-foreground underline-offset-2 hover:text-primary hover:underline"
                            >
                              {connector.name}
                            </button>
                          </span>
                        ))}
                        <ArrowRight aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                        <button
                          type="button"
                          onClick={(event) => {
                            event.stopPropagation()
                            onOpenPerson(path.targetPerson.id)
                          }}
                          className="cursor-pointer truncate text-foreground underline-offset-2 hover:text-primary hover:underline"
                        >
                          {path.targetPerson.name}
                        </button>
                      </div>
                      <StrengthMeter strength={path.strength} className="shrink-0" />
                    </div>

                    {path.targetAffiliation ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {path.targetAffiliation.title ? (
                          <span className="truncate text-[11px] text-muted-foreground">
                            {path.targetAffiliation.title}
                          </span>
                        ) : null}
                        <Badge tone={path.targetAffiliation.isCurrent ? 'accent' : 'neutral'}>
                          {path.targetAffiliation.isCurrent ? 'Current' : 'Alumni'}
                        </Badge>
                      </div>
                    ) : null}

                    {evidence ? (
                      <p className={cn(metaText, 'line-clamp-2 text-[10px] leading-snug')}>
                        {evidence}
                      </p>
                    ) : null}
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </aside>
  )
}
