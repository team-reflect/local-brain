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
    <div className="pb-1.5">
      <button
        type="button"
        onClick={() => void action()}
        className="lb-sidebar-row bg-primary/[0.08] text-accent-foreground hover:bg-primary/[0.14]"
      >
        <Icon className="size-4 justify-self-center" />
        <span className="truncate text-[13px] font-medium">{label}</span>
      </button>
    </div>
  )
}
