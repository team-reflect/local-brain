import { useEffect, useRef, useState, type ReactNode } from 'react'
import { AlertTriangle, Check, Copy, Download, RefreshCw } from 'lucide-react'
import type { CliAiDetection } from '@local-brain/core'
import { copyToClipboard, detectDefaultAgentTarget } from '../../lib/onboarding'
import {
  useCliAiDetection,
  useCliStatus,
  useInstallCli,
  useInstallSkill,
  useRecheckCliAi,
  useSkillStatus,
} from '../../lib/queries'
import { cn, errorMessage } from '../../lib/utils'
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

function cliAgentPill(
  label: string,
  provider: CliAiDetection['claude'] | undefined,
): { text: string; tone: BadgeTone; ready: boolean } {
  if (!provider) return { text: `${label} · Checking`, tone: 'neutral', ready: false }
  if (provider.available) return { text: `${label} · Ready`, tone: 'success', ready: true }
  if (provider.installed) return { text: `${label} · Not signed in`, tone: 'neutral', ready: false }
  return { text: `${label} · Not found`, tone: 'neutral', ready: false }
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

  const bothCurrent =
    cliData?.installState === 'current' && skillData?.installState === 'current'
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
  const claudePill = cliAgentPill('Claude Code', cliDetection.data?.claude)
  const codexPill = cliAgentPill('Codex', cliDetection.data?.codex)

  const combinedError =
    installError ?? cliInstall.error ?? skillInstall.error ?? cliStatus.error ?? skillStatus.error

  const skillNames = skillData?.skills.map((skill) => skill.id).join(', ')
  const defaultAgent = detectDefaultAgentTarget(cliDetection.data)

  return (
    <div className="space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-[15px] font-semibold tracking-[-0.015em] text-foreground">
            Install CLI & agent skills
          </h3>
          <p className="mt-0.5 text-xs text-pretty text-muted-foreground">
            Local agents read and write your brain via the{' '}
            <code className="lb-inline-code">brain</code> CLI and bundled skills.
          </p>
        </div>

        <Button
          variant="primary"
          size="md"
          disabled={!canInstall}
          onClick={() => void handleInstallAll()}
          className="shrink-0 text-xs"
        >
          {busy ? (
            <span>Installing…</span>
          ) : bothCurrent ? (
            <>
              <Check className="size-3.5" aria-hidden />
              <span>Installed</span>
            </>
          ) : (
            <>
              <Download className="size-3.5" aria-hidden />
              <span>{anyStale ? 'Repair' : 'Install CLI & skills'}</span>
            </>
          )}
        </Button>
      </div>

      <div className="divide-y divide-border/80 overflow-hidden rounded-lg border border-border bg-background/70">
        {/* brain CLI row */}
        <div className="space-y-2 px-3.5 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-foreground">
                <span className="font-mono">brain</span>
                <span>CLI</span>
                {cliData ? (
                  <span className="truncate font-mono text-[10px] font-normal text-muted-foreground">
                    {cliData.bundledVersion ? `${cliData.bundledVersion} · ` : ''}
                    {cliData.installTargetPath}
                  </span>
                ) : null}
              </div>
            </div>
            <Badge tone={cliBadge.tone} className="shrink-0 font-mono text-[10px]">
              {cliBadge.label}
            </Badge>
          </div>

          {cliData && cliData.supported && !cliData.targetDirOnPath ? (
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2 rounded-md border border-amber-500/35 bg-amber-500/12 px-2.5 py-1.5 text-[11px] text-amber-800 dark:text-amber-200">
                <div className="flex min-w-0 items-center gap-1.5">
                  <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
                  <span className="truncate">
                    <span className="font-medium">Not on PATH: </span>
                    <code data-selectable="true" className="font-mono select-text">
                      {PATH_EXPORT}
                    </code>
                  </span>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void handleCopyPath()}
                  className="h-6 shrink-0 px-2 text-[11px]"
                >
                  {pathCopied ? (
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
              {pathCopyError ? (
                <p role="alert" className="text-[11px] text-destructive">
                  {pathCopyError}
                </p>
              ) : null}
            </div>
          ) : null}

          {cliData?.installState === 'conflict' ? (
            <p className="text-[11px] text-destructive">
              Another file already exists at {cliData.installTargetPath}. Move it before
              installing.
            </p>
          ) : null}
        </div>

        {/* Bundled agent skills row */}
        <div className="space-y-1.5 px-3.5 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-xs font-medium text-foreground">Bundled agent skills</div>
              <div className="truncate font-mono text-[11px] text-muted-foreground">
                {skillData
                  ? `${skillData.installTargetDir}${skillNames ? ` · ${skillNames}` : ''}`
                  : 'Checking bundled skills…'}
              </div>
            </div>
            <Badge tone={skillBadge.tone} className="shrink-0 font-mono text-[10px]">
              {skillBadge.label}
            </Badge>
          </div>

          {skillData?.installState === 'conflict' ? (
            <p className="text-[11px] text-destructive">
              A conflicting skill already exists in {skillData.installTargetDir}. Move it before
              installing.
            </p>
          ) : null}
        </div>

        {/* Detected local AI CLIs row */}
        <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-medium text-foreground">Local AI CLIs</span>
            <Badge tone={claudePill.tone} className="text-[11px]">
              {claudePill.ready ? (
                <span aria-hidden className="size-1.5 rounded-full bg-emerald-500" />
              ) : null}
              {claudePill.text}
            </Badge>
            <Badge tone={codexPill.tone} className="text-[11px]">
              {codexPill.ready ? (
                <span aria-hidden className="size-1.5 rounded-full bg-emerald-500" />
              ) : null}
              {codexPill.text}
            </Badge>
          </div>
          <Button
            variant="ghost"
            size="sm"
            disabled={recheckCliAi.isPending}
            onClick={() => recheckCliAi.mutate()}
            className="h-6 shrink-0 px-2 text-xs"
          >
            <RefreshCw
              className={cn('size-3', recheckCliAi.isPending && 'animate-spin')}
              aria-hidden
            />
            <span>{recheckCliAi.isPending ? 'Checking…' : 'Re-check'}</span>
          </Button>
        </div>
      </div>

      {combinedError ? <Alert variant="error">{errorMessage(combinedError)}</Alert> : null}

      <McpSetupBox defaultAgent={defaultAgent} />
    </div>
  )
}
