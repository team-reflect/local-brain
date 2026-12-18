import type { ReactNode } from 'react'
import { SegmentedTrack } from '../segmented-track'
import { cn } from '../../lib/utils'

/** A radio group with native keyboard selection and an inset focus ring. */
export function SettingsSegments<T extends boolean | string>({
  label,
  name,
  options,
  value,
  onChange,
}: {
  label: string
  name: string
  options: readonly { value: T; label: string }[]
  value: T
  onChange: (value: T) => void
}): ReactNode {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-4">
      <span className="text-sm font-medium">{label}</span>
      <SegmentedTrack label={label} role="radiogroup">
        {options.map((option) => (
          <label
            key={option.label}
            className={cn(
              'lb-segmented-item px-3 py-1 text-[13px] font-medium has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring',
              option.value === value && 'lb-segmented-item-active',
            )}
          >
            <input
              type="radio"
              name={name}
              value={String(option.value)}
              checked={option.value === value}
              onChange={() => onChange(option.value)}
              className="sr-only"
            />
            {option.label}
          </label>
        ))}
      </SegmentedTrack>
    </div>
  )
}
