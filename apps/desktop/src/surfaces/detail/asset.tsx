import type { ReactNode } from 'react'
import { DetailFields } from '../../components/detail-fields'
import { DetailPage } from '../../components/detail-page'
import { openLinkedRecord, useInspector } from '../../components/inspector-sheet'
import { LinkedRecords } from '../../components/linked-records'
import { PageHead } from '../../components/page-head'
import { useAssetDetail, useUnlinkFrom } from '../../lib/queries'
import { formatByteSize } from '../../lib/record-format'
import { useRouter } from '../../routing/router'

export function AssetDetail({ id }: { id: string }): ReactNode {
  const { navigate } = useRouter()
  const { openInspector } = useInspector()
  const detail = useAssetDetail(id)
  const onUnlink = useUnlinkFrom({ kind: 'asset', id })

  return (
    <DetailPage query={detail} notFoundTitle="Asset not found">
      {({ asset, text, linkedRecords }) => (
        <>
          <PageHead eyebrow="Asset" title={asset.originalFilename ?? asset.storagePath} />
          <DetailFields
            hideEmpty
            fields={[
              { label: 'Kind', value: asset.kind },
              { label: 'MIME type', value: asset.mimeType },
              { label: 'Size', value: formatByteSize(asset.byteSize) },
              { label: 'Storage path', value: asset.storagePath },
              { label: 'Original URL', value: asset.originalUrl },
              { label: 'Text source', value: text?.textSource },
              { label: 'Text length', value: text ? text.textLength.toLocaleString() : null },
            ]}
          />
          <LinkedRecords
            title="Linked records"
            records={linkedRecords}
            onUnlink={onUnlink}
            onOpenRecord={(record) => openLinkedRecord(record, openInspector, navigate)}
          />
        </>
      )}
    </DetailPage>
  )
}
