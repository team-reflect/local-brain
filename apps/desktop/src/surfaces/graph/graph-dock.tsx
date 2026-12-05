import { useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { GraphNode, IntroTarget } from '@local-brain/core'
import { Maximize2, Minus, Plus, Search, X } from 'lucide-react'
import { cn } from '../../lib/utils'
import { GraphIntroPicker } from './graph-intro-picker'
import type { PositionedNode } from './graph-layout'
import {
  DOCK_KIND_LABEL,
  KIND_COLOR,
  KIND_LABEL,
  OPT_IN_DOCK_KINDS,
  PRIMARY_DOCK_KINDS,
  STRENGTH_FILTER_OPTIONS,
  nodeAccentColor,
  singularKindLabel,
  type MinStrengthFilter,
  type VisibleGraphFilterKind,
} from './graph-nodes'

export interface GraphControlDockProps {
  presentKinds: readonly VisibleGraphFilterKind[]
  visibleKinds: ReadonlySet<VisibleGraphFilterKind>
  onToggleKind: (kind: VisibleGraphFilterKind) => void
  minStrength: MinStrengthFilter
  onChangeMinStrength: (value: MinStrengthFilter) => void
  showUnlinked: boolean
  unlinkedCount: number
  onToggleUnlinked: () => void
  searchableNodes: readonly PositionedNode[]
  onFocusNode: (node: PositionedNode) => void
  introCandidates: readonly GraphNode[]
  introTarget: IntroTarget | null
  onSelectIntroTarget: (target: IntroTarget) => void
  onClearIntroTarget: () => void
  onZoomIn: () => void
  onZoomOut: () => void
  onFit: () => void
  zoomScale: number
}

const MAX_SEARCH_RESULTS = 8

/**
 * Translucent floating control dock anchored at the bottom-center of the
 * full-bleed Living Graph canvas: quick focus search, curated filter pills,
 * unlinked toggle, and zoom/fit controls.
 */
export function GraphControlDock({
  presentKinds,
  visibleKinds,
  onToggleKind,
  minStrength,
  onChangeMinStrength,
  showUnlinked,
  unlinkedCount,
  onToggleUnlinked,
  searchableNodes,
  onFocusNode,
  introCandidates,
  introTarget,
  onSelectIntroTarget,
  onClearIntroTarget,
  onZoomIn,
  onZoomOut,
  onFit,
  zoomScale,
}: GraphControlDockProps): ReactNode {
  const [query, setQuery] = useState('')
  const [searchFocused, setSearchFocused] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement | null>(null)

  const presentSet = useMemo(() => new Set(presentKinds), [presentKinds])
  const primaryKinds = useMemo(
    () => PRIMARY_DOCK_KINDS.filter((kind) => presentSet.has(kind)),
    [presentSet],
  )
  const optInKinds = useMemo(
    () => OPT_IN_DOCK_KINDS.filter((kind) => presentSet.has(kind)),
    [presentSet],
  )

  const trimmedQuery = query.trim().toLowerCase()
  const matches = useMemo<PositionedNode[]>(() => {
    if (!trimmedQuery) return []
    const hits: PositionedNode[] = []
    for (const node of searchableNodes) {
      if (node.label.toLowerCase().includes(trimmedQuery)) {
        hits.push(node)
      }
    }
    hits.sort((a, b) => {
      const aPrefix = a.label.toLowerCase().startsWith(trimmedQuery) ? 0 : 1
      const bPrefix = b.label.toLowerCase().startsWith(trimmedQuery) ? 0 : 1
      if (aPrefix !== bPrefix) return aPrefix - bPrefix
      return (a.importanceRank ?? 9999) - (b.importanceRank ?? 9999)
    })
    return hits.slice(0, MAX_SEARCH_RESULTS)
  }, [searchableNodes, trimmedQuery])

  const clampedActiveIndex = matches.length === 0 ? 0 : Math.min(activeIndex, matches.length - 1)
  const showResults = searchFocused && trimmedQuery.length > 0

  const selectMatch = (node: PositionedNode): void => {
    onFocusNode(node)
    setQuery('')
    setSearchFocused(false)
    setActiveIndex(0)
    inputRef.current?.blur()
  }

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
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
      const target = matches[clampedActiveIndex]
      if (target) {
        event.preventDefault()
        selectMatch(target)
      }
      return
    }
    if (event.key === 'Escape') {
      event.stopPropagation()
      setQuery('')
      setSearchFocused(false)
      inputRef.current?.blur()
    }
  }

  const showUnlinkedPill = unlinkedCount > 0 || showUnlinked

  return (
    <div
      className="pointer-events-none absolute inset-x-3 bottom-4 z-20 flex justify-center"
      data-testid="graph-control-dock"
    >
      <div className="lb-glass-popover pointer-events-auto flex max-w-full flex-wrap items-center justify-center gap-1 rounded-2xl px-2 py-1.5">
        {/* Quick Focus Search */}
        <div className="relative flex w-36 shrink-0 items-center">
          <Search
            aria-hidden
            className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground"
          />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              setActiveIndex(0)
            }}
            onFocus={() => setSearchFocused(true)}
            onBlur={() => {
              // Delay blur slightly so mousedown/click on a match registers cleanly.
              window.setTimeout(() => setSearchFocused(false), 120)
            }}
            onKeyDown={handleSearchKeyDown}
            placeholder="Focus node…"
            aria-label="Focus person, org, or project"
            className="lb-glass-input h-7 w-full rounded-lg pl-8 pr-6 text-xs text-foreground outline-none transition-colors placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring/20"
          />
          {query ? (
            <button
              type="button"
              onClick={() => {
                setQuery('')
                setActiveIndex(0)
                inputRef.current?.focus()
              }}
              aria-label="Clear graph search"
              className="absolute right-1.5 inline-flex size-4 cursor-default select-none items-center justify-center rounded text-muted-foreground hover:text-foreground"
            >
              <X aria-hidden className="size-3" />
            </button>
          ) : null}

          {showResults ? (
            <div
              role="listbox"
              aria-label="Matching graph nodes"
              className="lb-glass-popover absolute bottom-full left-0 mb-2 w-72 overflow-hidden rounded-xl p-1"
            >
              {matches.length === 0 ? (
                <p className="px-2.5 py-2 text-xs text-muted-foreground">No visible matching nodes</p>
              ) : (
                matches.map((node, index) => {
                  const active = index === clampedActiveIndex
                  return (
                    <button
                      key={node.id}
                      type="button"
                      role="option"
                      aria-selected={active}
                      onMouseDown={(event) => {
                        event.preventDefault()
                        selectMatch(node)
                      }}
                      className={cn(
                        'flex w-full cursor-default select-none items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors',
                        active
                          ? 'bg-foreground/[0.08] text-foreground'
                          : 'text-foreground hover:bg-foreground/[0.05]',
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <span
                          aria-hidden
                          className="inline-block size-2 shrink-0 rounded-full"
                          style={{ backgroundColor: nodeAccentColor(node) }}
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
          ) : null}
        </div>

        {/* Filter toggle pills */}
        {primaryKinds.length > 0 || optInKinds.length > 0 || showUnlinkedPill ? (
          <div
            className="flex flex-wrap items-center gap-1"
            role="group"
            aria-label="Graph node filters"
          >
            <span aria-hidden className="mx-0.5 hidden h-4 w-px bg-border/80 sm:inline-block" />
            {primaryKinds.map((kind) => {
              const active = visibleKinds.has(kind)
              return (
                <FilterPill
                  key={kind}
                  label={DOCK_KIND_LABEL[kind]}
                  ariaLabel={KIND_LABEL[kind]}
                  color={KIND_COLOR[kind]}
                  isEdge={kind === 'relationship'}
                  active={active}
                  onClick={() => onToggleKind(kind)}
                />
              )
            })}
            {optInKinds.length > 0 ? (
              <>
                <span aria-hidden className="mx-0.5 h-3.5 w-px bg-border/70" />
                {optInKinds.map((kind) => {
                  const active = visibleKinds.has(kind)
                  return (
                    <FilterPill
                      key={kind}
                      label={DOCK_KIND_LABEL[kind]}
                      ariaLabel={KIND_LABEL[kind]}
                      color={KIND_COLOR[kind]}
                      isEdge={kind === 'interaction'}
                      active={active}
                      onClick={() => onToggleKind(kind)}
                    />
                  )
                })}
              </>
            ) : null}
            {showUnlinkedPill ? (
              <button
                type="button"
                aria-pressed={showUnlinked}
                aria-label="Show unlinked"
                onClick={onToggleUnlinked}
                className={cn(
                  'inline-flex h-7 cursor-default select-none items-center gap-1.5 rounded-full border px-2.5 text-[11px] font-medium transition-[color,background-color,border-color,transform] duration-100 active:scale-[0.985]',
                  showUnlinked
                    ? 'border-primary/35 bg-accent/80 text-accent-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.12)]'
                    : 'border-border/70 bg-background/45 text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground',
                )}
              >
                <span>Unlinked</span>
                {unlinkedCount > 0 ? (
                  <span className="tabular-nums font-mono text-[10px] opacity-80">{unlinkedCount}</span>
                ) : null}
              </button>
            ) : null}
          </div>
        ) : null}

        {/* Minimum person relationship strength filter */}
        {presentSet.has('person') ? (
          <div
            className="lb-segmented-track inline-flex items-center gap-0.5 rounded-full p-0.5 pl-1.5"
            role="group"
            aria-label="Minimum relationship strength"
            title="Filter people by minimum connection strength"
          >
            <span
              aria-hidden
              className="mr-0.5 inline-block size-1.5 shrink-0 rounded-full bg-primary/85"
            />
            {STRENGTH_FILTER_OPTIONS.map((option) => {
              const active = minStrength === option.value
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={active}
                  aria-label={option.ariaLabel}
                  title={option.ariaLabel}
                  onClick={() => onChangeMinStrength(option.value)}
                  className={cn(
                    'lb-segmented-item h-6 rounded-full px-1.5 font-mono text-[10px] font-medium',
                    active && 'lb-segmented-item-active text-foreground',
                  )}
                >
                  {option.label}
                </button>
              )
            })}
          </div>
        ) : null}

        {/* Warm intro pathfinder trigger */}
        <GraphIntroPicker
          candidates={introCandidates}
          activeTarget={introTarget}
          onSelectTarget={onSelectIntroTarget}
          onClearTarget={onClearIntroTarget}
        />

        <span aria-hidden className="mx-0.5 hidden h-4 w-px bg-border/70 xl:inline-block" />

        {/* Zoom controls */}
        <div
          className="flex items-center gap-0.5"
          role="group"
          aria-label="Graph zoom controls"
        >
          <button
            type="button"
            onClick={onZoomOut}
            aria-label="Zoom out"
            title="Zoom out"
            className="inline-flex size-7 cursor-default select-none items-center justify-center rounded-md text-muted-foreground transition-[color,background-color,transform] duration-100 hover:bg-foreground/[0.06] hover:text-foreground active:scale-[0.985]"
          >
            <Minus aria-hidden className="size-3.5" />
          </button>
          <span
            aria-hidden
            className="tabular-nums min-w-[2.4rem] text-center font-mono text-[10px] text-muted-foreground select-none"
          >
            {Math.round(zoomScale * 100)}%
          </span>
          <button
            type="button"
            onClick={onZoomIn}
            aria-label="Zoom in"
            title="Zoom in"
            className="inline-flex size-7 cursor-default select-none items-center justify-center rounded-md text-muted-foreground transition-[color,background-color,transform] duration-100 hover:bg-foreground/[0.06] hover:text-foreground active:scale-[0.985]"
          >
            <Plus aria-hidden className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={onFit}
            aria-label="Fit graph"
            title="Fit graph"
            className="inline-flex h-7 cursor-default select-none items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-muted-foreground transition-[color,background-color,transform] duration-100 hover:bg-foreground/[0.06] hover:text-foreground active:scale-[0.985]"
          >
            <Maximize2 aria-hidden className="size-3" />
            <span>Fit</span>
          </button>
        </div>
      </div>
    </div>
  )
}

function FilterPill({
  label,
  ariaLabel,
  color,
  isEdge = false,
  active,
  onClick,
}: {
  label: string
  ariaLabel: string
  color: string
  isEdge?: boolean
  active: boolean
  onClick: () => void
}): ReactNode {
  return (
    <button
      type="button"
      aria-pressed={active}
      aria-label={ariaLabel}
      onClick={onClick}
      className={cn(
        'inline-flex h-7 cursor-default select-none items-center gap-1.5 rounded-full border px-2 text-[11px] font-medium transition-[color,background-color,border-color,transform] duration-100 active:scale-[0.985]',
        active
          ? 'border-border/80 bg-foreground/[0.08] text-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.1)]'
          : 'border-transparent bg-transparent text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground',
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          'inline-block shrink-0 rounded-full transition-opacity',
          isEdge ? 'h-0.5 w-2.5' : 'size-2',
          active ? 'opacity-100' : 'opacity-45',
        )}
        style={{ backgroundColor: color }}
      />
      <span>{label}</span>
    </button>
  )
}
