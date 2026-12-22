import { beforeEach, describe, expect, it } from 'vitest'
import { createConversation, getConversation, updateConversationTitle } from '../index'
import { freshDatabase, installSqliteBridge } from './sqlite-harness.mjs'

describe('Chat conversation titles', () => {
  beforeEach(() => installSqliteBridge(freshDatabase()))

  it('replaces an expected title but keeps a rename that happened first', async () => {
    await createConversation({ id: 'chat-1', title: 'What did Maya promise?' })

    expect(
      await updateConversationTitle('chat-1', 'Maya Budget', undefined, 'What did Maya promise?'),
    ).toBe(1)
    await updateConversationTitle('chat-1', 'My own title')
    expect(
      await updateConversationTitle('chat-1', 'Generated', undefined, 'Maya Budget'),
    ).toBe(0)
    expect((await getConversation('chat-1'))?.title).toBe('My own title')
  })
})
