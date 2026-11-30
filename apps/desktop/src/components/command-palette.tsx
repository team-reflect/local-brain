import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import {
  Building2,
  Calendar,
  CheckSquare,
  CornerDownLeft,
  FileText,
  Folder,
  Mail,
  MessageSquare,
  Paperclip,
  Phone,
  Search,
  Sparkles,
  Terminal,
  User,
} from 'lucide-react'
import { VisuallyHidden } from 'radix-ui'
import {
  sanitizeSnippet,
  type RecordKind,
  type RecordPreview,
  type RecordPreviewKind,
  type SearchHit,
} from '@local-brain/core'
import { listCommands } from '../lib/commands/registry'
import type { CommandContext } from '../lib/commands/types'
import { getProjectColor } from '../lib/project-colors'
import { usePaletteSearch, usePersonEmails, usePersonPhones, useRecordPreview } from '../lib/queries'
import { keycapClass } from '../lib/ui'
import { cn } from '../lib/utils'
import { routeForRecord } from '../routing/route'
import { CopyChip, InitialsAvatar } from './detail-fields'
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from './ui/command'
import { Dialog, DialogContent, DialogTitle } from './ui/dialog'

/** Window event and sessionStorage key for handing off instant Ask queries to Chat. */
export const ASK_QUERY_EVENT = 'local-brain:ask-query'
export const ASK_QUERY_STORAGE_KEY = 'local-brain:ask-query'

type SpotlightFilter = 'all' | 'people' | 'tasks' | 'emails' | 'notes' | 'events' | 'projects'

const SPOTLIGHT_FILTERS: ReadonlyArray<{ id: SpotlightFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'people', label: 'People' },
  { id: 'tasks', label: 'Tasks' },
  { id: 'emails', label: 'Emails' },
  { id: 'notes', label: 'Notes' },
  { id: 'events', label: 'Events' },
  { id: 'projects', label: 'Projects' },
]

interface PaletteRecordItem {
  type: 'record'
  key: string
  hit: SearchHit
  label: string
  meta: string | null
  snippet: string | null
  run: () => void
}

interface PaletteCommandItem {
  type: 'command'
  key: string
  label: string
  hint: string | null
  run: () => void
}

type PaletteItem = PaletteRecordItem | PaletteCommandItem

const KIND_LABEL: Record<string, string> = {
  person: 'Person',
  organization: 'Organization',
  project: 'Project',
  task: 'Task',
  document: 'Document',
  interaction: 'Interaction',
  asset: 'File',
}

const isEmailSubtitle = (s: string | null | undefined): boolean =>
  Boolean(s && /^(email|gmail|mail|message)$/i.test(s.trim()))
const isEventSubtitle = (s: string | null | undefined): boolean =>
  Boolean(s && /^(event|meeting|calendar|call)$/i.test(s.trim()))
const isPreviewKind = (kind: RecordKind): kind is RecordPreviewKind => kind !== 'memory'

function matchesFilter(hit: SearchHit, filter: SpotlightFilter): boolean {
  switch (filter) {
    case 'all': return true
    case 'people': return hit.kind === 'person'
    case 'tasks': return hit.kind === 'task'
    case 'emails': return hit.kind === 'interaction' && isEmailSubtitle(hit.subtitle)
    case 'notes': return hit.kind === 'document'
    case 'events': return hit.kind === 'interaction' && isEventSubtitle(hit.subtitle)
    case 'projects': return hit.kind === 'project'
  }
}

function formatSubtitleToken(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (trimmed.includes(' ') || /[A-Z]/.test(trimmed)) return trimmed
  const normalized = trimmed.replace(/_/g, ' ')
  return normalized.charAt(0).toUpperCase() + normalized.slice(1)
}

function recordRowMeta(hit: SearchHit): string | null {
  const raw = hit.subtitle ? sanitizeSnippet(hit.subtitle, { maxLength: 60 }) : ''
  return raw ? formatSubtitleToken(raw) : (KIND_LABEL[hit.kind] ?? hit.kind)
}

