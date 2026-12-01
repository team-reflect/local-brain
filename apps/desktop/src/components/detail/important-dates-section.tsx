import type { ReactNode } from 'react'
import { jsonItems } from '../../lib/record-format'
import { Section } from '../section'

/** Important dates list parsed from a person's `importantDatesJson` column. */
export function ImportantDatesSection({ value }: { value: string | null }): ReactNode {
  const items = jsonItems(value)
  if (items.length === 0) return null
  return (
    <Section title="Important dates">
      <ul className="grid gap-1 text-sm text-foreground">
        {items.map((item, index) => (
          <li key={`${item}:${index}`}>{item}</li>
        ))}
      </ul>
    </Section>
  )
}
