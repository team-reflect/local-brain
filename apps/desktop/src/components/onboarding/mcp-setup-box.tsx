import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Check, Copy } from 'lucide-react'
import { buildMcpSetupSnippet, type OnboardingAgentTarget } from '@local-brain/core'
import { nextOptionIndex } from '../../lib/onboarding'
import { cn } from '../../lib/utils'
import { Button } from '../button'
import { useCopyFeedback } from './use-copy-feedback'

const MCP_TABS: ReadonlyArray<{ id: OnboardingAgentTarget; label: string }> = [
  { id: 'claude', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'other', label: 'Cursor / Other' },
]

/**
 * Copyable MCP registration snippet box with tabs for Claude Code, Codex, and
 * generic JSON MCP clients (`Cursor / Other`). Shared by Onboarding Step 2 and
 * Settings → CLI & agents.
 */
export function McpSetupBox({
  defaultAgent,
  compact = false,
}: {
  defaultAgent?: OnboardingAgentTarget
  compact?: boolean
}): ReactNode {
  const [selectedAgent, setSelectedAgent] = useState<OnboardingAgentTarget | null>(null)
  const { copied, error, copy, reset } = useCopyFeedback(
    'Could not copy automatically — select and copy the command above.',
  )
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])

  const activeAgent: OnboardingAgentTarget = selectedAgent ?? defaultAgent ?? 'claude'
  const snippet = buildMcpSetupSnippet(activeAgent)

  function selectTab(agent: OnboardingAgentTarget): void {
    setSelectedAgent(agent)
    reset()
  }

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number): void {
    const nextIdx = nextOptionIndex(index, MCP_TABS.length, event.key)
    if (nextIdx === null) return
    event.preventDefault()
    const nextTab = MCP_TABS[nextIdx]
    if (!nextTab) return
    selectTab(nextTab.id)
    tabRefs.current[nextIdx]?.focus()
  }

  return (
    <div
      className={cn(
        'rounded-lg border border-border bg-background/70',
        compact ? 'space-y-2 p-2.5' : 'space-y-2 p-3',
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">
          Connect MCP <span className="font-normal text-muted-foreground">(optional)</span>
        </span>
        <div
          role="tablist"
          aria-label="MCP client"
          className="lb-segmented-track text-[11px]"
        >
          {MCP_TABS.map((tab, index) => {
            const active = tab.id === activeAgent
            return (
              <button
                key={tab.id}
                ref={(el) => {
                  tabRefs.current[index] = el
                }}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                onClick={() => selectTab(tab.id)}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
                className={cn(
                  'lb-segmented-item px-2 py-0.5 text-[11px]',
                  active && 'lb-segmented-item-active font-medium',
                )}
              >
                {tab.label}
              </button>
            )
          })}
        </div>
      </div>

      <div className="flex items-start justify-between gap-2 rounded-md border border-border bg-muted/60 px-2.5 py-2">
        <pre
          data-selectable="true"
          className="m-0 min-w-0 flex-1 overflow-x-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed text-foreground select-text"
        >
          {snippet.command}
        </pre>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void copy(snippet.command)}
          className="h-6 shrink-0 px-2 text-[11px]"
        >
          {copied ? (
            <>
              <Check className="size-3 text-emerald-600 dark:text-emerald-400" aria-hidden />
              <span>Copied</span>
            </>
          ) : (
            <>
              <Copy className="size-3" aria-hidden />
              <span>Copy</span>
            </>
          )}
        </Button>
      </div>

      {error ? (
        <p role="alert" className="text-[11px] text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  )
}
