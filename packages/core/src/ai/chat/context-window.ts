import type { ModelMessage } from 'ai'
import { safeSlice } from '../../text/safe-slice'
import {
  CHARS_PER_TOKEN,
  estimateChatMessageTokens,
  filterMessageParts,
  partTokens,
  textTokens,
  totalTokens,
  withReplacedTextPart,
  withStringContent,
  withoutOptionalPart,
} from './token-estimate'
import {
  elideDiscoveryResultsBeforeRecordDetails,
  elideOldestToolResults,
  elideToolResults,
  findNextToolResultElision,
  hasToolResult,
  pairedToolCallIds,
  stripToolExchangeParts,
} from './tool-elision'

export { estimateChatMessageTokens } from './token-estimate'
export { ELIDED_CHAT_DISCOVERY_RESULT, ELIDED_CHAT_TOOL_RESULT } from './tool-elision'

const PRACTICAL_WINDOW_CEILING = 200_000
const TURN_RESERVE_TOKENS = 72_000
const ESTIMATE_HEADROOM = 0.8
const KEEP_RECENT_TOOL_RESULTS = 2
const TRUNCATED_CHAT_TEXT = '\n[Text truncated to fit the context window.]'

/** Provider capacity and system-prompt cost used to budget model history. */
export interface ChatContextWindowOptions {
  /** Advertised provider context window in tokens. */
  contextWindow: number
  /** System instructions that share the provider context window. */
  systemPrompt: string
}

function splitIntoTurns(messages: readonly ModelMessage[]): ModelMessage[][] {
  const turns: ModelMessage[][] = []
  for (const message of messages) {
    const current = turns.at(-1)
    if (message.role === 'user' || current === undefined) {
      turns.push([message])
    } else {
      current.push(message)
    }
  }
  return turns
}

function lastUserIndex(messages: readonly ModelMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'user') return index
  }
  return -1
}

function compactEmptyMessages(messages: readonly ModelMessage[]): ModelMessage[] {
  const latestUser = lastUserIndex(messages)
  return messages.flatMap((message, messageIndex) => {
    if (typeof message.content === 'string') {
      return message.content.length > 0 || messageIndex === latestUser ? [message] : []
    }
    const filtered = filterMessageParts(
      message,
      (part) => part.type !== 'text' || part.text.length > 0,
    )
    if (Array.isArray(filtered.content) && filtered.content.length > 0) {
      return [filtered]
    }
    return message.role === 'user' && messageIndex === latestUser
      ? [{ ...message, content: '' }]
      : []
  })
}

function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text
  if (maxLength <= 0) return ''
  if (maxLength <= TRUNCATED_CHAT_TEXT.length) return safeSlice(text, maxLength)
  return `${safeSlice(text, maxLength - TRUNCATED_CHAT_TEXT.length)}${TRUNCATED_CHAT_TEXT}`
}

/** Mutable per-turn compaction state maintaining an incremental token sum. */
class TurnCompactor {
  messages: ModelMessage[]
  private tokenCosts: number[]
  currentTokens: number

  constructor(messages: readonly ModelMessage[]) {
    this.messages = compactEmptyMessages(messages)
    this.tokenCosts = this.messages.map(estimateChatMessageTokens)
    this.currentTokens = this.tokenCosts.reduce((sum, cost) => sum + cost, 0)
  }

  private replaceAt(index: number, replacement: ModelMessage): void {
    const prevCost = this.tokenCosts[index] ?? 0
    const nextCost = estimateChatMessageTokens(replacement)
    this.messages[index] = replacement
    this.tokenCosts[index] = nextCost
    this.currentTokens += nextCost - prevCost
  }

  private compactEmptyAt(index: number): void {
    const message = this.messages[index]
    if (!message) return
    const latestUser = lastUserIndex(this.messages)
    const isEmpty =
      typeof message.content === 'string'
        ? message.content.length === 0
        : message.content.every((part) => part.type === 'text' && part.text.length === 0)
    if (!isEmpty) return

    if (message.role === 'user' && index === latestUser) {
      this.replaceAt(index, { ...message, content: '' })
      return
    }
    const prevCost = this.tokenCosts[index] ?? 0
    this.messages.splice(index, 1)
    this.tokenCosts.splice(index, 1)
    this.currentTokens -= prevCost
  }

  elideNextToolResult(): boolean {
    const found = findNextToolResultElision(this.messages)
    if (!found) return false
    this.replaceAt(found.messageIndex, found.replacement)
    return true
  }

  removeLargestOptionalPart(): boolean {
    let selected: { messageIndex: number; partIndex: number; tokens: number } | null = null
    for (let messageIndex = 0; messageIndex < this.messages.length; messageIndex += 1) {
      const message = this.messages[messageIndex]
      if (!message || typeof message.content === 'string') continue
      for (let partIndex = 0; partIndex < message.content.length; partIndex += 1) {
        const part = message.content[partIndex]
        if (
          !part ||
          part.type === 'text' ||
          part.type === 'tool-call' ||
          part.type === 'tool-result'
        ) {
          continue
        }
        const tokens = partTokens(part)
        if (!selected || tokens > selected.tokens) {
          selected = { messageIndex, partIndex, tokens }
        }
      }
    }
    if (!selected) return false
    const message = this.messages[selected.messageIndex]
    if (!message || typeof message.content === 'string') return false
    const updated = withoutOptionalPart(message, selected.partIndex)
    this.replaceAt(selected.messageIndex, updated)
    this.compactEmptyAt(selected.messageIndex)
    return true
  }

