import { describe, expect, it } from 'vitest'
import { shortenGitHubListResult } from './list-results.ts'

describe('short GitHub list results', () => {
  it('returns unlisted results and items with no selected fields by reference', () => {
    const result = { value: 'untouched' }
    const item = { custom: true }
    expect(shortenGitHubListResult('issue_read', result)).toBe(result)
    const shortened = shortenGitHubListResult('list_issues', [item])
    if (!Array.isArray(shortened)) throw new Error('Expected an array')
    expect(shortened[0]).toBe(item)
  })

  it('keeps non-object items in a list', () => {
    const item = 'invalid item'
    expect(shortenGitHubListResult('list_issues', [item])).toEqual([item])
  })
})
