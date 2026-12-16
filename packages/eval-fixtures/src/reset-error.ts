import { HelixError } from '@helix-db/helix-db'

const connectionFailures = new Map([
  ['ECONNREFUSED', 'connection refused'],
  ['ECONNRESET', 'connection reset'],
  ['ETIMEDOUT', 'connection timed out'],
  ['EHOSTUNREACH', 'host unreachable'],
  ['ENETUNREACH', 'network unreachable'],
  ['ENOTFOUND', 'DNS lookup failed'],
  ['EAI_AGAIN', 'temporary DNS failure'],
  ['08000', 'database connection exception'],
  ['08001', 'database connection failed'],
  ['08003', 'database connection no longer exists'],
  ['08006', 'database connection lost'],
  ['57P01', 'database shutting down'],
  ['57P03', 'database starting up'],
])

const otherFailures = new Map([
  ['28P01', 'database authentication failed'],
  ['28000', 'database authentication refused'],
  ['3D000', 'database does not exist'],
  ['42501', 'insufficient database permissions'],
  ['42P01', 'database table is missing'],
  ['23503', 'foreign key blocked the reset'],
  ['23505', 'a duplicate record blocked the reset'],
  ['57014', 'database cancelled the statement'],
  ['AccessDenied', 'storage access denied'],
  ['NoSuchBucket', 'storage bucket does not exist'],
  ['TimeoutError', 'request timed out'],
  ['AbortError', 'request was cancelled'],
])

/** Classifies reset causes without returning any raw message, URL or identifier. */
export function describeResetError(error: unknown): {
  reason: string
  retryable: boolean
} {
  let cursor = error
  for (let depth = 0; depth < 6; depth += 1) {
    if (typeof cursor !== 'object' || cursor === null) break
    if (cursor instanceof HelixError) {
      if (cursor.kind === 'Network') {
        return { reason: 'Helix unreachable', retryable: true }
      }
      if (cursor.kind === 'Remote') {
        if (cursor.statusCode === 401 || cursor.statusCode === 403) {
          return { reason: 'Helix authentication refused', retryable: false }
        }
        if (
          cursor.statusCode === 429 ||
          (cursor.statusCode !== undefined &&
            cursor.statusCode >= 500 &&
            cursor.statusCode < 600)
        ) {
          return { reason: 'Helix busy or failing', retryable: true }
        }
        if (cursor.statusCode !== undefined) {
          return {
            reason: 'Helix returned HTTP ' + cursor.statusCode,
            retryable: false,
          }
        }
      }
      return { reason: 'unclassified store error', retryable: false }
    }
    for (const key of ['code', 'name'] as const) {
      const value = Reflect.get(cursor, key)
      if (typeof value !== 'string') continue
      const connection = connectionFailures.get(value)
      if (connection) return { reason: connection, retryable: true }
      const other = otherFailures.get(value)
      if (other) return { reason: other, retryable: false }
    }
    if (
      cursor instanceof Error &&
      cursor.message === 'Connection terminated unexpectedly'
    ) {
      return {
        reason: 'database connection terminated',
        retryable: true,
      }
    }
    cursor = Reflect.get(cursor, 'cause')
  }
  return { reason: 'unclassified store error', retryable: false }
}
