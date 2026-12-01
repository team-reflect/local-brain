import type { ReactNode } from 'react'
import { CornerDownLeft, Sparkles, Terminal } from 'lucide-react'
import { keycapClass } from '../../lib/ui'
import { Button } from '../button'
import type { PaletteItem } from './palette-filters'
import { RecordPreviewCard } from './record-preview-card'

/** Right-hand Spotlight preview pane for commands, records, and empty Ask fallback. */
export function SpotlightPreviewPane({
  selectedItem,
  query,
  onAskBrain,
}: {
  selectedItem: PaletteItem | null
  query: string
  onAskBrain: (question: string) => void
}): ReactNode {
  if (!selectedItem) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
        <Sparkles aria-hidden className="size-5 text-muted-foreground/70" />
        <p className="text-xs font-medium text-foreground">Instant Recall</p>
        <p className="text-xs text-muted-foreground">
          {query
            ? 'No matching local records. Press ⌘↵ to ask your brain.'
            : 'Search across people, emails, notes, events, tasks, and projects.'}
        </p>
        {query ? (
          <Button variant="primary" size="sm" onClick={() => onAskBrain(query)} className="mt-2">
            <Sparkles aria-hidden className="size-3.5" />
            <span>Ask Brain</span>
          </Button>
        ) : null}
      </div>
    )
  }

  if (selectedItem.type === 'command') {
    return (
      <div className="flex flex-1 flex-col justify-between p-5">
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Terminal aria-hidden className="size-3.5" />
            <span>Command</span>
          </div>
          <h3 className="text-sm font-semibold text-foreground">{selectedItem.label}</h3>
          {selectedItem.hint ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span>Shortcut</span>
              <kbd className={keycapClass}>{selectedItem.hint}</kbd>
            </div>
          ) : null}
          <p className="text-xs leading-5 text-muted-foreground">
            Type to search people, tasks, emails, notes, events, and projects — or press{' '}
            <kbd className={keycapClass}>Tab</kbd> to filter.
          </p>
        </div>
        <div className="flex items-center justify-end border-t border-border/60 pt-3">
          <Button variant="outline" size="sm" onClick={selectedItem.run}>
            <span>Run</span>
            <CornerDownLeft aria-hidden className="size-3 text-muted-foreground" />
          </Button>
        </div>
      </div>
    )
  }

  return <RecordPreviewCard item={selectedItem} />
}
