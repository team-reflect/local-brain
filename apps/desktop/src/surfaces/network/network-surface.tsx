import { useEffect, useState, type ReactNode } from 'react'
import type { PeopleSort } from '@local-brain/core'
import { useInspector } from '../../components/inspector-sheet'
import { WorkspaceToolbar } from '../../components/workspace-toolbar'
import { SegmentedTrack } from '../../components/segmented-track'
import { cn } from '../../lib/utils'
import { useRouter } from '../../routing/router'
import { GraphSurface } from '../graph'
import { NetworkDetailDrawer, type NetworkDetailTarget } from './network-detail-drawer'
import { NetworkDirectory } from './network-directory'

const TABS = [
  { key: 'graph', label: 'Graph' },
  { key: 'people', label: 'People' },
  { key: 'organizations', label: 'Organizations' },
] as const

export type NetworkTab = (typeof TABS)[number]['key']

function NetworkSegmentedTabs({
  tab,
  onSelect,
}: {
  tab: NetworkTab
  onSelect: (tab: NetworkTab) => void
}): ReactNode {
  return (
    <SegmentedTrack label="Network" role="navigation">
      {TABS.map((option) => {
        const active = tab === option.key
        return (
          <button
            key={option.key}
            type="button"
            onClick={() => onSelect(option.key)}
            aria-current={active ? 'page' : undefined}
            className={cn(
              'lb-segmented-item px-3 py-1 text-xs font-medium',
              active
                ? 'lb-segmented-item-active'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {option.label}
          </button>
        )
      })}
    </SegmentedTrack>
  )
}

export function NetworkSurface({
  tab,
  detail,
}: {
  tab: NetworkTab
  detail?: NetworkDetailTarget
}): ReactNode {
  const { navigate, back, canBack } = useRouter()
  const { openInspector } = useInspector()
  const [peopleSort, setPeopleSort] = useState<PeopleSort>('strength')
  const [filterText, setFilterText] = useState('')

  useEffect(() => {
    setFilterText('')
  }, [tab])

  return (
    <>
      <div className="flex h-full min-h-0 w-full flex-col gap-4">
        <WorkspaceToolbar
          title="Network"
          controls={
            <NetworkSegmentedTabs
              tab={tab}
              onSelect={(nextTab) => navigate({ kind: 'network', tab: nextTab })}
            />
          }
        />

        {tab === 'graph' ? (
          <div
            className="relative -mx-[var(--gutter)] -my-section h-full min-h-0 flex-1 overflow-hidden"
            data-testid="network-graph-layout"
          >
            <GraphSurface showHeader={false} className="max-w-none" />
          </div>
        ) : (
          <NetworkDirectory
            key={tab}
            showPreview={!detail}
            tab={tab}
            filterText={filterText}
            onFilterTextChange={setFilterText}
            peopleSort={peopleSort}
            onPeopleSortChange={setPeopleSort}
            onInspectPerson={(id) => openInspector({ kind: 'person', id })}
            onInspectOrganization={(id) => openInspector({ kind: 'organization', id })}
          />
        )}
      </div>

      {detail ? (
        <NetworkDetailDrawer
          detail={detail}
          onClose={() => {
            if (canBack) {
              back()
              return
            }
            navigate({
              kind: 'network',
              tab: detail.kind === 'person' ? 'people' : 'organizations',
            })
          }}
        />
      ) : null}
    </>
  )
}
