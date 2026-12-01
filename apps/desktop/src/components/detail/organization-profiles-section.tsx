import type { ReactNode } from 'react'
import type { OrganizationProfile } from '@local-brain/core'
import { trimIsoDate } from '../../lib/date-format'
import { jsonItems } from '../../lib/record-format'
import { metaText, sectionLabel } from '../../lib/ui'
import { cn } from '../../lib/utils'
import { Badge } from '../badge'
import { Section } from '../section'
import { ExternalAnchor } from './detail-link'

function JsonList({ value }: { value: string | null }): ReactNode {
  const items = jsonItems(value)
  if (items.length === 0) return null
  return (
    <ul className="flex flex-col gap-1">
      {items.map((item, index) => (
        <li key={`${item}:${index}`} className="text-sm leading-5 text-foreground">
          {item}
        </li>
      ))}
    </ul>
  )
}

function LabeledBlock({ label, children }: { label: string; children: ReactNode }): ReactNode {
  return (
    <div>
      <p className={sectionLabel}>{label}</p>
      <div className="mt-1">{children}</div>
    </div>
  )
}

function MetadataDetails({ summary, content }: { summary: string; content: string }): ReactNode {
  return (
    <details className="text-sm">
      <summary className="cursor-default text-muted-foreground">{summary}</summary>
      <pre className="mt-2 max-h-40 overflow-auto rounded-md bg-secondary p-2 font-mono text-[11px] leading-4 text-muted-foreground">
        {content}
      </pre>
    </details>
  )
}

/** Research profile section for Organization dossiers. */
export function OrganizationProfilesSection({
  profiles,
}: {
  profiles?: OrganizationProfile[] | undefined
}): ReactNode {
  const latest = profiles?.[0]
  if (!profiles || !latest) return null
  const older = profiles.slice(1)
  const sourceUrls = jsonItems(latest.sourceUrlsJson)
  return (
    <Section title="Research profile">
      <div className="flex flex-col gap-3 border-y border-border/70 py-2">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="truncate text-sm text-foreground">
              {latest.canonicalName ?? latest.oneLineDescription ?? 'Organization profile'}
            </p>
            <div className="mt-1 flex flex-wrap gap-1.5">
              {latest.category ? <Badge>{latest.category}</Badge> : null}
              {latest.model ? <span className={metaText}>{latest.model}</span> : null}
              {older.length > 0 ? <span className={metaText}>{older.length} older</span> : null}
            </div>
          </div>
          {latest.researchedAt ? (
            <div className={cn('shrink-0 pt-0.5', metaText)}>{trimIsoDate(latest.researchedAt)}</div>
          ) : null}
        </div>
        {latest.oneLineDescription ? (
          <p className="text-sm leading-5 text-foreground">{latest.oneLineDescription}</p>
        ) : null}
        {latest.whyItMatters ? (
          <LabeledBlock label="Why it matters">
            <p className="text-sm leading-5 text-foreground">{latest.whyItMatters}</p>
          </LabeledBlock>
        ) : null}
        {latest.website ? (
          <LabeledBlock label="Website">
            <div className="text-sm">
              <ExternalAnchor href={latest.website}>{latest.website}</ExternalAnchor>
            </div>
          </LabeledBlock>
        ) : null}
        {latest.offeringsJson ? (
          <LabeledBlock label="Offerings">
            <JsonList value={latest.offeringsJson} />
          </LabeledBlock>
        ) : null}
        {latest.notablePeopleJson ? (
          <LabeledBlock label="Notable people">
            <JsonList value={latest.notablePeopleJson} />
          </LabeledBlock>
        ) : null}
        {latest.suggestedTagsJson ? (
          <LabeledBlock label="Suggested tags">
            <div className="flex flex-wrap gap-1.5">
              {jsonItems(latest.suggestedTagsJson).map((tag, index) => (
                <Badge key={`${tag}:${index}`}>{tag}</Badge>
              ))}
            </div>
          </LabeledBlock>
        ) : null}
        {latest.reviewFlagsJson ? (
          <LabeledBlock label="Review flags">
            <JsonList value={latest.reviewFlagsJson} />
          </LabeledBlock>
        ) : null}
        {sourceUrls.length > 0 ? (
          <LabeledBlock label="Sources">
            <ul className="flex flex-col gap-1 text-sm">
              {sourceUrls.map((url, index) => (
                <li key={`${url}:${index}`}>
                  <ExternalAnchor href={url}>{url}</ExternalAnchor>
                </li>
              ))}
            </ul>
          </LabeledBlock>
        ) : null}
        {latest.promptFingerprint ? (
          <p className={metaText}>Prompt {latest.promptFingerprint}</p>
        ) : null}
        <div className="flex flex-wrap gap-x-3 gap-y-1">
          <span className={metaText}>Profile created {trimIsoDate(latest.createdAt)}</span>
          <span className={metaText}>Updated {trimIsoDate(latest.updatedAt)}</span>
        </div>
        {older.length > 0 ? (
          <LabeledBlock label="Older profiles">
            <ul className="divide-y divide-border/70 border-y border-border/70">
              {older.map((profile) => (
                <li key={profile.id} className="flex items-center justify-between gap-3 py-2">
                  <span className="min-w-0 truncate text-sm text-foreground">
                    {profile.canonicalName ?? profile.oneLineDescription ?? 'Organization profile'}
                  </span>
                  <span className={cn('shrink-0', metaText)}>
                    {trimIsoDate(profile.researchedAt) ?? trimIsoDate(profile.createdAt)}
                  </span>
                </li>
              ))}
            </ul>
          </LabeledBlock>
        ) : null}
        {latest.rawEnrichmentJson ? (
          <MetadataDetails summary="Raw enrichment" content={latest.rawEnrichmentJson} />
        ) : null}
      </div>
    </Section>
  )
}
