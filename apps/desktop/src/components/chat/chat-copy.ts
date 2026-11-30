import type { UIMessage } from 'ai'

/**
 * Extract the assistant's answer markdown for one message, ready for the
 * clipboard: non-empty trimmed text parts joined by blank lines, preserving
 * raw markdown (`[[record:...]]` citations included).
 *
 * Tool calls, reasoning parts, file parts, notices, and blank strings are
 * ignored. Returns `null` when the message contains no answer text.
 */
export function assistantReplyMarkdown(message: UIMessage): string | null {
  const chunks: string[] = []
  for (const part of message.parts) {
    if (part.type !== 'text') continue
    const text = typeof part.text === 'string' ? part.text.trim() : ''
    if (text.length > 0) {
      chunks.push(text)
    }
  }
  return chunks.length === 0 ? null : chunks.join('\n\n')
}
