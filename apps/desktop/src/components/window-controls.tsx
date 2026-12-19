import type { ReactNode } from 'react'
import { ChevronLeft, ChevronRight, PanelLeft, Settings } from 'lucide-react'
import { routesEqual } from '../routing/route'
import { useRouter } from '../routing/router'

/** A persistent control group so the toggle retains focus across sidebar transitions. */
export function WindowControls({
  collapsed,
  onToggle,
}: {
  collapsed: boolean
  onToggle: () => void
}): ReactNode {
  const { route, navigate, back, forward, canBack, canForward } = useRouter()
  const current = routesEqual(route, { kind: 'settings' })
  return (
    <div role="group" aria-label="Window controls" className="lb-window-controls">
      <button
        type="button"
        onClick={onToggle}
        aria-label={collapsed ? 'Show sidebar' : 'Hide sidebar'}
        aria-expanded={!collapsed}
        title="Toggle sidebar (⌘\)"
      >
        <PanelLeft aria-hidden size={17} />
      </button>
      <button
        type="button"
        onClick={() => navigate({ kind: 'settings' })}
        aria-label="Settings"
        aria-current={current ? 'page' : route.kind === 'settings' ? 'location' : undefined}
        title="Settings"
      >
        <Settings aria-hidden size={17} />
      </button>
      <div role="group" aria-label="History" className="lb-history">
        <button type="button" onClick={back} disabled={!canBack} aria-label="Back" title="Back (⌘[)">
          <ChevronLeft aria-hidden size={17} />
        </button>
        <button type="button" onClick={forward} disabled={!canForward} aria-label="Forward" title="Forward (⌘])">
          <ChevronRight aria-hidden size={17} />
        </button>
      </div>
    </div>
  )
}