function iconForHit(kind: RecordKind, subtitle: string | null): ComponentType<{ className?: string }> {
  switch (kind) {
    case 'person': return User
    case 'organization': return Building2
    case 'project': return Folder
    case 'task': return CheckSquare
    case 'document': return FileText
    case 'interaction': return isEmailSubtitle(subtitle) ? Mail : isEventSubtitle(subtitle) ? Calendar : MessageSquare
    case 'asset': return Paperclip
    case 'memory': return Sparkles
  }
}

function formatShortDate(iso: string | null | undefined): string | null {
  if (!iso) return null
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return /^(\d{4}-\d{2}-\d{2})/.exec(iso)?.[1] ?? null
  const sameYear = parsed.getFullYear() === new Date().getFullYear()
  return parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) })
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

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
  const [selectedValue, setSelectedValue] = useState('')
  const autoSelectedValue = useRef('')
  const inputRef = useRef<HTMLInputElement>(null)
  const trimmed = query.trim()
  const commandsOnly = trimmed.startsWith('>')
  const search = usePaletteSearch(open && !commandsOnly ? query : '')

  useEffect(() => {
    if (open) {
      autoSelectedValue.current = ''
      setQuery('')
      setActiveFilter('all')
      setSelectedValue('')
    }
  }, [open])

  useEffect(() => {
    autoSelectedValue.current = ''
    setSelectedValue('')
  }, [query, activeFilter])

  const escalateToAsk = useCallback((question: string): void => {
    const cleaned = question.trim()
    if (!cleaned) return
    onClose()
    if (typeof window !== 'undefined') {
      try { window.sessionStorage.setItem(ASK_QUERY_STORAGE_KEY, cleaned) } catch { /* ignore */ }
    }
    context.navigate({ kind: 'chat' })
    if (typeof window !== 'undefined') {
      window.history.replaceState(window.history.state, '', `/chat?q=${encodeURIComponent(cleaned)}`)
      window.dispatchEvent(new CustomEvent<string>(ASK_QUERY_EVENT, { detail: cleaned }))
    }
  }, [context, onClose])

  const commandItems = useMemo<PaletteCommandItem[]>(() => {
    if (!commandsOnly && activeFilter !== 'all') return []
    const needle = (commandsOnly ? trimmed.slice(1) : trimmed).trim().toLowerCase()
    const all = listCommands()
    const matched = needle
      ? all.filter((c) => c.title.toLowerCase().includes(needle) || (c.keywords ?? []).some((k) => k.includes(needle)))
      : all
    return matched.map((command) => ({
      type: 'command',
      key: `command:${command.id}`,
      label: command.title,
      hint: command.keybinding ?? null,
      run: () => {
        onClose()
        void command.run(context)
      },
    }))
  }, [activeFilter, commandsOnly, trimmed, context, onClose])

  const allHits = useMemo(() => search.data ?? [], [search.data])

  const filterCounts = useMemo(() => {
    const counts: Record<SpotlightFilter, number> = {
      all: allHits.length, people: 0, tasks: 0, emails: 0, notes: 0, events: 0, projects: 0,
    }
    for (const hit of allHits) {
      if (hit.kind === 'person') counts.people += 1
      else if (hit.kind === 'task') counts.tasks += 1
      else if (hit.kind === 'document') counts.notes += 1
      else if (hit.kind === 'project') counts.projects += 1
      else if (hit.kind === 'interaction') {
        if (isEmailSubtitle(hit.subtitle)) counts.emails += 1
        if (isEventSubtitle(hit.subtitle)) counts.events += 1
      }
    }
    return counts
  }, [allHits])

  const recordItems = useMemo<PaletteRecordItem[]>(() => {
    return allHits
      .filter((hit) => matchesFilter(hit, activeFilter))
      .map((hit) => {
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
            onClose()
            if (route) context.navigate(route)
          },
        }
      })
  }, [allHits, activeFilter, context, onClose])

  const items = useMemo<PaletteItem[]>(() => {
    if (commandsOnly || trimmed.length === 0) return commandItems
    return [...recordItems, ...commandItems]
  }, [commandsOnly, trimmed.length, recordItems, commandItems])

  const itemKey = items.map((item) => item.key).join('\n')
  const waitingForRecords = !commandsOnly && trimmed.length > 0 && recordItems.length === 0 && search.isFetching

  useEffect(() => {
    setSelectedValue((value) => {
      if (!open || items.length === 0) {
        autoSelectedValue.current = ''
        return ''
      }
      if (!items.some((item) => item.key === value)) {
        const next = items[0]!.key
        autoSelectedValue.current = next
        return next
      }
      if (!commandsOnly && trimmed.length > 0 && recordItems.length > 0 && value.startsWith('command:') && autoSelectedValue.current === value) {
        const next = recordItems[0]!.key
        autoSelectedValue.current = next
        return next
      }
      return value
    })
  }, [open, itemKey, commandsOnly, trimmed.length, recordItems, items])

  const selectedItem = useMemo(
    () => items.find((item) => item.key === selectedValue) ?? items[0] ?? null,
    [items, selectedValue],
  )

  function handleInputKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === 'Tab' && !commandsOnly) {
      event.preventDefault()
      const idx = SPOTLIGHT_FILTERS.findIndex((f) => f.id === activeFilter)
      const next = (idx + (event.shiftKey ? -1 : 1) + SPOTLIGHT_FILTERS.length) % SPOTLIGHT_FILTERS.length
      setActiveFilter(SPOTLIGHT_FILTERS[next]!.id)
      return
    }
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !commandsOnly && trimmed.length > 0) {
      event.preventDefault()
      escalateToAsk(trimmed)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent
        className="w-[92vw] max-w-[840px] rounded-2xl"
        aria-label="Search records or run a command"
      >
        <VisuallyHidden.Root>
          <DialogTitle>Command palette</DialogTitle>
        </VisuallyHidden.Root>
        <Command
          shouldFilter={false}
          value={selectedValue}
          onValueChange={(value) => {
            autoSelectedValue.current = ''
            setSelectedValue(value)
          }}
          className="bg-transparent"
        >
          <div className="flex items-center gap-2.5 border-b border-border/70 px-4">
            <Search aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <CommandInput
              ref={inputRef}
              // eslint-disable-next-line jsx-a11y/no-autofocus
              autoFocus
              value={query}
              onValueChange={setQuery}
              onKeyDown={handleInputKeyDown}
              placeholder="Search records or run a command…"
              className="py-3.5 text-[14px]"
            />
            <kbd className={cn(keycapClass, 'shrink-0 select-none')}>
              {trimmed.length > 0 && !commandsOnly ? '⌘↵ Ask' : 'Esc'}
            </kbd>
          </div>

          {!commandsOnly ? (
            <div className="scrollbar-none overflow-x-auto border-b border-border/65 bg-foreground/[0.025] px-3 py-1.5">
              <div
                role="tablist"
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
                      role="tab"
                      aria-selected={active}
                      onClick={() => {
                        setActiveFilter(filter.id)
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

          <div className="flex min-h-[360px] max-h-[460px] min-w-0">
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
                      const projectDot = item.hit.kind === 'project' ? getProjectColor(item.label).dot : null
                      return (
                        <CommandItem
                          key={item.key}
                          value={item.key}
                          onSelect={item.run}
                          className="items-start gap-2.5 py-2 data-[selected=true]:bg-foreground/[0.07]"
                        >
                          <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center text-muted-foreground">
                            {projectDot ? <span aria-hidden className={cn('size-2.5 rounded-full', projectDot)} /> : <Icon aria-hidden className="size-3.5" />}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="flex min-w-0 items-baseline justify-between gap-2">
                              <span className="truncate font-medium text-foreground">{item.label}</span>
                              {item.meta ? <span className="shrink-0 truncate text-[11px] text-muted-foreground">{item.meta}</span> : null}
                            </span>
                            {item.snippet ? <Snippet text={item.snippet} /> : null}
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
              <SpotlightPreviewPane selectedItem={selectedItem} query={trimmed} onAskBrain={escalateToAsk} />
            </div>
          </div>

          <div className="flex select-none items-center justify-between gap-3 border-t border-border/70 bg-foreground/[0.025] px-4 py-2 text-[11px] text-muted-foreground">
            <div className="flex items-center gap-3">
              <span className="inline-flex items-center gap-1"><kbd className={keycapClass}>↑↓</kbd><span>Navigate</span></span>
              <span className="inline-flex items-center gap-1"><kbd className={keycapClass}>↵</kbd><span>Open</span></span>
              <span className="hidden items-center gap-1 sm:inline-flex"><kbd className={keycapClass}>Tab</kbd><span>Filter</span></span>
            </div>
            <span className="inline-flex items-center gap-1"><kbd className={keycapClass}>⌘↵</kbd><span>Ask Brain</span></span>
          </div>
        </Command>
      </DialogContent>
    </Dialog>
  )
}

function Snippet({ text }: { text: string }): ReactNode {
  return (
    <span className="mt-0.5 block truncate text-xs text-muted-foreground">
      {text.split(/(\[[^\]]+\])/g).map((part, index) => {
        const highlighted = part.startsWith('[') && part.endsWith(']')
        return (
          <span key={`${part}:${index}`} className={cn(highlighted && 'rounded-sm bg-accent px-0.5 text-foreground')}>
            {highlighted ? part.slice(1, -1) : part}
          </span>
        )
      })}
    </span>
  )
}

function SpotlightPreviewPane({
  selectedItem,
  query,
  onAskBrain,
}: {
  selectedItem: PaletteItem | null
  query: string
  onAskBrain: (question: string) => void
}): ReactNode {
  if (!selectedItem) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
        <Sparkles aria-hidden className="size-5 text-muted-foreground/70" />
        <p className="text-xs font-medium text-foreground">Instant Recall</p>
        <p className="text-xs text-muted-foreground">
          {query ? 'No matching local records. Press ⌘↵ to ask your brain.' : 'Search across people, emails, notes, events, tasks, and projects.'}
        </p>
        {query ? (
          <button
            type="button"
            onClick={() => onAskBrain(query)}
            className="mt-2 inline-flex cursor-default select-none items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.22),0_1px_2px_rgba(0,0,0,0.12)] transition-[background-color,transform] duration-100 hover:bg-primary/90 active:scale-[0.985]"
          >
            <Sparkles aria-hidden className="size-3.5" />
            <span>Ask Brain</span>
          </button>
        ) : null}
      </div>
    )
  }

  if (selectedItem.type === 'command') {
    return (
      <div className="flex flex-1 flex-col justify-between p-5">
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Terminal aria-hidden className="size-3.5" />
            <span>Command</span>
          </div>
          <h3 className="text-sm font-semibold text-foreground">{selectedItem.label}</h3>
          {selectedItem.hint ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span>Shortcut</span>
              <kbd className={keycapClass}>{selectedItem.hint}</kbd>
            </div>
          ) : null}
          <p className="text-xs leading-5 text-muted-foreground">
            Type to search people, tasks, emails, notes, events, and projects — or press <kbd className={keycapClass}>Tab</kbd> to filter.
          </p>
        </div>
        <div className="flex items-center justify-end border-t border-border/60 pt-3">
          <button
            type="button"
            onClick={selectedItem.run}
            className="inline-flex cursor-default select-none items-center gap-1.5 rounded-md border border-border/75 bg-card/70 px-2.5 py-1 text-xs font-medium text-foreground transition-[background-color,transform] duration-100 hover:bg-foreground/[0.06] active:scale-[0.985]"
          >
            <span>Run</span>
            <CornerDownLeft aria-hidden className="size-3 text-muted-foreground" />
          </button>
        </div>
      </div>
    )
  }

  return <RecordPreviewCard item={selectedItem} />
}

