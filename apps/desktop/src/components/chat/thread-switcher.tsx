import { useMemo, useState, type FormEvent, type ReactNode } from 'react'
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
import { cn, errorMessage } from '../../lib/utils'
import { Alert } from '../alert'
import { Button } from '../button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'

function formatThreadDate(iso: string): string {
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return ''
  const now = new Date()
  const diffMs = now.getTime() - parsed.getTime()
  const diffDays = Math.floor(diffMs / 86_400_000)
  if (diffDays <= 0) {
    return parsed.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
  }
  if (diffDays === 1) return 'Yesterday'
  if (diffDays < 7) return `${diffDays}d ago`
  return parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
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
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [renameTarget, setRenameTarget] = useState<ChatConversation | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [renameError, setRenameError] = useState<string | null>(null)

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

  async function confirmDelete(): Promise<void> {
    if (!deleteTarget) return
    setDeleteError(null)
    try {
      await onDelete(deleteTarget.id)
      setDeleteTarget(null)
    } catch (error) {
      setDeleteError(errorMessage(error))
    }
  }

  async function confirmRename(event: FormEvent): Promise<void> {
    event.preventDefault()
    if (!renameTarget || !onRename) return
    const trimmed = renameValue.trim()
    if (!trimmed) {
      setRenameError('Title cannot be empty.')
      return
    }
    setRenameError(null)
    try {
      await onRename(renameTarget.id, trimmed)
      setRenameTarget(null)
    } catch (error) {
      setRenameError(errorMessage(error))
    }
  }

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
              <button
                type="button"
                aria-label="Threads"
                className="inline-flex h-8 max-w-[260px] items-center gap-1.5 rounded-lg border border-border/80 bg-card px-2.5 text-xs font-medium text-foreground shadow-2xs transition-colors hover:bg-secondary/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:max-w-[360px]"
              >
                <MessageSquare aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate">{triggerTitle ?? 'Threads'}</span>
                {conversations.length > 0 && !triggerTitle ? (
                  <span className="lb-tabular rounded-full bg-secondary px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground">
                    {conversations.length}
                  </span>
                ) : null}
                <ChevronDown aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              </button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-80 gap-0 overflow-hidden p-0">
              <div className="flex items-center gap-2 border-b border-border px-3 py-2">
                <Search aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <input
                  type="text"
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                  placeholder="Search threads…"
                  aria-label="Search threads"
                  className="w-full min-w-0 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
                />
              </div>

              <nav
                aria-label="Recent threads"
                className="scrollbar-thin flex max-h-72 flex-col gap-0.5 overflow-y-auto p-1.5"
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
                            <span className="lb-tabular shrink-0 font-mono text-[10px] text-muted-foreground">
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
                                  setRenameError(null)
                                  setRenameValue(conversation.title ?? '')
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
                                setDeleteError(null)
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

        <button
          type="button"
          onClick={handleNew}
          aria-label="New chat"
          title="New thread"
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border/80 bg-card px-2.5 text-xs font-medium text-foreground shadow-2xs transition-colors hover:bg-secondary/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Plus aria-hidden className="size-3.5 text-muted-foreground" />
          <span>New</span>
        </button>
      </div>

      {/* Rename Thread Dialog */}
      <Dialog
        open={renameTarget !== null}
        onOpenChange={(open) => {
          if (renaming) return
          if (!open) setRenameTarget(null)
        }}
      >
        <DialogContent className="w-[26rem]" aria-label="Rename thread">
          <DialogTitle className="border-b border-border px-4 py-2.5">Rename thread</DialogTitle>
          <form onSubmit={(event) => void confirmRename(event)}>
            <div className="flex flex-col gap-3 px-4 py-3">
              {renameError ? <Alert variant="error">{renameError}</Alert> : null}
              <DialogDescription>Give this thread a concise name.</DialogDescription>
              <input
                type="text"
                // eslint-disable-next-line jsx-a11y/no-autofocus
                autoFocus
                value={renameValue}
                onChange={(event) => setRenameValue(event.target.value)}
                aria-label="Thread title"
                placeholder="Thread title…"
                className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm text-foreground outline-none focus:border-ring focus:ring-2 focus:ring-ring/25"
              />
            </div>
            <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-2.5">
              <Button
                type="button"
                variant="ghost"
                onClick={() => setRenameTarget(null)}
                disabled={renaming}
              >
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={renaming || !renameValue.trim()}>
                Save
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete Conversation Confirmation Dialog */}
      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (deleting) return
          if (!open) setDeleteTarget(null)
        }}
      >
        <DialogContent className="w-[26rem]" aria-label="Delete conversation">
          <DialogTitle className="border-b border-border px-4 py-2.5">
            Delete conversation?
          </DialogTitle>
          <div className="flex flex-col gap-3 px-4 py-3">
            {deleteError ? <Alert variant="error">{deleteError}</Alert> : null}
            <DialogDescription>
              This removes the conversation from your chat history.
            </DialogDescription>
            <p className="truncate rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-card-foreground">
              {deleteTarget?.title ?? 'Untitled'}
            </p>
          </div>
          <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-2.5">
            <Button variant="ghost" onClick={() => setDeleteTarget(null)} disabled={deleting}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={deleting}
              onClick={() => void confirmDelete()}
            >
              Delete
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}
