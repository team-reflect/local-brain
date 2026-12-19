import type { ReactNode } from 'react'
import { Calendar, FileText, Mail, MessageSquare, Phone } from 'lucide-react'

/** Shared channel glyph for recent activity in Today and project details. */
export function InteractionChannelIcon({ kind }: { kind: string }): ReactNode {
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
