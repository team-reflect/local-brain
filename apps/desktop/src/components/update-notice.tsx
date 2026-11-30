import type { ReactNode } from 'react'
import { ArrowDownToLine, RotateCw } from 'lucide-react'
import { useUpdate } from '../providers/update-provider'

export function UpdateNotice(): ReactNode {
  const { state, install, restart } = useUpdate()

  if (
    state.phase !== 'available' &&
    state.phase !== 'downloading' &&
    state.phase !== 'ready' &&
    !(state.phase === 'error' && state.during === 'install')
  ) {
    return null
  }

  if (state.phase === 'downloading') {
    return (
      <div role="status" className="select-none px-4 py-1.5 text-xs font-medium text-muted-foreground tabular-nums">
        Downloading update{state.percent !== null ? ` ${state.percent}%` : '...'}
      </div>
    )
  }

  const ready = state.phase === 'ready'
  const Icon = ready ? RotateCw : ArrowDownToLine
  const label = ready
    ? 'Restart to update'
    : state.phase === 'error'
      ? 'Update failed - try again'
      : 'Install update'
  const action = ready ? restart : install

  return (
    <div className="px-2.5 pb-1.5">
      <button
        type="button"
        onClick={() => void action()}
        className="flex h-8 w-full cursor-default select-none items-center gap-2 rounded-md border border-primary/20 bg-primary/[0.08] px-2.5 text-xs font-medium text-primary transition-colors hover:bg-primary/[0.14]"
      >
        <Icon className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate text-left">{label}</span>
      </button>
    </div>
  )
}
