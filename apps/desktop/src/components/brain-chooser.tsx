import { useState, type ReactNode } from 'react'
import grove from '../../assets/app-icon-grove.svg'
import { WindowDragRegion } from './window-drag-region'
import { FolderOpen, ArrowRight } from 'lucide-react'
import { useBrains, useCreateBrain, useOpenBrain, useSetupEnvironment } from '../lib/queries'
import { errorMessage as formatErrorMessage } from '../lib/utils'
import { Alert } from './alert'
import { Button } from './button'
import { BrainDialog, type BrainDialogMode } from './brain-dialog'
import { BrainSwatch } from './brain-swatch'

/**
 * The no-active-brain fallback. Shown on first launch or when the active brain
 * root can't be resolved. It lists known brains to reopen and offers create/open
 * through the same folder-based flow as the switcher.
 */
export function BrainChooser({ errorMessage }: { errorMessage?: string | null }): ReactNode {
  const brains = useBrains()
  const create = useCreateBrain()
  const home = useSetupEnvironment().data?.home
  const parent = home ? `${home}/Brains` : null
  const hasRecents = Boolean(brains.data?.length)
  const openBrain = useOpenBrain()
  const [dialog, setDialog] = useState<{ open: boolean; mode: BrainDialogMode }>({
    open: false,
    mode: 'open',
  })
  const openError = openBrain.isError ? formatErrorMessage(openBrain.error) : null
  const visibleError =
    openError ?? (create.isError ? formatErrorMessage(create.error) : errorMessage)

  return (
    <div className="lb-welcome relative flex h-full w-full flex-col overflow-y-auto px-5 pt-[68px]">
      <WindowDragRegion />
      <div className="lb-welcome-body mx-auto my-auto flex w-full max-w-[460px] flex-col items-center text-center">
        <img className="lb-grove-icon lb-welcome-icon" src={grove} alt="" />
        <h1 className="mt-6 text-[clamp(28px,4vw,36px)] leading-[1.12] font-semibold tracking-[-0.034em] text-balance">
          Welcome to Local Brain
        </h1>
        <p className="mt-3 max-w-[390px] text-[16px] leading-[1.45] text-pretty text-foreground/75">
          Keep track of people, projects and commitments in one private place on your Mac.
        </p>
        <div className="mt-8 flex flex-col items-center gap-2.5">
          <Button
            variant="primary"
            className="lb-welcome-create h-11 min-w-[204px] gap-2.5 pr-6 pl-7 text-[15px] font-semibold"
            disabled={create.isPending || openBrain.isPending}
            onClick={() => {
              if (!parent || hasRecents) setDialog({ open: true, mode: 'create' })
              else create.mutate({ rootPath: `${parent}/Personal`, name: 'Personal' })
            }}
          >
            {create.isPending ? 'Creating…' : hasRecents ? 'New brain…' : 'Create my brain'}
            <ArrowRight className="size-[17px]" aria-hidden />
          </Button>
          {!hasRecents && parent ? (
            <div className="flex items-center gap-1 text-[13px] text-foreground/75 dark:text-white/90">
              <span>~/Brains/Personal</span>
              <Button
                size="sm"
                variant="ghost"
                className="px-1.5 text-[13px] text-primary hover:text-primary dark:text-white dark:underline dark:decoration-white/50 dark:underline-offset-2"
                onClick={() => setDialog({ open: true, mode: 'create' })}
              >
                Change
              </Button>
            </div>
          ) : null}
        </div>

        {visibleError ? (
          <Alert variant="error" className="mt-5 text-center">
            {visibleError}
          </Alert>
        ) : null}

        {(brains.data?.length ?? 0) > 0 ? (
          <div className="mt-5 max-h-52 w-full space-y-1 overflow-auto rounded-xl bg-background/90 p-2">
            <p className="px-1 text-[11px] font-medium text-muted-foreground">Recent</p>
            <ul className="space-y-px">
              {brains.data?.map((brain) => (
                <li key={brain.rootPath}>
                  <button
                    type="button"
                    onClick={() => openBrain.mutate(brain.rootPath)}
                    className="flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-secondary"
                  >
                    <BrainSwatch color={brain.color} className="size-4" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-foreground">
                        {brain.name}
                      </span>
                      <span className="block truncate font-mono text-xs text-muted-foreground">
                        {brain.rootPath}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>

      <header className="absolute top-4 right-5 z-40">
        <Button
          variant="ghost"
          className="lb-welcome-open h-9 gap-2 px-3.5 text-[13px] text-foreground"
          onClick={() => setDialog({ open: true, mode: 'open' })}
        >
          <FolderOpen className="size-4" strokeWidth={1.75} aria-hidden />
          Open an existing brain
        </Button>
      </header>

      <BrainDialog
        open={dialog.open}
        mode={dialog.mode}
        suggestedParent={parent}
        onClose={() => setDialog((current) => ({ ...current, open: false }))}
      />
    </div>
  )
}
