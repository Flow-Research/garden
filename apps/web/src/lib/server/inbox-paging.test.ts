import { describe, expect, it } from 'vitest'
import { decodeInboxCursor, encodeInboxCursor } from './inbox-paging'

describe('inbox cursor', () => {
  it('round-trips valid positions and exhausted budgets', () => {
    const encoded = encodeInboxCursor({
      approvals: ['2026-12-01T00:00:05.000Z', 'meeting_approval:a'],
      others: null,
    })

    const decoded = decodeInboxCursor(encoded)

    expect(decoded.isOk()).toBe(true)
    if (decoded.isErr()) return
    expect(decoded.value).toEqual({
      approvals: ['2026-12-01T00:00:05.000Z', 'meeting_approval:a'],
      others: null,
    })
  })

  it('treats a missing cursor as the top of both budgets', () => {
    const decoded = decodeInboxCursor(undefined)

    expect(decoded.isOk()).toBe(true)
    if (decoded.isErr()) return
    expect(decoded.value).toEqual({ approvals: undefined, others: undefined })
  })

  it('rejects an impossible calendar date instead of passing it to SQL', () => {
    const encoded = encodeInboxCursor({
      approvals: ['2026-02-30T00:00:00.000Z', 'meeting_approval:a'],
      others: null,
    })

    expect(decodeInboxCursor(encoded).isErr()).toBe(true)
  })

  it('rejects timestamps PostgreSQL cannot parse', () => {
    for (const timestamp of [
      '0000-01-01T00:00:00.000Z',
      '+010000-01-01T00:00:00.000Z',
    ]) {
      const encoded = encodeInboxCursor({
        approvals: [timestamp, 'meeting_approval:a'],
        others: null,
      })
      expect(decodeInboxCursor(encoded).isErr()).toBe(true)
    }
  })

  it('rejects a malformed cursor', () => {
    expect(decodeInboxCursor('not-a-cursor').isErr()).toBe(true)
  })
})
