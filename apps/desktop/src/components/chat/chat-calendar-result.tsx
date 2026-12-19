import type { ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import { z } from 'zod'
import { InitialsAvatar } from '../detail-fields'
import type { ChatSourceToolPart } from './chat-sources'

const singleEvent = z.object({
  events: z.tuple([
    z.object({
      title: z.string(),
      startsAt: z.string(),
      allDay: z.boolean(),
      displayLocation: z.string().nullish(),
      attendees: z
        .array(
          z.object({
            personName: z.string().nullish(),
            name: z.string().nullish(),
            email: z.string().nullish(),
          }),
        )
        .optional(),
    }),
  ]),
})

type EventPreview = z.infer<typeof singleEvent>['events'][0]

/** Skip unrecognized or multi-event results, including older persisted tool payloads. */
export function singleCalendarEvent(part: ChatSourceToolPart): EventPreview | null {
  if (part.state !== 'output-available' || part.type !== 'tool-get_calendar_events') return null
  const parsed = singleEvent.safeParse(part.output)
  if (!parsed.success) return null
  const [event] = parsed.data.events
  return Number.isFinite(Date.parse(event.startsAt)) ? event : null
}

/** Only stored calendar interactions have an inspector to open. */
export function ChatCalendarResult({
  event,
  open,
}: {
  event: EventPreview
  open: (() => void) | null
}): ReactNode {
  const date = new Date(event.startsAt)
  const names = (event.attendees ?? []).flatMap((person) => {
    const name = person.personName || person.name || person.email
    return name ? [name] : []
  })
  const time = event.allDay
    ? 'All day'
    : date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  const content = (
    <>
      <span className="grid min-w-9 text-center text-[22px] leading-tight">
        <span className="text-[11px] font-semibold text-primary uppercase">
          {date.toLocaleDateString([], { weekday: 'short' })}
        </span>
        {date.getDate()}
      </span>
      <span className="grid min-w-0 flex-1 gap-0.5">
        <span className="text-[15px] font-semibold text-foreground [overflow-wrap:anywhere]">
          {event.title}
        </span>
        <span className="truncate text-[13px]">
          {[time, event.displayLocation].filter(Boolean).join(' · ')}
        </span>
      </span>
      {names.length ? (
        <span title={names.join(', ')} className="flex -space-x-1.5">
          {names.slice(0, 3).map((name, index) => (
            <InitialsAvatar
              key={index}
              filled
              size="sm"
              name={name}
              className="size-[26px] ring-2 ring-background"
            />
          ))}
        </span>
      ) : null}
    </>
  )
  const classes =
    'mt-2 flex w-full max-w-md items-center gap-3 rounded-2xl border border-border px-3.5 py-2.5 text-left'
  return open ? (
    <button type="button" onClick={open} className={`${classes} hover:bg-secondary`}>
      {content}
      <ChevronRight aria-hidden className="size-3.5" />
    </button>
  ) : (
    <span className={classes}>{content}</span>
  )
}
