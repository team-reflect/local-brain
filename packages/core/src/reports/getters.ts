/**
 * Agent-facing retrieval endpoints (Plan 06, step 13). Thin facade re-exporting
 * the modular report builders so existing callers keep one import path.
 */

export { OPEN_TASK_STATUSES } from '../domains/tasks/lifecycle'
export { getChangesSince, type ChangedRecord } from './changes'
export { getDailyBrief, type DailyBrief, type DailyBriefOptions } from './daily-brief'
export {
  type BriefInteraction,
  type BriefParticipant,
  type BriefSource,
} from './interactions'
export { type BriefRelationshipContext } from './relationships'
export {
  getWaitingItems,
  planDay,
  type BriefTask,
  type PlanDayOptions,
  type TaskBucket,
} from './tasks'
