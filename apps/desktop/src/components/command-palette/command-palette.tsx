import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { Search, Sparkles, Terminal } from 'lucide-react'
import { VisuallyHidden } from 'radix-ui'
import { sanitizeSnippet } from '@local-brain/core'
import { listCommands } from '../../lib/commands/registry'
import type { CommandContext } from '../../lib/commands/types'
import { getProjectColor } from '../../lib/project-colors'
import { usePaletteSearch } from '../../lib/queries'
import { keycapClass } from '../../lib/ui'
import { cn } from '../../lib/utils'
import { routeForRecord } from '../../routing/route'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '../ui/command'
import { Dialog, DialogContent, DialogTitle } from '../ui/dialog'
import {
  countFilterHits,
  FILTER_SEARCH_SCOPE,
  iconForHit,
  matchesFilter,
  recordRowMeta,
  SPOTLIGHT_FILTERS,
  type PaletteCommandItem,
  type PaletteItem,
  type PaletteRecordItem,
  type SpotlightFilter,
} from './palette-filters'
import { PaletteSnippet } from './palette-snippet'
import { SpotlightPreviewPane } from './spotlight-preview-pane'

/**
 * Spotlight 2.0 (`⌘K`): 840px dual-pane instant recall modal with type filter
 * chips, instant `✦ Ask Brain` (`⌘↵`) escalation, and a live right-hand preview.
 */
