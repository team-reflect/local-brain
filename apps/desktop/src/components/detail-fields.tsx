import {
  Fragment,
  isValidElement,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { Check, ChevronDown, ChevronRight, Copy, type LucideIcon } from 'lucide-react'
import { getProjectColor } from '../lib/project-colors'
import { cn } from '../lib/utils'

/** One label/value row inside {@link DetailFields}. */
export interface DetailField {
  label: string
  value: ReactNode
  /** Optional explicit empty override; otherwise auto-detected from `value`. */
  empty?: boolean
}

/** Props for {@link DetailFields}. */
export interface DetailFieldsProps {
  fields: DetailField[]
  /**
   * When `true`, hides empty (`null`, `undefined`, `''`, `'—'`, or empty link)
   * fields behind a collapsible toggle so populated details stay scannable.
   */
  hideEmpty?: boolean
  /** Optional custom toggle label when empty fields are collapsed. */
  emptyToggleLabel?: string
  /** Optional extra classes for the wrapper. */
  className?: string
}

/** Return whether a {@link DetailField} should be treated as empty. */
export function isDetailFieldEmpty(field: DetailField): boolean {
  if (field.empty !== undefined) return field.empty
  const { value } = field
  if (value === null || value === undefined || value === false) return true
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed === '' || trimmed === '—'
  }
  if (isValidElement<{ href?: unknown }>(value) && 'href' in value.props) {
    const href = value.props.href
    return href === null || href === undefined || (typeof href === 'string' && href.trim() === '')
  }
  return false
}

/** A compact label/value grid for detail headers with optional progressive disclosure. */
export function DetailFields({
  fields,
  hideEmpty = false,
  emptyToggleLabel,
  className,
}: DetailFieldsProps): ReactNode {
  const [showEmpty, setShowEmpty] = useState(false)

  const populatedFields = hideEmpty ? fields.filter((field) => !isDetailFieldEmpty(field)) : fields
  const emptyFields = hideEmpty ? fields.filter((field) => isDetailFieldEmpty(field)) : []
  const visibleFields = hideEmpty && !showEmpty ? populatedFields : fields

  return (
    <div className={cn('flex flex-col gap-2.5', className)}>
      {visibleFields.length > 0 ? (
        <dl className="grid grid-cols-[140px_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
          {visibleFields.map((field) => (
            <Fragment key={field.label}>
              <dt className="text-muted-foreground">{field.label}</dt>
              <dd className="min-w-0 text-foreground [overflow-wrap:anywhere]">
                {field.value ?? '—'}
              </dd>
            </Fragment>
          ))}
        </dl>
      ) : null}

      {hideEmpty && emptyFields.length > 0 ? (
        <div>
          <button
            type="button"
            aria-expanded={showEmpty}
            onClick={() => setShowEmpty((current) => !current)}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-secondary/70 hover:text-foreground"
          >
            {showEmpty ? (
              <ChevronDown aria-hidden className="size-3.5" />
            ) : (
              <ChevronRight aria-hidden className="size-3.5" />
            )}
            <span>
              {showEmpty
                ? 'Hide empty fields'
                : (emptyToggleLabel ??
                  `Show ${emptyFields.length} empty ${emptyFields.length === 1 ? 'field' : 'fields'}`)}
            </span>
          </button>
        </div>
      ) : null}
    </div>
  )
}

/** Props for {@link CopyChip}. */
export interface CopyChipProps {
  /** Text copied to the clipboard when clicked. */
  value: string
  /** Use a leading contact glyph for an inline profile action. */
  icon?: LucideIcon
  /** Optional visible label (defaults to `value`). */
  label?: string
  /** Optional extra classes. */
  className?: string
}

/** Compact click-to-copy pill for emails, phones, handles, and identifiers. */
export function CopyChip({ value, label, icon: Icon, className }: CopyChipProps): ReactNode {
  const [copied, setCopied] = useState(false)
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (timeoutRef.current) clearTimeout(timeoutRef.current)
    }
  }, [])

  async function handleCopy(): Promise<void> {
    try {
      await navigator.clipboard?.writeText(value)
      setCopied(true)
      if (timeoutRef.current) clearTimeout(timeoutRef.current)
      timeoutRef.current = setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard may be unavailable in restricted contexts; fail quietly.
    }
  }

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      title={copied ? 'Copied' : `Copy ${value}`}
      aria-label={copied ? `Copied ${label ?? value}` : `Copy ${label ?? value}`}
      className={cn(
        Icon
          ? 'inline-flex max-w-full items-center gap-1.5 rounded text-sm text-primary hover:underline'
          : 'inline-flex max-w-full items-center gap-1.5 rounded-md border border-border/80 bg-secondary/60 px-2 py-0.5 text-xs text-foreground transition-colors hover:bg-secondary',
        className,
      )}
    >
      {Icon && !copied ? <Icon aria-hidden size={15} className="shrink-0" /> : null}
      <span className={Icon ? 'truncate' : 'truncate font-mono text-[11px]'}>{label ?? value}</span>
      {copied ? (
        <Check aria-hidden className="size-3 shrink-0 text-emerald-600 dark:text-emerald-400" />
      ) : Icon ? null : (
        <Copy aria-hidden className="size-3 shrink-0 text-muted-foreground" />
      )}
    </button>
  )
}

const AVATAR_SIZE = {
  sm: 'size-6 text-[10px]',
  md: 'size-8 text-xs',
  lg: 'size-10 text-sm',
} as const

/** Props for {@link InitialsAvatar}. */
export interface InitialsAvatarProps {
  /** Person, organization, or record display name. */
  name: string
  /** Avatar diameter preset. */
  size?: keyof typeof AVATAR_SIZE
  /** A filled contact monogram for directory and task rows. */
  filled?: boolean
  /** Optional override for the color classes (defaults to deterministic tinted palette). */
  colorClassName?: string
  /** Optional extra classes. */
  className?: string
}

/** Deterministic initials badge for people and organizations. */
export function InitialsAvatar({
  name,
  size = 'md',
  filled = false,
  colorClassName,
  className,
}: InitialsAvatarProps): ReactNode {
  const initials = extractInitials(name)
  const palette = getProjectColor(name)

  return (
    <span
      aria-hidden
      className={cn(
        'inline-flex shrink-0 items-center justify-center rounded-full font-semibold tracking-tight select-none',
        AVATAR_SIZE[size],
        filled ? 'lb-monogram' : colorClassName ?? palette.badge,
        className,
      )}
      style={filled ? { backgroundColor: palette.hex } : undefined}
    >
      {initials}
    </span>
  )
}

/** Monogram shared by directory rows and graph nodes. */
export function extractInitials(name: string): string {
  const words = name
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0)
  if (words.length === 0) return '?'
  // Take whole code points: indexing the string would split an emoji.
  const first = Array.from(words[0] ?? '')[0] ?? ''
  if (words.length === 1) return first.toUpperCase()
  const last = Array.from(words[words.length - 1] ?? '')[0] ?? ''
  return `${first}${last}`.toUpperCase()
}
