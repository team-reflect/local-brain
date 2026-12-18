import type { ReactNode } from 'react'
import { Calendar, FileText, Mail, MessageSquare, Phone } from 'lucide-react'
import type { Interaction } from '@local-brain/core'
import { InitialsAvatar } from '../../components/detail-fields'
import { useActivityParticipants } from '../../lib/queries'
import { Loading } from '../../components/loading'
import { QueryError } from '../../components/query-error'
import { formatRelativeTimestamp } from '../../lib/date-format'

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
  const participants = useActivityParticipants(props.interactions.map((interaction) => interaction.id))
  return (
    <section
      aria-label="Recent activity"
      className="flex flex-col gap-2"
    >
      <h2>Recent activity</h2>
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
            <ul className="flex flex-col divide-y divide-border/75">
              {props.interactions.map((interaction) => {
                const names = participants.data
                  ?.filter((row) => row.interactionId === interaction.id)
                  .map((row) => row.personName)
                return (
                  <li key={interaction.id}>
                    <button
                      type="button"
                      onClick={() => props.onOpenInteraction(interaction.id)}
                      className="flex w-full cursor-default select-none items-center justify-between gap-2.5 rounded-lg py-2.5 text-left transition-colors hover:bg-foreground/[0.045]"
                    >
                      {names?.[0] ? (
                        <InitialsAvatar name={names[0]} className="size-9" />
                      ) : (
                        <span className="grid size-9 shrink-0 place-items-center rounded-full bg-secondary">
                          <InteractionChannelIcon kind={interaction.kind} />
                        </span>
                      )}
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        {names?.length ? (
                          <span className="truncate text-[15px] font-medium">{names.join(', ')}</span>
                        ) : null}
                        <span className={names?.length ? 'truncate text-[13px] text-muted-foreground' : 'truncate text-sm'}>
                          {interaction.title ?? interaction.kind}
                        </span>
                      </span>
                      {interaction.occurredAt ? (
                        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                          {formatRelativeTimestamp(interaction.occurredAt)}
                        </span>
                      ) : null}
                    </button>
                  </li>
                )
              })}
            </ul>
          ) : (
            <p className="text-xs text-muted-foreground">No recent activity yet.</p>
          )}
        </>
      )}
    </section>
  )
}
