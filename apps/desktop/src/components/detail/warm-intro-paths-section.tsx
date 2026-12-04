import type { ReactNode } from 'react'
import type { IntroPath, IntroTarget } from '@local-brain/core'
import { ArrowRight } from 'lucide-react'
import { useIntroPaths } from '../../lib/queries'
import { metaText } from '../../lib/ui'
import { cn } from '../../lib/utils'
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
            className="cursor-pointer truncate text-left text-sm font-medium text-foreground underline-offset-2 hover:text-primary hover:underline"
          >
            {path.targetPerson.name}
          </button>
        ) : (
          <span className="text-sm font-medium text-foreground">Direct connection</span>
        )}
        {path.targetAffiliation?.title ? (
          <span className="text-xs text-muted-foreground">{path.targetAffiliation.title}</span>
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
    <div className="flex flex-wrap items-center gap-1 text-sm">
      <span className="text-muted-foreground">You</span>
      {path.connectors.map((connector) => (
        <span key={connector.id} className="inline-flex items-center gap-1">
          <ArrowRight aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <button
            type="button"
            onClick={() => onOpenPerson(connector.id)}
            className="cursor-pointer truncate font-medium text-foreground underline-offset-2 hover:text-primary hover:underline"
          >
            {connector.name}
          </button>
        </span>
      ))}
      <ArrowRight aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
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
        <span className="ml-1 text-xs text-muted-foreground">{path.targetAffiliation.title}</span>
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
          <li key={path.nodeIds.join('->')} className="flex items-start justify-between gap-3 py-2.5">
            <div className="min-w-0 flex-1">
              {renderPathHeader(path, target.kind, onOpenPerson)}
              {path.hops.length === 1 ? (
                path.hops[0]?.summary ? (
                  <p className={cn(metaText, 'mt-1')}>{path.hops[0].summary}</p>
                ) : null
              ) : (
                <ol className="mt-1 flex flex-col gap-0.5">
                  {path.hops.map((hop, index) => (
                    <li key={`${hop.fromPersonId}-${hop.toPersonId}`} className={metaText}>
                      <span>
                        {index === 0 ? 'You' : hop.fromName} → {hop.toName}
                      </span>
                      {hop.summary ? (
                        <span className="text-muted-foreground/85">: {hop.summary}</span>
                      ) : null}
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
