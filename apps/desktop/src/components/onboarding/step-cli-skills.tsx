import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, Check, Copy, RefreshCw, Laptop } from 'lucide-react'
import { SetupIcon } from './setup-icon'
import type { OnboardingAgentTarget } from '@local-brain/core'
import { copyToClipboard, detectDefaultAgentTarget } from '../../lib/onboarding'
import {
  useCliAiDetection,
  useCliStatus,
  useInstallCli,
  useInstallSkill,
  useRecheckCliAi,
  useSkillStatus,
  useSetupEnvironment,
} from '../../lib/queries'
import { cn, errorMessage } from '../../lib/utils'
import { useOnboardingModal } from '../../providers/onboarding-modal'
import { agentNames } from '../../lib/setup-draft'
import { Checkbox } from '../ui/checkbox'
import { Alert } from '../alert'
import { Badge, type BadgeTone } from '../badge'
import { Button } from '../button'
import { McpSetupBox } from './mcp-setup-box'

const PATH_EXPORT = 'export PATH="$HOME/.local/bin:$PATH"'

function installStateBadge(
  state: string | undefined,
  isPending: boolean,
): { label: string; tone: BadgeTone } {
  if (isPending) return { label: 'Installing…', tone: 'accent' }
  switch (state) {
    case 'current':
      return { label: 'Installed', tone: 'success' }
    case 'stale':
      return { label: 'Needs repair', tone: 'warning' }
    case 'conflict':
      return { label: 'Conflict', tone: 'danger' }
    case 'unsupported':
      return { label: 'Unavailable', tone: 'neutral' }
    case 'missing':
      return { label: 'Not installed', tone: 'neutral' }
    default:
      return { label: 'Checking…', tone: 'neutral' }
  }
}

/**
 * Onboarding Step 2: unified one-click install for the bundled `brain` CLI and
 * agent skills, PATH warning if needed, local AI CLI readiness check, and
 * optional MCP setup snippet.
 */
