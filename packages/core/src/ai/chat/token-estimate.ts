import type {
  AssistantModelMessage,
  ModelMessage,
  ToolModelMessage,
  UserModelMessage,
} from 'ai'

export const CHARS_PER_TOKEN = 4
const IMAGE_TOKENS = 1_600
const MESSAGE_OVERHEAD_TOKENS = 4
const OMITTED_CHAT_ATTACHMENT =
  '[An attachment was left out to fit the context window. Its contents are not visible to you.]'

export type ContentPart = Exclude<ModelMessage['content'], string>[number]

export function textTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN)
}

export function partTokens(part: ContentPart): number {
  switch (part.type) {
    case 'text':
    case 'reasoning':
      return textTokens(part.text)
    case 'image':
      return IMAGE_TOKENS
    case 'file':
      // `convertToModelMessages` emits attached images as file parts; their
      // base64 payload is billed as an image, not as text.
      return part.mediaType.startsWith('image/')
        ? IMAGE_TOKENS
        : textTokens(JSON.stringify(part))
    default:
      return textTokens(JSON.stringify(part))
  }
}

/** Estimate a model message's token cost without making a provider call. */
export function estimateChatMessageTokens(message: ModelMessage): number {
  const content: string | readonly ContentPart[] = message.content
  if (typeof content === 'string') {
    return MESSAGE_OVERHEAD_TOKENS + textTokens(content)
  }
  return content.reduce((total, part) => total + partTokens(part), MESSAGE_OVERHEAD_TOKENS)
}

export function totalTokens(messages: readonly ModelMessage[]): number {
  return messages.reduce((total, message) => total + estimateChatMessageTokens(message), 0)
}

/** Filter array parts on any non-string `ModelMessage` while preserving its union variant. */
export function filterMessageParts(
  message: ModelMessage,
  predicate: (part: ContentPart, index: number) => boolean,
): ModelMessage {
  if (typeof message.content === 'string') return message
  switch (message.role) {
    case 'user': {
      const content: Exclude<UserModelMessage['content'], string> = message.content.filter(
        (part, index) => predicate(part, index),
      )
      return { ...message, content }
    }
    case 'assistant': {
      const content: Exclude<AssistantModelMessage['content'], string> = message.content.filter(
        (part, index) => predicate(part, index),
      )
      return { ...message, content }
    }
    case 'tool': {
      const content: ToolModelMessage['content'] = message.content.filter((part, index) =>
        predicate(part, index),
      )
      return { ...message, content }
    }
    case 'system':
      return message
  }
}

/**
 * Remove one part that the model can do without. An attachment leaves a note
 * behind, so the model never answers as if the user had sent only text.
 */
export function withoutOptionalPart(message: ModelMessage, partIndex: number): ModelMessage {
  if (message.role !== 'user' || typeof message.content === 'string') {
    return filterMessageParts(message, (_, index) => index !== partIndex)
  }
  return {
    ...message,
    content: message.content.map((part, index) =>
      index === partIndex ? { type: 'text' as const, text: OMITTED_CHAT_ATTACHMENT } : part,
    ),
  }
}

/** Replace string content on any `ModelMessage` that carries string content. */
export function withStringContent(message: ModelMessage, content: string): ModelMessage {
  switch (message.role) {
    case 'system':
      return { ...message, content }
    case 'user':
      return { ...message, content }
    case 'assistant':
      return { ...message, content }
    case 'tool':
      return message
  }
}

/** Replace a single text part at `partIndex` without widening the `ModelMessage` union. */
export function withReplacedTextPart(
  message: ModelMessage,
  partIndex: number,
  replacementText: string,
): ModelMessage {
  if (typeof message.content === 'string') return message
  switch (message.role) {
    case 'user':
      return {
        ...message,
        content: message.content.map((part, index) =>
          index === partIndex && part.type === 'text'
            ? { ...part, text: replacementText }
            : part,
        ),
      }
    case 'assistant':
      return {
        ...message,
        content: message.content.map((part, index) =>
          index === partIndex && part.type === 'text'
            ? { ...part, text: replacementText }
            : part,
        ),
      }
    case 'tool':
    case 'system':
      return message
  }
}
