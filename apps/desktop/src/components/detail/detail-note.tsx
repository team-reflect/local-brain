import type { ReactNode } from 'react'
import { formatBodyProse } from '../../lib/record-format'
import { Section } from '../section'

/** Sanitized prose note section for detail dossiers. */
export function DetailNote({
  title,
  children,
}: {
  title: string
  children?: string | null
}): ReactNode {
  const prose = formatBodyProse(children)
  if (!prose) return null
  return (
    <Section title={title}>
      <p className="lb-prose whitespace-pre-wrap text-sm leading-relaxed text-foreground">
        {prose}
      </p>
    </Section>
  )
}