export function CommandPalette({
  open,
  onClose,
  context,
}: {
  open: boolean
  onClose: () => void
  context: CommandContext
}): ReactNode {
  const [query, setQuery] = useState('')
  const [activeFilter, setActiveFilter] = useState<SpotlightFilter>('all')
  const [userSelectedKey, setUserSelectedKey] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const trimmed = query.trim()
  const commandsOnly = trimmed.startsWith('>')
  const searchText = open && !commandsOnly ? query : ''
  // The unscoped search feeds the "All" list and every chip's count. A chip runs its
  // own search: filtering the unscoped page would miss whatever its limit dropped.
  const allSearch = usePaletteSearch(searchText)
  const scope = FILTER_SEARCH_SCOPE[activeFilter]
  const scopedSearch = usePaletteSearch(scope ? searchText : '', scope)
  const search = scope ? scopedSearch : allSearch

  const handleClose = useCallback((): void => {
    setQuery('')
    setActiveFilter('all')
    setUserSelectedKey(null)
    onClose()
  }, [onClose])

  const handleQueryChange = useCallback((nextQuery: string): void => {
    setQuery(nextQuery)
    setUserSelectedKey(null)
  }, [])

  const handleFilterChange = useCallback((nextFilter: SpotlightFilter): void => {
    setActiveFilter(nextFilter)
    setUserSelectedKey(null)
  }, [])

  const escalateToAsk = useCallback(
    (question: string): void => {
      const cleaned = question.trim()
      if (!cleaned) return
      handleClose()
      context.navigate({ kind: 'chat', initialQuery: cleaned })
    },
    [context, handleClose],
  )

  const commandItems = useMemo<PaletteCommandItem[]>(() => {
    if (!commandsOnly && activeFilter !== 'all') return []
    const needle = (commandsOnly ? trimmed.slice(1) : trimmed).trim().toLowerCase()
    const all = listCommands()
    const matched = needle
      ? all.filter(
          (c) =>
            c.title.toLowerCase().includes(needle) ||
            (c.keywords ?? []).some((k) => k.includes(needle)),
        )
      : all
    return matched.map((command) => ({
      type: 'command',
      key: `command:${command.id}`,
      label: command.title,
      hint: command.keybinding ?? null,
      run: () => {
        handleClose()
        void command.run(context)
      },
    }))
  }, [activeFilter, commandsOnly, trimmed, context, handleClose])

  const activeHits = useMemo(
    () => (search.data ?? allSearch.data ?? []).filter((hit) => matchesFilter(hit, activeFilter)),
    [search.data, allSearch.data, activeFilter],
  )
  const filterCounts = useMemo(
    () => ({ ...countFilterHits(allSearch.data ?? []), [activeFilter]: activeHits.length }),
    [allSearch.data, activeFilter, activeHits],
  )

  const recordItems = useMemo<PaletteRecordItem[]>(() => {
    return activeHits.map((hit) => {
      const route = routeForRecord(hit.kind, hit.id)
      const cleanedSnippet = hit.snippet ? sanitizeSnippet(hit.snippet, { maxLength: 140 }) : ''
      return {
        type: 'record',
        key: `record:${hit.kind}:${hit.id}`,
        hit,
        label: hit.title,
        meta: recordRowMeta(hit),
        snippet: cleanedSnippet || null,
        run: () => {
          handleClose()
          if (route) context.navigate(route)
        },
      }
    })
  }, [activeHits, context, handleClose])

  const items = useMemo<PaletteItem[]>(() => {
    if (commandsOnly || trimmed.length === 0) return commandItems
    return [...recordItems, ...commandItems]
  }, [commandsOnly, trimmed.length, recordItems, commandItems])

  const waitingForRecords =
    !commandsOnly && trimmed.length > 0 && recordItems.length === 0 && search.isFetching

  const selectedValue = useMemo(() => {
    if (!open || items.length === 0) return ''
    if (userSelectedKey !== null && items.some((item) => item.key === userSelectedKey)) {
      return userSelectedKey
    }
    return items[0]!.key
  }, [open, items, userSelectedKey])

  const selectedItem = useMemo(
    () => items.find((item) => item.key === selectedValue) ?? items[0] ?? null,
    [items, selectedValue],
  )

  function handleInputKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === 'Tab' && !commandsOnly) {
      event.preventDefault()
      const idx = SPOTLIGHT_FILTERS.findIndex((f) => f.id === activeFilter)
      const next =
        (idx + (event.shiftKey ? -1 : 1) + SPOTLIGHT_FILTERS.length) % SPOTLIGHT_FILTERS.length
      handleFilterChange(SPOTLIGHT_FILTERS[next]!.id)
      return
    }
    if (
      (event.metaKey || event.ctrlKey) &&
      event.key === 'Enter' &&
      !commandsOnly &&
      trimmed.length > 0
    ) {
      event.preventDefault()
      escalateToAsk(trimmed)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : handleClose())}>
      <DialogContent
        className="w-[92vw] max-w-[840px] rounded-[22px]"
        aria-label="Search records or run a command"
      >
        <VisuallyHidden.Root>
          <DialogTitle>Command palette</DialogTitle>
        </VisuallyHidden.Root>
        <Command
          shouldFilter={false}
          value={selectedValue}
          onValueChange={(value) => setUserSelectedKey(value)}
          className="bg-transparent"
        >
          <div className="flex items-center gap-2.5 border-b border-border/70 px-4">
            <Search aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <CommandInput
              ref={inputRef}
              // eslint-disable-next-line jsx-a11y/no-autofocus
              autoFocus
              value={query}
              onValueChange={handleQueryChange}
              onKeyDown={handleInputKeyDown}
              placeholder="Search records or run a command…"
              className="py-3 text-base"
            />
            <kbd className={cn(keycapClass, 'shrink-0 select-none')}>
              {trimmed.length > 0 && !commandsOnly ? '⌘↵ Ask' : 'Esc'}
            </kbd>
          </div>

          {!commandsOnly ? (
            <div className="scrollbar-none overflow-x-auto border-b border-border/65 bg-foreground/[0.025] px-3 py-1.5">
              <div
                role="group"
                aria-label="Filter results by type"
                className="lb-segmented-track inline-flex items-center"
              >
                {SPOTLIGHT_FILTERS.map((filter) => {
                  const active = activeFilter === filter.id
                  const count = trimmed.length > 0 ? filterCounts[filter.id] : 0
                  return (
                    <button
                      key={filter.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        handleFilterChange(filter.id)
                        inputRef.current?.focus()
                      }}
                      className={cn(
                        'lb-segmented-item inline-flex shrink-0 cursor-default select-none items-center gap-1.5 px-2.5 py-1 text-xs font-medium',
                        active && 'lb-segmented-item-active',
                      )}
                    >
                      <span>{filter.label}</span>
                      {trimmed.length > 0 && count > 0 ? (
                        <span className="lb-tabular font-mono text-[10px] text-muted-foreground">
                          {count}
                        </span>
                      ) : null}
                    </button>
                  )
                })}
              </div>
            </div>
          ) : null}

          <div className="flex min-h-[min(360px,50vh)] max-h-[min(460px,60vh)] min-w-0">
            <div className="flex min-h-0 min-w-0 flex-1 flex-col md:w-[54%] md:flex-none">
              {!commandsOnly && trimmed.length > 0 ? (
                <div className="border-b border-border/60 p-1.5">
                  <button
                    type="button"
                    onClick={() => escalateToAsk(trimmed)}
                    className="flex w-full cursor-default select-none items-center gap-2.5 rounded-lg border border-primary/20 bg-accent/55 px-2.5 py-2 text-left text-xs text-foreground transition-colors hover:bg-accent/80"
                  >
                    <Sparkles aria-hidden className="size-3.5 shrink-0 text-primary" />
                    <span className="min-w-0 flex-1 truncate">
                      <span className="font-medium text-primary">Ask Brain:</span>{' '}
                      <span className="text-foreground">“{trimmed}”</span>
                    </span>
                    <kbd className={cn(keycapClass, 'shrink-0 bg-background/70')}>⌘↵</kbd>
                  </button>
                </div>
              ) : null}

              <CommandList className="max-h-none flex-1 p-1.5">
                {items.length === 0 && !waitingForRecords ? (
                  <CommandEmpty>
                    {trimmed.length === 0 && activeFilter !== 'all'
                      ? `Type to search ${SPOTLIGHT_FILTERS.find((f) => f.id === activeFilter)?.label.toLowerCase() ?? 'records'}…`
                      : 'No matches'}
                  </CommandEmpty>
                ) : null}
                {!commandsOnly && trimmed.length > 0 && recordItems.length > 0 ? (
                  <CommandGroup heading="Records">
                    {recordItems.map((item) => {
                      const Icon = iconForHit(item.hit.kind, item.hit.subtitle)
                      const projectDot =
                        item.hit.kind === 'project' ? getProjectColor(item.label).dot : null
                      return (
                        <CommandItem
                          key={item.key}
                          value={item.key}
                          onSelect={item.run}
                          className="items-start gap-2.5 py-1.5 data-[selected=true]:bg-foreground/[0.07]"
                        >
                          <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center text-muted-foreground">
                            {projectDot ? (
                              <span
                                aria-hidden
                                className={cn('size-2.5 rounded-full', projectDot)}
                              />
                            ) : (
                              <Icon aria-hidden className="size-3.5" />
                            )}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="flex min-w-0 items-baseline justify-between gap-2">
                              <span className="truncate font-medium text-foreground">
                                {item.label}
                              </span>
                              {item.meta ? (
                                <span className="shrink-0 truncate text-[11px] text-muted-foreground">
                                  {item.meta}
                                </span>
                              ) : null}
                            </span>
                            {item.snippet ? <PaletteSnippet text={item.snippet} /> : null}
                          </span>
                        </CommandItem>
                      )
                    })}
                  </CommandGroup>
                ) : null}
                {commandItems.length > 0 ? (
                  <CommandGroup heading="Commands">
                    {commandItems.map((item) => (
                      <CommandItem
                        key={item.key}
                        value={item.key}
                        onSelect={item.run}
                        className="gap-2.5 py-1.5 data-[selected=true]:bg-foreground/[0.07]"
                      >
                        <Terminal aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 flex-1 truncate">{item.label}</span>
                        {item.hint ? <kbd className={keycapClass}>{item.hint}</kbd> : null}
                      </CommandItem>
                    ))}
                  </CommandGroup>
                ) : null}
              </CommandList>
            </div>

            <div
              aria-label="Record preview"
              className="hidden min-h-0 flex-1 flex-col border-l border-border/70 bg-foreground/[0.025] md:flex"
            >
              <SpotlightPreviewPane
                selectedItem={selectedItem}
                query={trimmed}
                onAskBrain={escalateToAsk}
              />
            </div>
          </div>

          <div className="flex select-none items-center justify-between gap-3 border-t border-border/70 bg-foreground/[0.025] px-4 py-2 text-[11px] text-muted-foreground">
            <div className="flex items-center gap-3">
              <span className="inline-flex items-center gap-1">
                <kbd className={keycapClass}>↑↓</kbd>
                <span>Navigate</span>
              </span>
              <span className="inline-flex items-center gap-1">
                <kbd className={keycapClass}>↵</kbd>
                <span>Open</span>
              </span>
              <span className="hidden items-center gap-1 sm:inline-flex">
                <kbd className={keycapClass}>Tab</kbd>
                <span>Filter</span>
              </span>
            </div>
            <span className="inline-flex items-center gap-1">
              <kbd className={keycapClass}>⌘↵</kbd>
              <span>Ask Brain</span>
            </span>
          </div>
        </Command>
      </DialogContent>
    </Dialog>
  )
}
