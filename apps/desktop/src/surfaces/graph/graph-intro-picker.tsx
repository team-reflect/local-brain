import { useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { GraphNode, IntroTarget } from '@local-brain/core'
import { Route as RouteIcon, Search, X } from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover'
import { cn } from '../../lib/utils'
import { KIND_COLOR, singularKindLabel } from './graph-nodes'

const MAX_INTRO_TARGETS = 10

export interface GraphIntroPickerProps {
  /** Candidate non-self person and organization nodes from the full graph. */
  candidates: readonly GraphNode[]
  activeTarget: IntroTarget | null
  onSelectTarget: (target: IntroTarget) => void
  onClearTarget: () => void
}

/** Compact dock trigger + popover to pick any person or organization for warm-intro pathfinding. */
export function GraphIntroPicker({
  candidates,
  activeTarget,
  onSelectTarget,
  onClearTarget,
}: GraphIntroPickerProps): ReactNode {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)

  const trimmed = query.trim().toLowerCase()
  const matches = useMemo(() => {
    const filtered = trimmed
      ? candidates.filter((node) => node.label.toLowerCase().includes(trimmed))
      : [...candidates]

    filtered.sort((a, b) => {
      if (trimmed) {
        const aLower = a.label.toLowerCase()
        const bLower = b.label.toLowerCase()
        const aRank = aLower === trimmed ? 0 : aLower.startsWith(trimmed) ? 1 : 2
        const bRank = bLower === trimmed ? 0 : bLower.startsWith(trimmed) ? 1 : 2
        if (aRank !== bRank) return aRank - bRank
      }
      const kindDiff = (a.kind === 'person' ? 0 : 1) - (b.kind === 'person' ? 0 : 1)
      if (kindDiff !== 0) return kindDiff
      return a.label.localeCompare(b.label)
    })

    return filtered.slice(0, MAX_INTRO_TARGETS)
  }, [candidates, trimmed])

  const clampedIndex = matches.length === 0 ? 0 : Math.min(activeIndex, matches.length - 1)

  const choose = (node: GraphNode): void => {
    if (node.kind !== 'person' && node.kind !== 'organization') return
    onSelectTarget({ kind: node.kind, id: node.id })
    setQuery('')
    setActiveIndex(0)
    setOpen(false)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowDown') {
      if (matches.length === 0) return
      event.preventDefault()
      setActiveIndex((current) => (current + 1) % matches.length)
      return
    }
    if (event.key === 'ArrowUp') {
      if (matches.length === 0) return
      event.preventDefault()
      setActiveIndex((current) => (current - 1 + matches.length) % matches.length)
      return
    }
    if (event.key === 'Enter') {
      const target = matches[clampedIndex]
      if (target) {
        event.preventDefault()
        choose(target)
      }
      return
    }
    if (event.key === 'Escape') {
      event.stopPropagation()
      setOpen(false)
    }
  }

  if (candidates.length === 0) return null

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen)
        if (!nextOpen) {
          setQuery('')
          setActiveIndex(0)
        }
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-pressed={activeTarget !== null}
          aria-label="Find intro"
          className={cn(
            'inline-flex h-8 justify-center cursor-default select-none items-center gap-1.5 rounded-full border px-2.5 text-[13px] font-medium transition-[color,background-color,border-color,transform] duration-100 active:scale-[0.985]',
            activeTarget !== null
              ? 'border-primary/40 bg-accent/85 text-accent-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.12)]'
              : 'border-border/70 bg-background/45 text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground',
          )}
        >
          <RouteIcon aria-hidden className="size-3" />
          <span>Find intro</span>
        </button>
      </PopoverTrigger>
      <PopoverContent side="left" align="end" sideOffset={8} className="w-72 gap-2 p-2">
        <div className="flex items-center justify-between gap-2 px-1">
          <span className="select-none text-[11px] font-medium text-muted-foreground">
            Find warm intro to
          </span>
          {activeTarget ? (
            <button
              type="button"
              onClick={() => {
                onClearTarget()
                setOpen(false)
              }}
              className="inline-flex cursor-default select-none items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
            >
              <X aria-hidden className="size-3" />
              <span>Clear</span>
            </button>
          ) : null}
        </div>
        <div className="relative flex items-center">
          <Search
            aria-hidden
            className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground"
          />
          <input
            type="text"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              setActiveIndex(0)
            }}
            onKeyDown={handleKeyDown}
            role="combobox"
            aria-expanded={open}
            aria-controls="graph-intro-target-listbox"
            aria-activedescendant={
              matches[clampedIndex]
                ? `graph-intro-opt-${matches[clampedIndex]!.kind}-${matches[clampedIndex]!.id}`
                : undefined
            }
            placeholder="Search person or organization…"
            aria-label="Search intro target"
            className="lb-glass-input h-7 w-full rounded-lg pl-8 pr-2 text-xs text-foreground outline-none transition-colors placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring/20"
          />
        </div>
        <div
          id="graph-intro-target-listbox"
          role="listbox"
          aria-label="Intro path targets"
          className="flex max-h-56 flex-col overflow-y-auto"
        >
          {matches.length === 0 ? (
            <p className="px-2.5 py-2 text-xs text-muted-foreground">No matching people or organizations</p>
          ) : (
            matches.map((node, index) => {
              const highlighted = index === clampedIndex
              const isCurrent =
                activeTarget !== null &&
                activeTarget.kind === node.kind &&
                activeTarget.id === node.id
              return (
                <button
                  key={`${node.kind}-${node.id}`}
                  id={`graph-intro-opt-${node.kind}-${node.id}`}
                  type="button"
                  role="option"
                  aria-selected={isCurrent}
                  onClick={() => choose(node)}
                  className={cn(
                    'flex w-full cursor-default select-none items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors',
                    highlighted || isCurrent
                      ? 'bg-foreground/[0.08] text-foreground'
                      : 'text-foreground hover:bg-foreground/[0.05]',
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      aria-hidden
                      className="inline-block size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: KIND_COLOR[node.kind] }}
                    />
                    <span className="truncate font-medium">{node.label}</span>
                  </span>
                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                    {singularKindLabel(node.kind)}
                  </span>
                </button>
              )
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
