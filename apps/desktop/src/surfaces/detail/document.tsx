import type { ReactNode } from 'react'
import { sanitizeSnippet, type Citation } from '@local-brain/core'
import { CitationList } from '../../components/citation-list'
import { DetailLink, DossierTasksSection } from '../../components/detail'
import { CopyChip, DetailFields } from '../../components/detail-fields'
import { DetailPage } from '../../components/detail-page'
import { openLinkedRecord, useInspector } from '../../components/inspector-sheet'
import { LinkedRecords } from '../../components/linked-records'
import { PageHead } from '../../components/page-head'
import { Section } from '../../components/section'
import { filterPastLinkedInteractions, formatBodyProse } from '../../lib/record-format'
import {
  useDocument,
  useDocumentLinks,
  useEvidenceFromDocument,
  useRemoveEvidenceRef,
  useUnlinkFrom,
} from '../../lib/queries'
import { useRouter } from '../../routing/router'

export function DocumentDetail({ id }: { id: string }): ReactNode {
  const { navigate } = useRouter()
  const { openInspector } = useInspector()
  const document = useDocument(id)
  const links = useDocumentLinks(id)
  const evidence = useEvidenceFromDocument(id)
  const onUnlink = useUnlinkFrom({ kind: 'document', id })
  const removeEvidence = useRemoveEvidenceRef()

  // Reuse the citation list to show what this document has been cited as evidence for.
  const citedFor: Citation[] = (evidence.data ?? []).map((row) => ({
    id: row.id,
    note: row.note,
    quote: row.quote,
    sourceType: row.subjectType,
    sourceId: row.subjectId,
    sourceTitle: row.claim,
  }))

  return (
    <DetailPage query={document} notFoundTitle="Document not found">
      {(d) => {
        const cleanSummary = d.summary ? sanitizeSnippet(d.summary) : null
        const cleanBody = formatBodyProse(d.bodyText)
        const pastInteractions = links.data
          ? filterPastLinkedInteractions(links.data.interactions)
          : []
        const sourceValue = d.originalUrl ? (
          <DetailLink href={d.originalUrl} />
        ) : d.originalPath ? (
          <CopyChip value={d.originalPath} />
        ) : null

        return (
          <>
            <PageHead eyebrow={d.kind ?? 'Document'} title={d.title ?? 'Untitled document'} />
            <DetailFields
              hideEmpty
              fields={[
                { label: 'Kind', value: d.kind },
                {
                  label: 'Authored',
                  value: d.authoredAt ? (
                    <span className="tabular-nums font-mono text-xs">
                      {d.authoredAt.slice(0, 10)}
                    </span>
                  ) : null,
                },
                { label: 'Source', value: sourceValue },
              ]}
            />
            {cleanSummary ? (
              <p className="lb-prose text-sm leading-relaxed text-muted-foreground">
                {cleanSummary}
              </p>
            ) : null}
            {cleanBody ? (
              <Section title="Body">
                <div className="lb-prose whitespace-pre-wrap text-sm leading-relaxed text-foreground">
                  {cleanBody}
                </div>
              </Section>
            ) : null}
            {links.data ? (
              <>
                <DossierTasksSection
                  key={id}
                  tasks={links.data.tasks}
                  onUnlink={onUnlink}
                  onOpenTask={(task) => openInspector({ kind: 'task', id: task.id })}
                />
                <LinkedRecords
                  title="People"
                  records={links.data.people}
                  onUnlink={onUnlink}
                  onOpenRecord={(record) => openLinkedRecord(record, openInspector, navigate)}
                />
                <LinkedRecords
                  title="Projects"
                  records={links.data.projects}
                  onUnlink={onUnlink}
                  onOpenRecord={(record) => openLinkedRecord(record, openInspector, navigate)}
                />
                <LinkedRecords
                  title="Recent interactions"
                  records={pastInteractions}
                  onUnlink={onUnlink}
                  onOpenRecord={(record) => openLinkedRecord(record, openInspector, navigate)}
                />
                <LinkedRecords
                  title="Assets"
                  records={links.data.assets}
                  onUnlink={onUnlink}
                  onOpenRecord={(record) => openLinkedRecord(record, openInspector, navigate)}
                />
              </>
            ) : null}
            <CitationList
              title="Cited as evidence for"
              citations={citedFor}
              onRemove={(citation) => removeEvidence.mutate(citation.id)}
            />
          </>
        )
      }}
    </DetailPage>
  )
}