export function StepCliSkills(): ReactNode {
  const cliStatus = useCliStatus()
  const skillStatus = useSkillStatus()
  const cliInstall = useInstallCli()
  const skillInstall = useInstallSkill()
  const cliDetection = useCliAiDetection()
  const recheckCliAi = useRecheckCliAi()

  const [installingAll, setInstallingAll] = useState(false)
  const [installError, setInstallError] = useState<unknown>(null)
  const [pathCopied, setPathCopied] = useState(false)
  const [pathCopyError, setPathCopyError] = useState<string | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const cliData = cliStatus.data
  const skillData = skillStatus.data

  const cliNeedsAction = Boolean(
    cliData &&
    cliData.supported &&
    cliData.bundledVersion !== null &&
    cliData.installState !== 'current' &&
    cliData.installState !== 'conflict',
  )
  const skillNeedsAction = Boolean(
    skillData &&
    skillData.supported &&
    skillData.installState !== 'current' &&
    skillData.installState !== 'conflict',
  )

  const bothCurrent = cliData?.installState === 'current' && skillData?.installState === 'current'
  const anyStale = cliData?.installState === 'stale' || skillData?.installState === 'stale'
  const busy = installingAll || cliInstall.isPending || skillInstall.isPending
  const canInstall = !busy && !bothCurrent && (cliNeedsAction || skillNeedsAction)

  async function handleInstallAll(): Promise<void> {
    if (!canInstall) return
    setInstallingAll(true)
    setInstallError(null)
    cliInstall.reset()
    skillInstall.reset()

    const errors: unknown[] = []
    if (cliNeedsAction) {
      try {
        await cliInstall.mutateAsync()
      } catch (error) {
        errors.push(error)
      }
    }
    if (skillNeedsAction) {
      try {
        await skillInstall.mutateAsync()
      } catch (error) {
        errors.push(error)
      }
    }

    if (errors.length === 1) {
      setInstallError(errors[0])
    } else if (errors.length > 1) {
      setInstallError(new Error(errors.map((err) => errorMessage(err)).join(' · ')))
    }
    setInstallingAll(false)
  }

  async function handleCopyPath(): Promise<void> {
    setPathCopyError(null)
    const ok = await copyToClipboard(PATH_EXPORT)
    if (!ok) {
      setPathCopied(false)
      setPathCopyError('Could not copy automatically — select and copy the export line above.')
      return
    }
    setPathCopied(true)
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => setPathCopied(false), 1500)
  }

  const cliBadge = installStateBadge(cliData?.installState, cliInstall.isPending)
  const skillBadge = installStateBadge(skillData?.installState, skillInstall.isPending)
  const { draft, updateDraft, closeOnboarding, setStep } = useOnboardingModal()
  const environment = useSetupEnvironment()
  const installed = environment.data?.antigravityInstalled
  const agent =
    draft.agent ?? (installed ? 'antigravity' : detectDefaultAgentTarget(cliDetection.data))
  const existing = agent === 'antigravity' && draft.existing
  const combinedError = installError ?? cliStatus.error ?? skillStatus.error
  const detecting =
    !draft.agent && (environment.isPending || (!installed && cliDetection.isPending))
  const canProceed = existing || bothCurrent
  const conflict = cliData?.installState === 'conflict' || skillData?.installState === 'conflict'
  const provider = agent === 'claude' || agent === 'codex' ? cliDetection.data?.[agent] : null

  function choice(id: OnboardingAgentTarget): ReactNode {
    const active = id === agent
    const description =
      id === 'antigravity'
        ? 'Scheduled tasks and one-time imports'
        : id === 'other'
          ? 'Use the CLI and skills with another assistant'
          : cliDetection.data?.[id].available
            ? 'Signed in on this Mac'
            : cliDetection.data?.[id].installed
              ? 'Installed · Sign in to connect'
              : cliDetection.data
                ? 'CLI not detected'
                : 'Checking CLI…'
    return (
      <label
        key={id}
        className={cn(
          'flex items-center gap-3 rounded-2xl border px-4 py-2.5 focus-within:ring-2 focus-within:ring-ring',
          active ? 'border-primary bg-primary/5' : 'border-border hover:bg-secondary',
        )}
      >
        <SetupIcon id={id} size={34} />
        <span className="flex-1">
          <strong className="block text-[15px] font-semibold">{agentNames[id]}</strong>
          <span className="text-xs text-muted-foreground">{description}</span>
        </span>
        {id === 'antigravity' && installed && (
          <span className="text-xs text-primary">On this Mac</span>
        )}
        <input
          type="radio"
          name="assistant"
          aria-label={agentNames[id]}
          checked={active}
          className="size-4 accent-primary"
          onChange={() =>
            updateDraft({
              agent: id,
              existing: false,
              matched: false,
              copiedAt: null,
              skipped: false,
            })
          }
        />
      </label>
    )
  }

  return (
    <>
      <div className="lb-setup-content space-y-3">
        <p>Choose which assistant will keep this brain up to date.</p>
        <fieldset className="space-y-2.5" disabled={busy} aria-label="Assistant">
          {choice('antigravity')}
          {choice('codex')}
          {choice('claude')}
          {agent === 'other' && choice('other')}
        </fieldset>
        {agent === 'antigravity' && (
          <label className="flex items-center gap-2">
            <Checkbox
              checked={existing}
              disabled={busy}
              onCheckedChange={(value) =>
                updateDraft({
                  agent,
                  existing: value === true,
                  matched: false,
                  copiedAt: null,
                  skipped: false,
                })
              }
            />
            I already have an Antigravity scheduled task
          </label>
        )}
        {existing ? (
          <p>Keep its schedule and sources. You’ll check the folder next.</p>
        ) : (
          <>
            <p className="flex items-center gap-2 text-xs" role="status">
              {bothCurrent ? (
                <Check size={15} className="text-emerald-600" />
              ) : (
                <Laptop size={15} />
              )}
              {bothCurrent
                ? 'The Local Brain command and bundled skills are installed.'
                : conflict
                  ? 'A local installation conflicts with setup. Review the details in Settings → CLI & agents.'
                  : 'Setup installs the Local Brain command and four skills on your Mac.'}
            </p>
            {provider && !provider.available && (
              <div className="flex items-center justify-between gap-2 text-xs">
                <span>
                  {provider.detail ||
                    `Sign in with ${agent === 'codex' ? 'codex login' : 'claude auth login'} before pasting instructions.`}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={recheckCliAi.isPending}
                  onClick={() => recheckCliAi.mutate()}
                >
                  <RefreshCw size={14} /> Recheck
                </Button>
              </div>
            )}
            {(combinedError || recheckCliAi.error) && (
              <Alert variant="error">{errorMessage(combinedError ?? recheckCliAi.error)}</Alert>
            )}
            {cliData?.supported && !cliData.targetDirOnPath && bothCurrent && (
              <p className="text-xs">
                Use {cliData.installTargetPath} if your assistant can’t find brain on PATH.
              </p>
            )}
            <details>
              <summary>Advanced settings</summary>
              <div className="space-y-3 py-2 text-xs">
                {agent !== 'other' && choice('other')}
                <div className="flex items-center justify-between">
                  Command · {cliData?.installTargetPath}
                  <Badge tone={cliBadge.tone}>{cliBadge.label}</Badge>
                </div>
                <div className="flex items-center justify-between">
                  Skills · {skillData?.installTargetDir}
                  <Badge tone={skillBadge.tone}>{skillBadge.label}</Badge>
                </div>
                {cliData?.supported && !cliData.targetDirOnPath && (
                  <>
                    <div className="flex items-center justify-between">
                      <code>{PATH_EXPORT}</code>
                      <Button
                        size="sm"
                        aria-label="Copy PATH command"
                        onClick={() => void handleCopyPath()}
                      >
                        <Copy size={14} /> {pathCopied ? 'Copied' : 'Copy'}
                      </Button>
                    </div>
                    {pathCopyError && <Alert variant="error">{pathCopyError}</Alert>}
                  </>
                )}
                {agent === 'antigravity' ? (
                  <p>
                    Use the CLI and skills directly in Antigravity. No MCP registration is needed.
                  </p>
                ) : (
                  <McpSetupBox key={agent} defaultAgent={agent} compact />
                )}
              </div>
            </details>
          </>
        )}
      </div>
      <div className="lb-setup-footer">
        <Button variant="ghost" disabled={busy} onClick={() => setStep(1)}>
          <ArrowLeft size={16} /> Back
        </Button>
        <Button
          variant="ghost"
          className="ml-auto text-primary"
          disabled={busy}
          onClick={() => {
            updateDraft({ step: 2, agent })
            closeOnboarding()
          }}
        >
          Skip for now
        </Button>
        <Button
          variant="primary"
          disabled={busy || detecting || (!canProceed && !canInstall)}
          onClick={() => {
            if (canProceed) updateDraft({ step: 3, agent, skipped: false })
            else {
              updateDraft({ agent })
              void handleInstallAll()
            }
          }}
        >
          {busy
            ? 'Installing…'
            : canProceed
              ? 'Continue'
              : anyStale
                ? 'Repair'
                : `Set up ${agentNames[agent]}`}
        </Button>
      </div>
    </>
  )
}