function RecordPreviewCard({ item }: { item: PaletteRecordItem }): ReactNode {
  const previewKind = isPreviewKind(item.hit.kind) ? item.hit.kind : null
  const previewQuery = useRecordPreview(previewKind, previewKind ? item.hit.id : null)
  const preview = previewQuery.data ?? null
  const copyPayload = useMemo(() => buildPreviewCopyText(item, preview), [item, preview])

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto p-5">
        {preview ? <PreviewBody preview={preview} /> : <PreviewFallback item={item} loading={previewQuery.isPending} />}
      </div>
      <div className="flex items-center justify-between gap-2 border-t border-border/70 px-4 py-2.5">
        <CopyChip value={copyPayload.text} label={copyPayload.label} className="py-1" />
        <button
          type="button"
          onClick={item.run}
          className="inline-flex cursor-default select-none items-center gap-1.5 rounded-md bg-primary px-3 py-1 text-xs font-medium text-primary-foreground shadow-[inset_0_1px_0_rgba(255,255,255,0.22),0_1px_2px_rgba(0,0,0,0.12)] transition-[background-color,transform] duration-100 hover:bg-primary/90 active:scale-[0.985]"
        >
          <span>Open</span>
          <CornerDownLeft aria-hidden className="size-3" />
        </button>
      </div>
    </div>
  )
}

