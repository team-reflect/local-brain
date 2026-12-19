import { createContext, useContext, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Plus } from 'lucide-react'

/** The shell keeps search between the route's heading and its primary action. */
export const ToolbarSlots = createContext<{
  heading: HTMLDivElement | null
  actions: HTMLDivElement | null
} | null>(null)

/** Keep local state and handlers in the surface while its toolbar stays above scrolling content. */
export function WorkspaceToolbar({
  title,
  leading,
  subtitle,
  controls,
  actions,
  onAdd,
  addLabel = 'New task',
}: {
  title: string
  leading?: ReactNode
  subtitle?: ReactNode
  controls?: ReactNode
  actions?: ReactNode
  onAdd?: () => void
  addLabel?: string
}): ReactNode {
  const slots = useContext(ToolbarSlots)
  const heading = (
    <div className="pointer-events-none flex min-w-0 flex-1 items-center gap-2.5">
      {leading}
      <div className="min-w-0">
        <h1 className="truncate text-xl font-semibold tracking-tight">{title}</h1>
        {subtitle ? <div className="lb-toolbar-subtitle truncate text-xs">{subtitle}</div> : null}
      </div>
    </div>
  )
  const trailing = (
    <>
      {controls}
      {onAdd ? (
        <button type="button" title={addLabel} aria-label={addLabel} onClick={onAdd} className="lb-toolbar-action">
          <Plus aria-hidden size={20} />
        </button>
      ) : actions}
    </>
  )

  if (!slots) {
    return (
      <header className="flex items-center gap-2.5">
        {heading}
        {trailing}
      </header>
    )
  }
  return (
    <>
      {slots.heading && createPortal(heading, slots.heading)}
      {slots.actions && createPortal(trailing, slots.actions)}
    </>
  )
}
