import type { ReactNode } from 'react'
import type { IntroPath, IntroTarget } from '@local-brain/core'
import { ArrowRight } from 'lucide-react'
import { useIntroPaths } from '../../lib/queries'
import { Badge } from '../badge'
import { Section } from '../section'
import { StrengthMeter } from './strength-meter'

export interface WarmIntroPathsSectionProps {
  target: IntroTarget
  limit?: number
  onOpenPerson: (personId: string) => void
}

function renderPathHeader(
  path: IntroPath,
  targetKind: IntroTarget['kind'],
  onOpenPerson: (personId: string) => void,
): ReactNode {
  if (path.isDirect) {
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge tone="success">Direct</Badge>
        {targetKind === 'organization' ? (
          <button
            type="button"
            onClick={() => onOpenPerson(path.targetPerson.id)}
            className="cursor-pointer truncate text-left text-[13px] font-medium text-foreground underline-offset-2 hover:text-primary hover:underline"
          >
            {path.targetPerson.name}
          </button>
        ) : (
          <span className="text-[13px] font-medium text-foreground">Direct connection</span>
        )}
        {path.targetAffiliation?.title ? (
          <>
            <span aria-hidden className="text-muted-foreground/50">
              ·
            </span>
            <span className="text-xs text-muted-foreground">{path.targetAffiliation.title}</span>
          </>
        ) : null}
        {path.targetAffiliation ? (
          <Badge tone={path.targetAffiliation.isCurrent ? 'accent' : 'neutral'}>
            {path.targetAffiliation.isCurrent ? 'Current' : 'Alumni'}
          </Badge>
        ) : null}
      </div>
    )
  }

  return (
    <div className="flex flex-wrap items-center gap-1 text-[13px]">
      <span className="text-muted-foreground">You</span>
      {path.connectors.map((connector) => (
        <span key={connector.id} className="inline-flex items-center gap-1">
          <ArrowRight aria-hidden className="size-3 shrink-0 text-muted-foreground/60" />
          <button
            type="button"
            onClick={() => onOpenPerson(connector.id)}
            className="cursor-pointer truncate font-medium text-foreground underline-offset-2 hover:text-primary hover:underline"
          >
            {connector.name}
          </button>
        </span>
      ))}
      <ArrowRight aria-hidden className="size-3 shrink-0 text-muted-foreground/60" />
      {targetKind === 'organization' ? (
        <button
          type="button"
          onClick={() => onOpenPerson(path.targetPerson.id)}
          className="cursor-pointer truncate font-medium text-foreground underline-offset-2 hover:text-primary hover:underline"
        >
          {path.targetPerson.name}
        </button>
      ) : (
        <span className="truncate font-medium text-foreground">{path.targetPerson.name}</span>
      )}
      {path.targetAffiliation?.title ? (
        <>
          <span aria-hidden className="text-muted-foreground/50">
            ·
          </span>
          <span className="text-xs text-muted-foreground">{path.targetAffiliation.title}</span>
        </>
      ) : null}
      {path.targetAffiliation ? (
        <Badge tone={path.targetAffiliation.isCurrent ? 'accent' : 'neutral'}>
          {path.targetAffiliation.isCurrent ? 'Current' : 'Alumni'}
        </Badge>
      ) : null}
    </div>
  )
}

/**
 * Ranked direct ties and 2-hop warm-intro paths shared by Person and
 * Organization detail dossiers.
 */
export function WarmIntroPathsSection({
  target,
  limit,
  onOpenPerson,
}: WarmIntroPathsSectionProps): ReactNode {
  const effectiveLimit = limit ?? (target.kind === 'organization' ? 6 : 4)
  const introQuery = useIntroPaths(target, { maxHops: 2, limit: effectiveLimit })
  const title = target.kind === 'organization' ? 'Ways in' : 'Warm intro paths'

  if (introQuery.isError) {
    return (
      <Section title={title}>
        <p role="alert" className="text-xs text-destructive">
          {introQuery.error instanceof Error
            ? introQuery.error.message
            : 'Could not compute warm intro paths.'}
        </p>
      </Section>
    )
  }

  const paths = introQuery.data?.paths ?? []
  if (paths.length === 0) return null

  return (
    <Section title={title}>
      <ul
        aria-label={title}
        className="divide-y divide-border/70 border-y border-border/70"
      >
        {paths.map((path) => (
          <li
            key={path.nodeIds.join('->')}
            className="flex items-start justify-between gap-3 py-3 transition-colors"
          >
            <div className="min-w-0 flex-1">
              {renderPathHeader(path, target.kind, onOpenPerson)}
              {path.hops.length === 1 ? (
                path.hops[0]?.summary ? (
                  <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                    {path.hops[0].summary}
                  </p>
                ) : null
              ) : (
                <ol className="mt-1.5 ml-1 flex flex-col gap-1 border-l border-border/80 pl-2.5">
                  {path.hops.map((hop, index) => (
                    <li
                      key={`${hop.fromPersonId}-${hop.toPersonId}`}
                      className="text-xs leading-relaxed text-muted-foreground"
                    >
                      <span className="font-medium text-foreground/80">
                        {index === 0 ? 'You' : hop.fromName} → {hop.toName}
                      </span>
                      {hop.summary ? <span> · {hop.summary}</span> : null}
                    </li>
                  ))}
                </ol>
              )}
            </div>
            <div className="shrink-0 pt-0.5">
              <StrengthMeter strength={path.strength} showLabel />
            </div>
          </li>
        ))}
      </ul>
    </Section>
  )
}
