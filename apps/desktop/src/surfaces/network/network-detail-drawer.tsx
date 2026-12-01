import type { ReactNode } from 'react'
import { X } from 'lucide-react'
import { Drawer, DrawerContent, DrawerTitle } from '../../components/ui/drawer'
import { useBlockingModal } from '../../lib/commands/use-blocking-modal'
import { cn } from '../../lib/utils'
import { OrganizationDetail } from '../detail/organization'
import { PersonDetail } from '../detail/person'

export type NetworkDetailTarget =
  | { kind: 'person'; id: string }
  | { kind: 'organization'; id: string }

/** Route-backed slide-over drawer for `/people/:id` and `/organizations/:id`. */
export function NetworkDetailDrawer({
  detail,
  onClose,
}: {
  detail: NetworkDetailTarget
  onClose: () => void
}): ReactNode {
  useBlockingModal(true)

  return (
    <Drawer open direction="right" onOpenChange={(next) => (next ? undefined : onClose())}>
      <DrawerContent
        className={cn(
          'h-full max-h-full max-w-none rounded-none rounded-l-2xl text-popover-foreground sm:max-w-none',
          detail.kind === 'organization'
            ? 'w-[min(52rem,calc(100vw-4rem))] min-w-[44rem]'
            : 'w-[min(40rem,calc(100vw-4rem))] min-w-[36rem]',
        )}
        aria-describedby={undefined}
      >
        <DrawerTitle className="sr-only">Network detail</DrawerTitle>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close details"
          title="Close"
          className="absolute right-3 top-3 z-10 inline-flex size-8 cursor-default select-none items-center justify-center rounded-md text-muted-foreground transition-[color,background-color,transform] duration-100 hover:bg-foreground/[0.06] hover:text-foreground active:scale-[0.985]"
        >
          <X className="size-4" />
        </button>
        <div className="min-h-0 flex-1 overflow-y-auto py-8 pr-12 pl-7">
          {detail.kind === 'person' ? (
            <PersonDetail id={detail.id} />
          ) : (
            <OrganizationDetail id={detail.id} />
          )}
        </div>
      </DrawerContent>
    </Drawer>
  )
}