function PreviewFallback({ item, loading }: { item: PaletteRecordItem; loading: boolean }): ReactNode {
  const Icon = iconForHit(item.hit.kind, item.hit.subtitle)
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <Icon aria-hidden className="size-3.5" />
        <span>{item.meta ?? KIND_LABEL[item.hit.kind] ?? item.hit.kind}</span>
      </div>
      <h3 className="text-sm font-semibold leading-snug text-foreground">{item.label}</h3>
      {item.snippet ? (
        <p className="text-xs leading-5 text-muted-foreground">{item.snippet.replace(/\[([^\]]+)\]/g, '$1')}</p>
      ) : loading ? (
        <p className="text-xs text-muted-foreground">Loading preview…</p>
      ) : null}
    </div>
  )
}

function PreviewBody({ preview }: { preview: RecordPreview }): ReactNode {
  if (preview.kind === 'person') return <PersonPreviewContent preview={preview} />

  if (preview.kind === 'organization') {
    const { record, links } = preview
    const location = record.location ?? ([record.hqCity, record.hqCountry].filter(Boolean).join(', ') || null)
    return (
      <div className="flex flex-col gap-3.5">
        <div className="flex items-start gap-3">
          <InitialsAvatar name={record.name} size="lg" />
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-sm font-semibold text-foreground">{record.name}</h3>
            {preview.subtitle ? <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{preview.subtitle}</p> : null}
          </div>
        </div>
        {record.domain ? <CopyChip value={record.domain} /> : null}
        <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
          {record.industry ? <span>{record.industry}</span> : null}
          {location ? <span>{location}</span> : null}
          {links.people.length > 0 ? <span className="lb-tabular"><strong className="font-medium text-foreground">{links.people.length}</strong> people</span> : null}
        </div>
        {preview.summary ? <p className="text-xs leading-5 text-foreground/85">{preview.summary}</p> : null}
      </div>
    )
  }

  if (preview.kind === 'project') {
    const { record, links } = preview
    const targetDate = formatShortDate(record.targetDate)
    return (
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <span aria-hidden className={cn('size-2.5 shrink-0 rounded-full', getProjectColor(record.name).dot)} />
          <h3 className="truncate text-sm font-semibold text-foreground">{record.name}</h3>
          <span className="rounded-md bg-secondary px-2 py-0.5 text-[11px] font-medium text-muted-foreground">{formatSubtitleToken(record.status)}</span>
        </div>
        <div className="lb-tabular flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
          <span><strong className="font-medium text-foreground">{links.tasks.length}</strong> tasks</span>
          <span><strong className="font-medium text-foreground">{links.people.length}</strong> people</span>
          {targetDate ? <span>Target {targetDate}</span> : null}
        </div>
        {preview.summary ? <p className="text-xs leading-5 text-foreground/85">{preview.summary}</p> : null}
      </div>
    )
  }

  if (preview.kind === 'task') {
    const { record, links } = preview
    const project = links.projects[0]
    const projectColor = project ? getProjectColor(project.title) : null
    const dueDate = formatShortDate(record.dueAt ?? record.scheduledFor)
    return (
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="inline-flex items-center gap-1 rounded-md bg-secondary px-2 py-0.5 font-medium text-foreground">
            <CheckSquare aria-hidden className="size-3 text-muted-foreground" />
            <span>{formatSubtitleToken(record.status)}</span>
          </span>
          {project && projectColor ? (
            <span className={cn('inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 font-medium', projectColor.badge)}>
              <span aria-hidden className={cn('size-1.5 rounded-full', projectColor.dot)} />
              <span>{project.title}</span>
            </span>
          ) : null}
          {record.priority !== null ? <span className="rounded-md bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">P{record.priority}</span> : null}
        </div>
        <h3 className="text-sm font-semibold leading-snug text-foreground">{record.title}</h3>
        {dueDate ? <p className="lb-tabular text-xs text-muted-foreground">Due <strong className="font-medium text-foreground">{dueDate}</strong></p> : null}
        {preview.summary ? <p className="text-xs leading-5 text-foreground/85">{preview.summary}</p> : null}
        <LinkedChips labels={[...links.people.slice(0, 3).map((p) => p.title), ...links.documents.slice(0, 2).map((d) => d.title)]} />
      </div>
    )
  }

  if (preview.kind === 'asset') {
    const { asset, linkedRecords } = preview.record
    return (
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Paperclip aria-hidden className="size-3.5" />
          <span>{asset.mimeType ?? asset.kind}</span>
          <span className="lb-tabular font-mono">{formatByteSize(asset.byteSize)}</span>
        </div>
        <h3 className="text-sm font-semibold break-all text-foreground">{preview.title}</h3>
        {preview.summary ? <p className="text-xs leading-5 text-muted-foreground">{preview.summary}</p> : null}
        <LinkedChips labels={linkedRecords.slice(0, 4).map((l) => l.title)} />
      </div>
    )
  }

  // Document or Interaction (Email / Note / Event)
  const isInteraction = preview.kind === 'interaction'
  const badgeLabel = formatSubtitleToken(preview.record.kind ?? (isInteraction ? 'Interaction' : 'Document'))
  const Icon = iconForHit(preview.kind, preview.record.kind)
  const dateLabel = formatShortDate(
    isInteraction
      ? (preview.record.occurredAt ?? preview.date)
      : (preview.record.occurredAt ?? preview.record.authoredAt ?? preview.record.updatedAt),
  )
  const bodyPreview = sanitizeSnippet(preview.record.summary || preview.record.bodyText, { maxLength: 420 }) || preview.summary
  const linkedLabels = isInteraction
    ? [...preview.links.projects.slice(0, 3).map((p) => p.title), ...preview.links.tasks.slice(0, 2).map((t) => t.title)]
    : [...preview.links.people.slice(0, 3).map((p) => p.title), ...preview.links.projects.slice(0, 3).map((p) => p.title)]

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-1 rounded-md bg-secondary px-2 py-0.5 font-medium text-foreground">
          <Icon aria-hidden className="size-3" />
          <span>{badgeLabel}</span>
        </span>
        {dateLabel ? <span className="lb-tabular font-mono">{dateLabel}</span> : null}
        {isInteraction && preview.record.location ? <span className="truncate">{preview.record.location}</span> : null}
      </div>
      <h3 className="text-sm font-semibold leading-snug text-foreground">{preview.title}</h3>
      {isInteraction && preview.participants.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {preview.participants.slice(0, 4).map((p) => (
            <span key={p.id} className="rounded-full bg-secondary/70 px-2 py-0.5 text-[11px] text-foreground">{p.fullName}</span>
          ))}
          {preview.participants.length > 4 ? <span className="text-[11px] text-muted-foreground">+{preview.participants.length - 4}</span> : null}
        </div>
      ) : null}
      {bodyPreview ? <p className="text-xs leading-5 text-foreground/85">{bodyPreview}</p> : null}
      <LinkedChips labels={linkedLabels} />
    </div>
  )
}

