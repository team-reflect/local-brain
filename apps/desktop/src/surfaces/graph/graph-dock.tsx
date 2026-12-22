import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { GraphNode, IntroTarget } from '@local-brain/core'
import { Check, ChevronDown, Maximize2, Minus, Plus, Search, SlidersHorizontal, X } from 'lucide-react'
import { SegmentedTrack } from '../../components/segmented-track'
import { Input } from '../../components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover'
import { cn } from '../../lib/utils'
import { GraphIntroPicker } from './graph-intro-picker'
import type { PositionedNode } from './graph-layout'
import {
  DEFAULT_VISIBLE_KINDS,
  KIND_COLOR,
  KIND_LABEL,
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

/** Floating canvas tools with the detailed graph controls in one popover. */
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
  const blurTimerRef = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(blurTimerRef.current), [])

  const [filtersOpen, setFiltersOpen] = useState(false)
  const kinds = presentKinds.filter((kind) => kind !== 'self')
  const filtered =
    showUnlinked ||
    minStrength > 0 ||
    kinds.some((kind) => visibleKinds.has(kind) !== DEFAULT_VISIBLE_KINDS.includes(kind))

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
      className="pointer-events-none absolute inset-4 z-20 flex items-start justify-between gap-2"
      data-testid="graph-control-dock"
    >
      {/* Quick Focus Search */}
      <div className="pointer-events-auto relative flex w-[204px] min-w-0 items-center">
        <Search
          aria-hidden
          className="pointer-events-none absolute left-3 z-10 size-4 text-muted-foreground"
        />
        <Input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            setActiveIndex(0)
          }}
          onFocus={() => {
            window.clearTimeout(blurTimerRef.current)
            setSearchFocused(true)
          }}
          onBlur={() => {
            // Delay blur slightly so mousedown/click on a match registers cleanly.
            window.clearTimeout(blurTimerRef.current)
            blurTimerRef.current = window.setTimeout(() => setSearchFocused(false), 120)
          }}
          onKeyDown={handleSearchKeyDown}
          placeholder="Find in graph"
          aria-label="Focus person, org, or project"
          className="lb-graph-tool h-9 w-full rounded-full pl-9 pr-7 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring/20"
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
            className="lb-glass-popover absolute top-full left-0 mt-2 max-h-[min(55vh,350px)] w-72 overflow-auto rounded-xl p-1"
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

      <Popover open={filtersOpen} onOpenChange={setFiltersOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className={cn(
              'lb-graph-tool pointer-events-auto flex h-9 shrink-0 items-center gap-2 rounded-full px-4 text-sm font-medium',
              filtered && 'text-primary',
            )}
          >
            <SlidersHorizontal aria-hidden size={15} />
            Filters
            <ChevronDown aria-hidden size={14} />
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          aria-label="Graph filters"
          className="max-h-[75vh] w-64 gap-3 overflow-auto rounded-2xl p-3"
        >
          <div role="group" aria-label="Graph node filters">
            {kinds.map((kind) => (
              <button
                key={kind}
                type="button"
                aria-pressed={visibleKinds.has(kind)}
                className="flex h-8 w-full items-center gap-2 rounded-lg px-2 text-sm hover:bg-secondary"
                onClick={() => onToggleKind(kind)}
              >
                <span
                  aria-hidden
                  className={cn(
                    'w-2 rounded-full',
                    kind === 'interaction' || kind === 'relationship' ? 'h-0.5' : 'h-2',
                  )}
                  style={{ backgroundColor: KIND_COLOR[kind] }}
                />
                {KIND_LABEL[kind]}
                {visibleKinds.has(kind) ? (
                  <Check className="ml-auto text-primary" aria-hidden size={16} />
                ) : null}
              </button>
            ))}
            {showUnlinkedPill ? (
              <button
                type="button"
                aria-pressed={showUnlinked}
                aria-label="Show unlinked"
                onClick={onToggleUnlinked}
                className="flex h-8 w-full items-center gap-2 rounded-lg px-2 text-sm hover:bg-secondary"
              >
                Show unlinked
                <span className="text-xs text-muted-foreground">{unlinkedCount}</span>
                {showUnlinked ? <Check className="ml-auto text-primary" aria-hidden size={16} /> : null}
              </button>
            ) : null}
          </div>
          {presentKinds.includes('person') ? (
            <div className="flex flex-col gap-2 border-t border-border px-1 pt-3">
              <span className="text-xs font-medium text-muted-foreground">
                Minimum relationship strength
              </span>
              <SegmentedTrack label="Minimum relationship strength">
                {STRENGTH_FILTER_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={minStrength === option.value}
                    aria-label={option.ariaLabel}
                    onClick={() => onChangeMinStrength(option.value)}
                    className={cn(
                      'lb-segmented-item flex-1 px-3 py-1 text-xs font-medium',
                      minStrength === option.value && 'lb-segmented-item-active',
                    )}
                  >
                    {option.label}
                  </button>
                ))}
              </SegmentedTrack>
            </div>
          ) : null}
          <GraphIntroPicker
            candidates={introCandidates}
            activeTarget={introTarget}
            onSelectTarget={(target) => {
              setFiltersOpen(false)
              onSelectIntroTarget(target)
            }}
            onClearTarget={onClearIntroTarget}
          />
        </PopoverContent>
      </Popover>
      <div
        className="lb-graph-tool pointer-events-auto absolute right-0 bottom-0 flex h-9 items-center gap-0.5 rounded-full px-1"
        role="group"
        aria-label="Graph zoom controls"
      >
        <button type="button" onClick={onZoomOut} aria-label="Zoom out" title="Zoom out">
          <Minus aria-hidden size={16} />
        </button>
        <button
          type="button"
          onClick={onFit}
          aria-label="Reset zoom"
          title="Reset zoom"
          className="px-1 text-xs tabular-nums"
        >
          {Math.round(zoomScale * 100)}%
        </button>
        <button type="button" onClick={onZoomIn} aria-label="Zoom in" title="Zoom in">
          <Plus aria-hidden size={16} />
        </button>
        <span aria-hidden className="mx-1 h-4 w-px bg-border" />
        <button type="button" onClick={onFit} aria-label="Fit graph" title="Fit graph">
          <Maximize2 aria-hidden size={15} />
        </button>
      </div>
    </div>
  )
}
