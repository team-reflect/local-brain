import type { ReactNode } from 'react'
import type { IntroPathResult, IntroTarget } from '@local-brain/core'
import { ArrowRight, Route as RouteIcon, X } from 'lucide-react'
import { Badge } from '../../components/badge'
import { StrengthMeter } from '../../components/detail/strength-meter'
import { cn } from '../../lib/utils'

export interface GraphIntroCardProps {
  target: IntroTarget
  targetLabel: string
  selfId?: string | null
  result: IntroPathResult | undefined
  isLoading: boolean
  isError: boolean
  selectedPathIndex: number
  onSelectPath: (index: number) => void
  onOpenPerson: (personId: string) => void
  onClear: () => void
}

/** Floating glass card over the graph canvas listing ranked warm-intro paths to the chosen target. */
export function GraphIntroCard({
  target,
  targetLabel,
  selfId,
  result,
  isLoading,
  isError,
  selectedPathIndex,
  onSelectPath,
  onOpenPerson,
  onClear,
}: GraphIntroCardProps): ReactNode {
  const paths = result?.paths ?? []
  const missingSelf = selfId === null && result?.selfId === null

  return (
    <aside
      aria-label="Warm intro paths"
      data-testid="graph-intro-card"
      className="lb-glass-popover absolute right-5 top-[70px] z-10 flex max-h-[calc(100%-9rem)] w-[21rem] max-w-[calc(100%-1.5rem)] flex-col overflow-hidden rounded-xl"
    >
      <div className="flex items-start justify-between gap-2 border-b border-border/70 px-3.5 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <RouteIcon aria-hidden className="size-3.5 shrink-0 text-primary" />
            <span className="select-none text-[11px] font-medium text-muted-foreground">
              Warm intro
            </span>
            <Badge tone="neutral">{target.kind === 'organization' ? 'Organization' : 'Person'}</Badge>
            {paths.length > 0 ? (
              <span className="ml-auto font-mono text-[10px] text-muted-foreground tabular-nums">
                {paths.length} {paths.length === 1 ? 'path' : 'paths'}
              </span>
            ) : null}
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
            {missingSelf
              ? 'Set your self profile to trace warm intro paths.'
              : 'No warm intro paths found within 2 hops.'}
          </p>
        ) : (
          <ul className="flex flex-col gap-1">
            {paths.map((path, index) => {
              const active = index === selectedPathIndex
              return (
                <li
                  key={path.nodeIds.join('->')}
                  className={cn(
                    'relative flex flex-col gap-1.5 rounded-lg border px-2.5 py-2 text-left transition-colors',
                    active
                      ? 'border-primary/40 bg-accent/55 shadow-[inset_2px_0_0_hsl(var(--primary))]'
                      : 'border-transparent hover:bg-foreground/[0.04]',
                  )}
                >
                  <button
                    type="button"
                    aria-pressed={active}
                    aria-label={`Highlight intro path ${index + 1} on graph`}
                    title={active ? 'Highlighted on graph' : 'Highlight path on graph'}
                    onClick={() => onSelectPath(index)}
                    className="absolute inset-0 cursor-pointer rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                  <div className="pointer-events-none relative flex items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1 text-xs font-medium text-foreground">
                      <span className="text-muted-foreground">You</span>
                      {path.connectors.map((connector) => (
                        <span key={connector.id} className="inline-flex items-center gap-1">
                          <ArrowRight aria-hidden className="size-3 shrink-0 text-muted-foreground/60" />
                          <button
                            type="button"
                            onClick={() => onOpenPerson(connector.id)}
                            className="pointer-events-auto relative z-10 cursor-pointer truncate text-foreground underline-offset-2 hover:text-primary hover:underline"
                          >
                            {connector.name}
                          </button>
                        </span>
                      ))}
                      <ArrowRight aria-hidden className="size-3 shrink-0 text-muted-foreground/60" />
                      <button
                        type="button"
                        onClick={() => onOpenPerson(path.targetPerson.id)}
                        className="pointer-events-auto relative z-10 cursor-pointer truncate text-foreground underline-offset-2 hover:text-primary hover:underline"
                      >
                        {path.targetPerson.name}
                      </button>
                    </div>
                    <StrengthMeter strength={path.strength} showLabel className="shrink-0 pt-0.5" />
                  </div>

                  {path.targetAffiliation ? (
                    <div className="pointer-events-none relative flex flex-wrap items-center gap-1.5">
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

                  {path.hops.length === 1 ? (
                    path.hops[0]?.summary ? (
                      <p className="pointer-events-none relative text-[11px] leading-snug text-muted-foreground">
                        {path.hops[0].summary}
                      </p>
                    ) : null
                  ) : (
                    <ol className="pointer-events-none relative ml-0.5 flex flex-col gap-0.5 border-l border-border/80 pl-2">
                      {path.hops.map((hop, hopIndex) => (
                        <li
                          key={`${hop.fromPersonId}-${hop.toPersonId}`}
                          className="text-[11px] leading-snug text-muted-foreground"
                        >
                          <span className="font-medium text-foreground/75">
                            {hopIndex === 0 ? 'You' : hop.fromName.split(' ')[0]} →{' '}
                            {hop.toName.split(' ')[0]}
                          </span>
                          {hop.summary ? <span> · {hop.summary}</span> : null}
                        </li>
                      ))}
                    </ol>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </aside>
  )
}
