import { useEffect, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { AiModelOption } from '@local-brain/core'
import { Button } from '../button'
import { Input } from '../ui/input'

interface CliOverrideFieldProps {
  /** Input id; also prefixes the suggestion list's id. */
  id: string
  label: string
  placeholder: string
  /** The stored override, or `null` when the CLI default applies. */
  savedValue: string | null
  disabled: boolean
  onSave: (value: string | null) => void
  /** Curated values offered as the user types. */
  suggestions?: readonly AiModelOption[]
}

/**
 * An optional per-CLI setting. Blur, Enter and Save commit the trimmed draft
 * (blank clears the override); Escape restores the stored value.
 */
export function CliOverrideField({
  id,
  label,
  placeholder,
  savedValue,
  disabled,
  onSave,
  suggestions,
}: CliOverrideFieldProps): ReactNode {
  const [draft, setDraft] = useState(savedValue ?? '')
  const listId = suggestions ? `${id}-options` : undefined

  useEffect(() => {
    setDraft(savedValue ?? '')
  }, [savedValue])

  const nextValue = draft.trim() || null
  const dirty = nextValue !== savedValue

  function commit(): void {
    if (!dirty) {
      setDraft(savedValue ?? '')
      return
    }
    onSave(nextValue)
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === 'Enter') {
      event.preventDefault()
      commit()
    } else if (event.key === 'Escape') {
      event.preventDefault()
      setDraft(savedValue ?? '')
    }
  }

  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-xs font-medium text-muted-foreground">
        {label}
      </label>
      <div className="flex items-center gap-1.5">
        <Input
          id={id}
          list={listId}
          value={draft}
          disabled={disabled}
          placeholder={placeholder}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={onKeyDown}
          className="font-mono text-xs"
        />
        {suggestions ? (
          <datalist id={listId}>
            {suggestions.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </datalist>
        ) : null}
        {dirty ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={commit}
          >
            Save
          </Button>
        ) : null}
      </div>
    </div>
  )
}
