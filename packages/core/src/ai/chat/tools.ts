import type { DatabaseIdentity } from '../../db/identity'
import type { ChatRecordDetailBudget } from './read-budget'
import { buildChatReadTools, type ChatReadTools } from './read-tools'
import { buildChatWriteTools, type ChatWriteTools } from './write-tools'

export {
  CHAT_WRITE_TOOL_NAMES,
  executeChatWriteTool,
  isChatWriteToolName,
  type ChatWriteToolName,
  type ChatWriteToolOutput,
} from './write-tools'
export type { ChatRecordDetailBudget } from './read-budget'

/** Local Brain Chat tools; writes require UI approval before SQLite mutation. */
export interface BuildChatToolsOptions {
  /** Bind every tool read/write in this model turn to one open brain. */
  databaseIdentity?: DatabaseIdentity
  /** Optional stricter aggregate detail budget for factual/read-only turns. */
  recordDetailBudget?: ChatRecordDetailBudget
}

export type ChatTools = ChatReadTools & ChatWriteTools

/** Build the bounded read/write tool set for one optionally brain-pinned Chat turn. */
export function buildChatTools(options: BuildChatToolsOptions = {}): ChatTools {
  return {
    ...buildChatReadTools(options),
    ...buildChatWriteTools(options.databaseIdentity),
  }
}
