import { DAY_MS } from '../db/time'
import { getChangesSince, type ChangedRecord } from './changes'
import { recentInteractions, type BriefInteraction } from './interactions'
import { relationshipContext, type BriefRelationshipContext } from './relationships'
import { bucketedBriefTasks, dayKey, type BriefTask } from './tasks'

export interface DailyBrief {
  generatedAt: string
  date: string
  tasks: {
    overdue: BriefTask[]
    today: BriefTask[]
    soon: BriefTask[]
    open: BriefTask[]
  }
  waitingItems: BriefTask[]
  recentInteractions: BriefInteraction[]
  recentChanges: ChangedRecord[]
  relationshipContext: BriefRelationshipContext[]
  counts: {
    openTasks: number
    overdueTasks: number
    dueToday: number
    waitingItems: number
    recentInteractions: number
    recentChanges: number
  }
}

export interface DailyBriefOptions {
  /** As-of instant for the generated brief date, task buckets, relationship hints, and change window. */
  now?: Date
  /** Window (days) for the "soon" bucket. */
  soonDays?: number
  /** How many recent interactions to include. */
  recentLimit?: number
  /** How many changed records to include. */
  changeLimit?: number
  /** How many relationship hints to include. */
  relationshipLimit?: number
}

const RECENT_CHANGE_DAYS = 2

/** Assemble the daily brief: bucketed open tasks, interactions, changes, and relationships. */
export async function getDailyBrief(options: DailyBriefOptions = {}): Promise<DailyBrief> {
  const now = options.now ?? new Date()
  const soonDays = options.soonDays ?? 7
  const recentLimit = options.recentLimit ?? 5
  const changeLimit = options.changeLimit ?? 12
  const relationshipLimit = options.relationshipLimit ?? 8
  const recentChangeSince = new Date(now.getTime() - RECENT_CHANGE_DAYS * DAY_MS).toISOString()
  const recentChangeUntil = now.toISOString()

  const [tasks, interactions, recentChanges, relationships] = await Promise.all([
    bucketedBriefTasks(now, soonDays),
    recentInteractions(recentLimit, recentChangeUntil),
    getChangesSince(recentChangeSince, changeLimit, recentChangeUntil),
    relationshipContext(now, relationshipLimit),
  ])

  return {
    generatedAt: now.toISOString(),
    date: dayKey(now),
    tasks: {
      overdue: tasks.overdue,
      today: tasks.today,
      soon: tasks.soon,
      open: tasks.open,
    },
    waitingItems: tasks.waitingItems,
    recentInteractions: interactions,
    recentChanges,
    relationshipContext: relationships,
    counts: {
      openTasks: tasks.sourceTasks.length,
      overdueTasks: tasks.overdue.length,
      dueToday: tasks.today.length,
      waitingItems: tasks.waitingItems.length,
      recentInteractions: interactions.length,
      recentChanges: recentChanges.length,
    },
  }
}
