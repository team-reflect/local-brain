import type { ReactNode } from 'react'
import type { ExternalIdentitySummary, RecordProvenanceSummary } from '@local-brain/core'
import { trimIsoDate } from '../../lib/date-format'
import { compactText } from '../../lib/record-format'
import { metaText } from '../../lib/ui'
import { ExternalAnchor } from './detail-link'
import { DetailRows, type DetailRow } from './detail-rows'
import { MetadataDetails } from './metadata-details'

/** Provenance and external-identity trail section for detail dossiers. */
export function SourceTrailSection({
  identities,
  provenance,
}: {
  identities?: ExternalIdentitySummary[] | undefined
  provenance?: RecordProvenanceSummary[] | undefined
}): ReactNode {
  const rows: DetailRow[] = [
    ...(provenance ?? []).map((item) => ({
      id: `provenance:${item.id}`,
      title:
        compactText([item.provenanceKind, item.sourceName ?? item.sourceSlug], ' from ') ??
        item.provenanceKind,
      subtitle: compactText([item.externalKind, item.externalId], ' '),
      meta: trimIsoDate(item.importedAt) ?? trimIsoDate(item.createdAt),
      body: (
        <div className="flex flex-col gap-1">
          {item.originalUrl ? (
            <ExternalAnchor href={item.originalUrl}>{item.originalUrl}</ExternalAnchor>
          ) : null}
          {item.externalUrl ? (
            <ExternalAnchor href={item.externalUrl}>{item.externalUrl}</ExternalAnchor>
          ) : null}
          {item.originalPath ? <span className={metaText}>{item.originalPath}</span> : null}
          {item.model ? <span className={metaText}>{item.model}</span> : null}
          {item.promptFingerprint ? (
            <span className={metaText}>Prompt {item.promptFingerprint}</span>
          ) : null}
          {item.metadataJson ? (
            <MetadataDetails summary="Metadata" content={item.metadataJson} />
          ) : null}
        </div>
      ),
    })),
    ...(identities ?? []).map((identity) => ({
      id: `identity:${identity.id}`,
      title:
        compactText([identity.kind, identity.sourceName ?? identity.sourceSlug], ' from ') ??
        identity.kind,
      subtitle: identity.externalId,
      meta: trimIsoDate(identity.createdAt),
      body: (
        <div className="flex flex-col gap-1">
          {identity.url ? <ExternalAnchor href={identity.url}>{identity.url}</ExternalAnchor> : null}
          {identity.metadataJson ? (
            <MetadataDetails summary="Metadata" content={identity.metadataJson} />
          ) : null}
        </div>
      ),
    })),
  ]
  return <DetailRows title="Sources" rows={rows} />
}
