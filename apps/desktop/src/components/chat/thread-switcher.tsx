import { useMemo, useState, type ReactNode } from 'react'
import {
  Check,
  ChevronDown,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Plus,
  Search,
  Trash2,
} from 'lucide-react'
import type { ChatConversation } from '@local-brain/core'
import { formatLastSeen } from '../../lib/date-format'
import { cn } from '../../lib/utils'
import { Button } from '../button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu'
import { Input } from '../ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import { ThreadDeleteDialog } from './thread-delete-dialog'
import { ThreadRenameDialog } from './thread-rename-dialog'

function formatThreadDate(iso: string): string {
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return ''
  const diffDays = Math.floor((Date.now() - parsed.getTime()) / 86_400_000)
  if (diffDays <= 0) {
    return parsed.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
  }
  return formatLastSeen(iso) ?? ''
}

/**
 * Top-bar thread switcher (`Threads ▾` popover + `+ New` button) replacing the
 * permanent left conversation rail so Ask has a calm, centered reading lane.
 */
export function ThreadSwitcher({
  activeId,
  conversations,
  deleting,
  renaming = false,
  onNew,
  onOpen,
  onRename,
  onDelete,
}: {
  activeId: string | undefined
  conversations: ChatConversation[]
  deleting: boolean
  renaming?: boolean
  onNew: () => void
  onOpen: (id: string) => void
  onRename?: (id: string, title: string) => Promise<void>
  onDelete: (id: string) => Promise<void>
}): ReactNode {
  const [popoverOpen, setPopoverOpen] = useState(false)
  const [filter, setFilter] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<ChatConversation | null>(null)
  const [renameTarget, setRenameTarget] = useState<ChatConversation | null>(null)

  const activeConversation = useMemo(
    () => conversations.find((item) => item.id === activeId) ?? null,
    [activeId, conversations],
  )

  const filteredConversations = useMemo(() => {
    const needle = filter.trim().toLowerCase()
    if (!needle) return conversations
    return conversations.filter((item) =>
      (item.title ?? 'Untitled').toLowerCase().includes(needle),
    )
  }, [conversations, filter])

  function handleSelectConversation(id: string): void {
    setPopoverOpen(false)
    onOpen(id)
  }

  function handleNew(): void {
    setPopoverOpen(false)
    onNew()
  }

  const triggerTitle = activeConversation?.title?.trim() || null

  return (
    <>
      <div className="mx-auto flex w-full max-w-3xl shrink-0 items-center justify-between gap-3 pb-3">
        <div className="flex min-w-0 items-center gap-2">
          <Popover
            open={popoverOpen}
            onOpenChange={(next) => {
              setPopoverOpen(next)
              if (!next) setFilter('')
            }}
          >
            <PopoverTrigger asChild>
              <Button
                variant="outline"
                size="sm"
                aria-label="Threads"
                className="h-8 max-w-[260px] rounded-lg border-border/80 px-2.5 text-xs shadow-2xs sm:max-w-[360px]"
              >
                <MessageSquare aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate">{triggerTitle ?? 'Threads'}</span>
                {conversations.length > 0 && !triggerTitle ? (
                  <span className="tabular-nums rounded-full bg-secondary px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground">
                    {conversations.length}
                  </span>
                ) : null}
                <ChevronDown aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-80 gap-0 overflow-hidden p-0">
              <div className="flex items-center gap-2 border-b border-border px-3 py-1.5">
                <Search aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <Input
                  type="text"
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                  placeholder="Search threads…"
                  aria-label="Search threads"
                  className="h-7 border-0 bg-transparent px-0 text-xs shadow-none focus-visible:ring-0"
                />
              </div>

              <nav
                aria-label="Recent threads"
                className="flex max-h-72 flex-col gap-0.5 overflow-y-auto p-1.5"
              >
                {filteredConversations.length === 0 ? (
                  <p className="px-2.5 py-6 text-center text-xs text-muted-foreground">
                    {conversations.length === 0 ? 'No threads yet' : 'No matching threads'}
                  </p>
                ) : (
                  filteredConversations.map((conversation) => {
                    const active = conversation.id === activeId
                    const title = conversation.title ?? 'Untitled'
                    const updated = formatThreadDate(conversation.updatedAt)
                    return (
                      <div
                        key={conversation.id}
                        className={cn(
                          'group flex items-center gap-1 rounded-md transition-colors',
                          active
                            ? 'bg-secondary text-foreground'
                            : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground',
                        )}
                      >
                        <button
                          type="button"
                          onClick={() => handleSelectConversation(conversation.id)}
                          className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left text-xs"
                        >
                          <span className="flex size-3.5 shrink-0 items-center justify-center">
                            {active ? <Check aria-hidden className="size-3 text-primary" /> : null}
                          </span>
                          <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                            {title}
                          </span>
                          {updated ? (
                            <span className="tabular-nums shrink-0 font-mono text-[10px] text-muted-foreground">
                              {updated}
                            </span>
                          ) : null}
                        </button>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <button
                              type="button"
                              disabled={deleting || renaming}
                              aria-label={`Conversation actions for ${title}`}
                              className={cn(
                                'mr-1 inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-colors hover:bg-background/80 hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50 data-[state=open]:opacity-100 group-hover:opacity-100',
                                active && 'opacity-100',
                              )}
                            >
                              <MoreHorizontal className="size-3.5" />
                            </button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-max min-w-44">
                            {onRename ? (
                              <DropdownMenuItem
                                disabled={renaming}
                                className="whitespace-nowrap"
                                onSelect={() => {
                                  setRenameTarget(conversation)
                                  setPopoverOpen(false)
                                }}
                              >
                                <Pencil className="size-3.5" />
                                Rename thread
                              </DropdownMenuItem>
                            ) : null}
                            <DropdownMenuItem
                              variant="destructive"
                              disabled={deleting}
                              className="whitespace-nowrap"
                              onSelect={() => {
                                setDeleteTarget(conversation)
                                setPopoverOpen(false)
                              }}
                            >
                              <Trash2 className="size-3.5" />
                              Delete conversation
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    )
                  })
                )}
              </nav>
            </PopoverContent>
          </Popover>
        </div>

        <Button
          variant="outline"
          size="sm"
          onClick={handleNew}
          aria-label="New chat"
          title="New thread"
          className="h-8 shrink-0 rounded-lg border-border/80 px-2.5 text-xs shadow-2xs"
        >
          <Plus aria-hidden className="size-3.5 text-muted-foreground" />
          <span>New</span>
        </Button>
      </div>

      <ThreadRenameDialog
        target={renameTarget}
        renaming={renaming}
        onClose={() => setRenameTarget(null)}
        {...(onRename ? { onRename } : {})}
      />

      <ThreadDeleteDialog
        target={deleteTarget}
        deleting={deleting}
        onClose={() => setDeleteTarget(null)}
        onDelete={onDelete}
      />
    </>
  )
}
