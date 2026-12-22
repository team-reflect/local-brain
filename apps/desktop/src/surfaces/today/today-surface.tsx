import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { DailyBriefPanel } from '../../components/daily-brief-panel'
import { useInspector } from '../../components/inspector-sheet'
import { useToday } from '../../components/schedule-time-indicator'
import { TaskCreateDialog } from '../../components/task-create-dialog'
import { SuggestionsList } from '../../components/suggestions-list'
import {
  TaskCompletionFeedback,
  TaskCompletionFeedbackProvider,
  useTaskCompletionFeedback,
} from '../../components/task-completion-feedback'
import { UpcomingSchedule } from '../../components/upcoming-schedule'
import {
  useAssigneesByTask,
  useCliAiDetection,
  useDailyBriefNote,
  useGenerateDailyBrief,
  useProjects,
  useRecentInteractions,
  useSelf,
  useTasks,
} from '../../lib/queries'
import {
  extractFirstName,
  groupTodayTasks,
  selectNeedsAttentionTasks,
  timeOfDayGreeting,
} from '../../lib/task-utils'
import { WorkspaceToolbar } from '../../components/workspace-toolbar'
import { useOnboardingModal } from '../../providers/onboarding-modal'
import { FirstTask } from './first-task'
import { useRouter } from '../../routing/router'
import { usePaneScroll } from '../../routing/use-pane-scroll'
import { NeedsAttentionCard } from './needs-attention-card'
import { QuickAskBar } from './quick-ask-bar'
import { RecentActivityCard } from './recent-activity-card'
import { SetupChecklistCard } from './setup-checklist-card'
import { WaitingOnCard } from './waiting-on-card'

const NEEDS_ATTENTION_LIMIT = 8
const WAITING_LIMIT = 5
const RECENT_INTERACTIONS_LIMIT = 6

function todayLabel(date: Date): string {
  return date.toLocaleDateString(undefined, {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  })
}

/** The Today executive 2-column command center. */
export function TodaySurface(): ReactNode {
  return (
    <TaskCompletionFeedbackProvider>
      <TodaySurfaceContent />
    </TaskCompletionFeedbackProvider>
  )
}

