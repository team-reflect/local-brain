import { describe, expect, it } from 'vitest'
import { uniqueNormalizedEmails, uniqueTrimmed } from './unique-values'

describe('uniqueTrimmed', () => {
  it('trims, drops blanks, and keeps the first occurrence in order', () => {
    expect(uniqueTrimmed([' b ', 'a', '', '  ', 'b', 'A'])).toEqual(['b', 'a', 'A'])
  })
})

describe('uniqueNormalizedEmails', () => {
  it('folds case before deduplicating', () => {
    expect(uniqueNormalizedEmails([' B@x.com', 'a@x.com', ' ', 'b@X.com'])).toEqual([
      'b@x.com',
      'a@x.com',
    ])
  })
})