  truncateLongestText(budget: number): boolean {
    let selected: {
      messageIndex: number
      partIndex: number | null
      text: string
      userPriority: number
    } | null = null
    for (let messageIndex = 0; messageIndex < this.messages.length; messageIndex += 1) {
      const message = this.messages[messageIndex]
      if (!message) continue
      const userPriority = message.role === 'user' ? 1 : 0
      if (typeof message.content === 'string') {
        if (
          message.content.length > 0 &&
          (!selected ||
            userPriority < selected.userPriority ||
            (userPriority === selected.userPriority &&
              message.content.length > selected.text.length))
        ) {
          selected = { messageIndex, partIndex: null, text: message.content, userPriority }
        }
        continue
      }
      for (let partIndex = 0; partIndex < message.content.length; partIndex += 1) {
        const part = message.content[partIndex]
        if (
          part?.type === 'text' &&
          part.text.length > 0 &&
          (!selected ||
            userPriority < selected.userPriority ||
            (userPriority === selected.userPriority && part.text.length > selected.text.length))
        ) {
          selected = { messageIndex, partIndex, text: part.text, userPriority }
        }
      }
    }
    if (!selected) return false

    const excessChars = Math.max(1, (this.currentTokens - budget) * CHARS_PER_TOKEN)
    const replacementText = truncateText(
      selected.text,
      Math.max(0, selected.text.length - excessChars),
    )
    const message = this.messages[selected.messageIndex]
    if (!message) return false

    const updated =
      selected.partIndex === null
        ? withStringContent(message, replacementText)
        : withReplacedTextPart(message, selected.partIndex, replacementText)
    this.replaceAt(selected.messageIndex, updated)
    this.compactEmptyAt(selected.messageIndex)
    return true
  }

  removeNextToolExchange(): boolean {
    const [toolCallId] = pairedToolCallIds(this.messages)
    if (!toolCallId) return false
    const stripped = stripToolExchangeParts(this.messages, toolCallId)
    this.messages = compactEmptyMessages(stripped)
    this.tokenCosts = this.messages.map(estimateChatMessageTokens)
    this.currentTokens = this.tokenCosts.reduce((sum, cost) => sum + cost, 0)
    return true
  }
}

function compactTurnToBudget(
  messages: readonly ModelMessage[],
  budget: number,
): ModelMessage[] {
  if (budget <= 0) return []
  const compactor = new TurnCompactor(messages)

  while (compactor.currentTokens > budget && compactor.elideNextToolResult()) {
    // eliding tool results one by one
  }
  while (compactor.currentTokens > budget && compactor.removeLargestOptionalPart()) {
    // stripping optional attachments/reasoning parts
  }
  while (compactor.currentTokens > budget && compactor.truncateLongestText(budget)) {
    // truncating longest text parts
  }
  while (compactor.currentTokens > budget && compactor.removeNextToolExchange()) {
    // dropping paired tool exchanges
  }
  if (compactor.currentTokens <= budget) return compactor.messages

  // The structural framing itself can exceed an unusually tiny budget. Keep a
  // compact current user message when possible; otherwise an empty history is
  // safer than sending an over-budget or half-paired tool exchange.
  const latestUser = compactor.messages[lastUserIndex(compactor.messages)]
  return latestUser && estimateChatMessageTokens(latestUser) <= budget ? [latestUser] : []
}

/**
 * Fit model history deterministically: elide old tool payloads first, then
 * remove complete oldest user turns. If the newest turn alone is oversized,
 * elide its tool payloads, truncate text, and finally remove whole paired tool
 * exchanges as needed so a call never loses only its result.
 */
export function fitChatMessagesToContextWindow(
  messages: ModelMessage[],
  options: ChatContextWindowOptions,
): ModelMessage[] {
  const window = Math.min(options.contextWindow, PRACTICAL_WINDOW_CEILING)
  const budget = Math.max(
    0,
    Math.floor(
      (window - textTokens(options.systemPrompt) - TURN_RESERVE_TOKENS) * ESTIMATE_HEADROOM,
    ),
  )
  const turns = splitIntoTurns(messages)
  // Retrieved bodies are request-local grounding, not durable conversation
  // context. Keep their call/result shape for provider validity, but never
  // resend a prior user turn's raw tool payload on the next request.
  const priorTurnsHaveResults = turns.slice(0, -1).some((turn) => hasToolResult(turn))
  const requestLocal = priorTurnsHaveResults
    ? turns.map((turn, index) => (index < turns.length - 1 ? turn.map(elideToolResults) : turn))
    : turns
  const requestLocalMessages = requestLocal.flat()
  const { messages: compactedCurrentTurn, changed: discoveryElided } =
    elideDiscoveryResultsBeforeRecordDetails(requestLocalMessages)
  const requestWasCompacted = priorTurnsHaveResults || discoveryElided
  if (totalTokens(compactedCurrentTurn) <= budget) {
    return requestWasCompacted ? compactedCurrentTurn : messages
  }

  // A single user turn may perform several bounded reads. If their combined
  // payload still exceeds the moving budget, retain only the newest results;
  // earlier calls remain paired with an explicit elision marker.
  const elided = splitIntoTurns(
    elideOldestToolResults(compactedCurrentTurn, KEEP_RECENT_TOOL_RESULTS),
  )

  const newest = elided.at(-1)
  if (!newest) return []
  const fittedNewest =
    totalTokens(newest) <= budget ? newest : compactTurnToBudget(newest, budget)
  if (fittedNewest.length === 0) return []

  const kept: ModelMessage[][] = [fittedNewest]
  let used = totalTokens(fittedNewest)
  for (let index = elided.length - 2; index >= 0; index -= 1) {
    const turn = elided[index]
    if (!turn) continue
    const cost = totalTokens(turn)
    if (used + cost > budget) break
    kept.unshift(turn)
    used += cost
  }
  return kept.flat()
}
