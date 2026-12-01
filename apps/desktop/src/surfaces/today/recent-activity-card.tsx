import type { ReactNode } from 'react'
import { Calendar, FileText, Mail, MessageSquare, Phone } from 'lucide-react'
import type { Interaction } from '@local-brain/core'
import { Loading } from '../../components/loading'
import { QueryError } from '../../components/query-error'
import { formatRelativeTimestamp } from '../../lib/date-format'
import { sectionLabel } from '../../lib/ui'

export interface RecentActivityCardProps {
  interactions: readonly Interaction[]
  isPending: boolean
  isError: boolean
  hasData: boolean
  error: unknown
  onRetry: () => void
  onOpenInteraction: (id: string) => void
}

function InteractionChannelIcon({ kind }: { kind: string }): ReactNode {
  const normalized = kind.toLowerCase()
  const cls = 'size-3.5 shrink-0 text-muted-foreground'
  if (normalized === 'email' || normalized === 'mail') return <Mail aria-hidden className={cls} />
  if (normalized === 'event' || normalized === 'meeting' || normalized === 'calendar') {
    return <Calendar aria-hidden className={cls} />
  }
  if (normalized === 'call' || normalized === 'phone') return <Phone aria-hidden className={cls} />
  if (normalized === 'note' || normalized === 'document' || normalized === 'memo') {
    return <FileText aria-hidden className={cls} />
  }
  return <MessageSquare aria-hidden className={cls} />
}

/** Recent past interactions card on the Today right-hand action rail. */
export function RecentActivityCard(props: RecentActivityCardProps): ReactNode {
  return (
    <section
      aria-label="Recent activity"
      className="lb-card-elevated flex flex-col gap-2 rounded-xl p-4"
    >
      <h2 className={sectionLabel}>Recent activity</h2>
      {props.isError && !props.hasData ? (
        <QueryError
          title="Could not load recent activity"
          error={props.error}
          onRetry={props.onRetry}
        />
      ) : props.isPending ? (
        <Loading />
      ) : (
        <>
          {props.isError ? (
            <QueryError
              title="Could not refresh recent activity"
              error={props.error}
              onRetry={props.onRetry}
            />
          ) : null}
          {props.interactions.length > 0 ? (
            <ul className="flex flex-col gap-0.5">
              {props.interactions.map((interaction) => (
                <li key={interaction.id}>
                  <button
                    type="button"
                    onClick={() => props.onOpenInteraction(interaction.id)}
                    className="flex w-full cursor-default select-none items-center justify-between gap-2.5 rounded-lg px-1.5 py-1.5 text-left transition-colors hover:bg-foreground/[0.045]"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <InteractionChannelIcon kind={interaction.kind} />
                      <span className="truncate text-[13px] text-foreground">
                        {interaction.title ?? interaction.kind}
                      </span>
                    </span>
                    {interaction.occurredAt ? (
                      <span className="tabular-nums shrink-0 font-mono text-[10.5px] text-muted-foreground">
                        {formatRelativeTimestamp(interaction.occurredAt)}
                      </span>
                    ) : null}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-muted-foreground">No recent activity yet.</p>
          )}
        </>
      )}
    </section>
  )
}
