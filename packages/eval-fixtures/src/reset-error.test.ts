import { HelixError } from '@helix-db/helix-db'
import { describe, expect, it } from 'vitest'
import { describeResetError } from './reset-error.ts'

describe('describeResetError Helix errors', () => {
  it.each([
    {
      error: HelixError.network('connection failed', '<private-url>'),
      reason: 'Helix unreachable',
      retryable: true,
    },
    {
      error: HelixError.remote(401, '<private-url>', 'Unauthorized'),
      reason: 'Helix authentication refused',
      retryable: false,
    },
    {
      error: HelixError.remote(429, '<private-url>', 'Too Many Requests'),
      reason: 'Helix busy or failing',
      retryable: true,
    },
    {
      error: HelixError.remote(503, '<private-url>', 'Unavailable'),
      reason: 'Helix busy or failing',
      retryable: true,
    },
    {
      error: HelixError.remote(404, '<private-url>', 'Not Found'),
      reason: 'Helix returned HTTP 404',
      retryable: false,
    },
  ])(
    'classifies $reason without exposing the error message',
    ({ error, reason, retryable }) => {
      const classified = describeResetError(error)

      expect(classified).toEqual({ reason, retryable })
      expect(classified.reason).not.toContain('<private-url>')
      expect(error.message).toContain('<private-url>')
    },
  )
})