function TodaySurfaceContent(): ReactNode {
  const { navigate } = useRouter()
  const { hasDraft, open: setupOpen } = useOnboardingModal()
  const [creatingTask, setCreatingTask] = useState(false)
  const { openInspector } = useInspector()
  const feedback = useTaskCompletionFeedback()
  const completingIds = feedback?.completingIds
  const completingSnapshots = feedback?.completingSnapshots
  const today = useToday()

  const self = useSelf()
  const tasks = useTasks()
  const projects = useProjects()
  const recentInteractions = useRecentInteractions(RECENT_INTERACTIONS_LIMIT)
  const cliDetection = useCliAiDetection()
  const dailyBrief = useDailyBriefNote(today)
  const {
    generate: generateBrief,
    generateAutomatically: generateBriefAutomatically,
    brainReady,
    isPending: generateBriefPending,
    error: generateBriefError,
  } = useGenerateDailyBrief(today)

  const projectNames = useMemo(() => {
    const map = new Map<string, string>()
    for (const project of projects.data ?? []) map.set(project.id, project.name)
    return map
  }, [projects.data])

  const allTasks = tasks.data ?? []
  const taskGroups = useMemo(() => groupTodayTasks(allTasks, today), [allTasks, today])
  const needsAttention = useMemo(
    () => selectNeedsAttentionTasks(allTasks, today, NEEDS_ATTENTION_LIMIT, completingSnapshots),
    [allTasks, completingSnapshots, today],
  )
  const waitingTasks = taskGroups.waiting
  const visibleWaiting = waitingTasks.slice(0, WAITING_LIMIT)
  const assigneesByTask = useAssigneesByTask(
    [...needsAttention.items, ...visibleWaiting].map((task) => task.id),
  )
  const hasAnyActiveTasks = needsAttention.totalCount > 0 || waitingTasks.length > 0

  const firstName = extractFirstName(self.data?.preferredName, self.data?.fullName)
  const greeting = firstName === 'there' ? timeOfDayGreeting() : `${timeOfDayGreeting()}, ${firstName}`
  const providersReady = Boolean(
    cliDetection.data && (cliDetection.data.claude.available || cliDetection.data.codex.available),
  )

  const emptyStart = hasDraft && tasks.data?.length === 0 && recentInteractions.data?.length === 0 &&
    projects.data?.length === 0 && dailyBrief.data === null
  const briefScroll = usePaneScroll('brief', !emptyStart && !dailyBrief.isPending)
  const actionScroll = usePaneScroll(
    'actions',
    !emptyStart && !tasks.isPending && !recentInteractions.isPending,
  )

  useEffect(() => {
    if (
      setupOpen || emptyStart || (hasDraft && (tasks.isPending || recentInteractions.isPending || projects.isPending)) ||
      dailyBrief.isPending ||
      dailyBrief.isFetching ||
      dailyBrief.isError ||
      dailyBrief.data !== null ||
      !providersReady ||
      !brainReady ||
      generateBriefPending
    ) {
      return
    }
    generateBriefAutomatically()
  }, [
    setupOpen,
    emptyStart,
    hasDraft,
    tasks.isPending,
    recentInteractions.isPending,
    projects.isPending,
    dailyBrief.data,
    dailyBrief.isError,
    dailyBrief.isFetching,
    dailyBrief.isPending,
    brainReady,
    generateBriefAutomatically,
    generateBriefPending,
    providersReady,
  ])

  const date = new Date()
  return (
    <div className="lb-today-page mx-auto flex w-full max-w-[1260px] flex-col gap-section">
      <WorkspaceToolbar
        title={greeting}
        subtitle={todayLabel(date)}
        leading={
          <div aria-hidden className="lb-day-tile flex shrink-0 flex-col items-center justify-center rounded-xl leading-none">
            <span className="text-[10px] font-semibold text-primary uppercase">
              {date.toLocaleDateString(undefined, { weekday: 'short' })}
            </span>
            <span className="text-lg leading-5 tracking-tight">{date.getDate()}</span>
          </div>
        }
      />
      <SetupChecklistCard />
      {creatingTask && (
        <TaskCreateDialog
          open
          compact
          onClose={() => setCreatingTask(false)}
          onCreated={(id) => openInspector({ kind: 'task', id })}
        />
      )}

      {emptyStart ? (
        <div className="min-h-0 overflow-y-auto">
          <FirstTask onCreate={() => setCreatingTask(true)} />
          <UpcomingSchedule connectedOnly />
        </div>
      ) : <div className="lb-today grid gap-section">
        <section
          ref={briefScroll}
          aria-label="Brief and schedule"
          tabIndex={0}
          className="flex min-w-0 flex-col"
        >
          <DailyBriefPanel
            note={dailyBrief.data ?? null}
            tasks={tasks.data}
            loading={dailyBrief.isPending || (dailyBrief.isFetching && dailyBrief.data == null)}
            generating={generateBriefPending}
            error={generateBriefError}
            loadError={dailyBrief.error}
            detectionError={cliDetection.error}
            providersReady={providersReady}
            settingsLoading={cliDetection.isPending}
            onGenerate={() => generateBrief()}
            onRetry={() => void dailyBrief.refetch()}
            onRetryDetection={() => void cliDetection.refetch()}
            onConfigure={() => navigate({ kind: 'settings', section: 'ai-providers' })}
          />

          <QuickAskBar onAsk={(query) => navigate({ kind: 'chat', initialQuery: query })} />
          <div className="mt-section border-t border-border/75 pt-section">
            <UpcomingSchedule />
          </div>
          <SuggestionsList />
        </section>

        <aside
          ref={actionScroll}
          aria-label="Action rail"
          tabIndex={0}
          className="flex min-w-0 flex-col gap-section"
        >
          <TaskCompletionFeedback />

          <NeedsAttentionCard
            tasks={needsAttention.items}
            assigneesByTask={assigneesByTask}
            totalCount={needsAttention.totalCount}
            hasAnyActiveTasks={hasAnyActiveTasks}
            today={today}
            projectNames={projectNames}
            completingIds={completingIds}
            isPending={tasks.isPending}
            isError={tasks.isError}
            hasData={tasks.data !== undefined}
            error={tasks.error}
            onRetry={() => void tasks.refetch()}
            onOpenTask={(id) => openInspector({ kind: 'task', id })}
            onViewAll={() => navigate({ kind: 'tasks' })}
          />

          {!tasks.isPending ? (
            <WaitingOnCard
              tasks={visibleWaiting}
              assigneesByTask={assigneesByTask}
              totalCount={waitingTasks.length}
              today={today}
              projectNames={projectNames}
              onOpenTask={(id) => openInspector({ kind: 'task', id })}
              onViewAll={() => navigate({ kind: 'tasks', view: 'waiting' })}
            />
          ) : null}

          <RecentActivityCard
            interactions={recentInteractions.data ?? []}
            isPending={recentInteractions.isPending}
            isError={recentInteractions.isError}
            hasData={recentInteractions.data !== undefined}
            error={recentInteractions.error}
            onRetry={() => void recentInteractions.refetch()}
            onOpenInteraction={(id) => openInspector({ kind: 'interaction', id })}
          />
        </aside>
      </div>}
    </div>
  )
}
