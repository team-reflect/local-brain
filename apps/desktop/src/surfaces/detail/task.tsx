import type { ReactNode } from 'react'
import type { LinkedRecord } from '@local-brain/core'
import { DetailPage } from '../../components/detail-page'
import { toInspectorKind, useInspector } from '../../components/inspector-sheet'
import { LinkedRecords } from '../../components/linked-records'
import { useTask, useTaskLinks, useUnlinkFrom } from '../../lib/queries'
import { TaskInlineEditor } from './task-inline-editor'

/** Task detail view: single inline-editable title, compact property pill bar, notes, and evidence links. */
export function TaskDetail({ id }: { id: string }): ReactNode {
  const task = useTask(id)
  const links = useTaskLinks(id)
  const onUnlink = useUnlinkFrom({ kind: 'task', id })
  const inspector = useInspector()

  const onOpenLinkedRecord =
    inspector.target !== null
      ? (record: LinkedRecord): void => {
          const kind = toInspectorKind(record.kind)
          if (kind) inspector.openInspector({ kind, id: record.id })
        }
      : undefined

  return (
    <DetailPage query={task} notFoundTitle="Task not found">
      {(t) => (
        <>
          <TaskInlineEditor
            key={`${t.databaseIdentity.databasePath}:${t.databaseIdentity.generation}:${t.id}`}
            task={t}
          />
          {links.data ? (
            <div className="flex flex-col gap-5 border-t border-border/70 pt-4">
              {links.data.assignees.length > 0 ? (
                <LinkedRecords
                  title="Assigned to"
                  records={links.data.assignees}
                  onUnlink={onUnlink}
                  {...(onOpenLinkedRecord ? { onOpenRecord: onOpenLinkedRecord } : {})}
                />
              ) : null}
              <LinkedRecords
                title="People"
                records={links.data.people.filter((p) => p.subtitle !== 'assignee')}
                onUnlink={onUnlink}
                {...(onOpenLinkedRecord ? { onOpenRecord: onOpenLinkedRecord } : {})}
              />
              <LinkedRecords
                title="Project"
                records={links.data.projects}
                onUnlink={onUnlink}
                {...(onOpenLinkedRecord ? { onOpenRecord: onOpenLinkedRecord } : {})}
              />
              <LinkedRecords
                title="Documents"
                records={links.data.documents}
                onUnlink={onUnlink}
                {...(onOpenLinkedRecord ? { onOpenRecord: onOpenLinkedRecord } : {})}
              />
              <LinkedRecords
                title="Interactions"
                records={links.data.interactions}
                onUnlink={onUnlink}
                {...(onOpenLinkedRecord ? { onOpenRecord: onOpenLinkedRecord } : {})}
              />
            </div>
          ) : null}
        </>
      )}
    </DetailPage>
  )
}