function PersonPreviewContent({ preview }: { preview: Extract<RecordPreview, { kind: 'person' }> }): ReactNode {
  const { record, links } = preview
  const emailsQuery = usePersonEmails(record.id)
  const phonesQuery = usePersonPhones(record.id)
  const lastSeen = formatShortDate(record.lastSeenAt)
  const location = record.location ?? ([record.city, record.country].filter(Boolean).join(', ') || null)

  const emails = useMemo(() => {
    const seen = new Set<string>()
    return [record.primaryEmail, ...(emailsQuery.data ?? []).map((r) => r.email)]
      .filter((v): v is string => Boolean(v?.trim()))
      .filter((v) => { const k = v.trim().toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true })
      .slice(0, 2)
  }, [emailsQuery.data, record.primaryEmail])

  const phones = useMemo(() => {
    const seen = new Set<string>()
    return [record.primaryPhone, ...(phonesQuery.data ?? []).map((r) => r.phone)]
      .filter((v): v is string => Boolean(v?.trim()))
      .filter((v) => { const k = v.replace(/\s+/g, ''); if (seen.has(k)) return false; seen.add(k); return true })
      .slice(0, 2)
  }, [phonesQuery.data, record.primaryPhone])

  const filledStrength = record.relationshipStrength !== null ? Math.max(0, Math.min(5, Math.round(record.relationshipStrength))) : null

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-start gap-3">
        <InitialsAvatar name={record.fullName} size="lg" />
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm font-semibold text-foreground">{record.fullName}</h3>
          {preview.subtitle ? <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{preview.subtitle}</p> : null}
        </div>
      </div>

      {emails.length > 0 || phones.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          {emails.map((email) => (
            <div key={email} className="flex items-center gap-1.5">
              <Mail aria-hidden className="size-3 shrink-0 text-muted-foreground" />
              <CopyChip value={email} />
            </div>
          ))}
          {phones.map((phone) => (
            <div key={phone} className="flex items-center gap-1.5">
              <Phone aria-hidden className="size-3 shrink-0 text-muted-foreground" />
              <CopyChip value={phone} />
            </div>
          ))}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
        {lastSeen ? <span className="lb-tabular">Last seen <strong className="font-medium text-foreground">{lastSeen}</strong></span> : null}
        {filledStrength !== null ? (
          <span className="inline-flex items-center gap-1" aria-label={`Strength ${filledStrength} of 5`}>
            <span>Strength</span>
            <span className="inline-flex items-center gap-0.5">
              {[1, 2, 3, 4, 5].map((i) => (
                <span key={i} className={cn('size-1.5 rounded-full', i <= filledStrength ? 'bg-primary' : 'bg-border')} />
              ))}
            </span>
          </span>
        ) : null}
        {location ? <span className="truncate">{location}</span> : null}
      </div>

      {preview.summary ? <p className="text-xs leading-5 text-foreground/90">{preview.summary}</p> : null}
      <LinkedChips labels={[...links.organizations.slice(0, 2).map((o) => o.title), ...links.projects.slice(0, 3).map((p) => p.title)]} />
    </div>
  )
}

function LinkedChips({ labels }: { labels: readonly string[] }): ReactNode {
  if (labels.length === 0) return null
  return (
    <div className="flex flex-wrap gap-1.5 pt-1">
      {labels.map((label, index) => (
        <span key={`${label}:${index}`} className="inline-flex max-w-full items-center rounded-md border border-border/70 bg-background/70 px-2 py-0.5 text-[11px] text-muted-foreground">
          <span className="truncate">{label}</span>
        </span>
      ))}
    </div>
  )
}

function buildPreviewCopyText(item: PaletteRecordItem, preview: RecordPreview | null): { text: string; label: string } {
  if (preview?.kind === 'person') {
    if (preview.record.primaryPhone) return { text: preview.record.primaryPhone, label: 'Copy phone' }
    if (preview.record.primaryEmail) return { text: preview.record.primaryEmail, label: 'Copy email' }
  }
  const text = preview?.summary
    ? `${preview.title}\n${preview.summary}`
    : item.snippet
      ? `${item.label}\n${item.snippet.replace(/\[([^\]]+)\]/g, '$1')}`
      : item.label
  return { text, label: 'Copy' }
}
