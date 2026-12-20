import { Result } from 'better-result'
import { z } from 'zod'

/**
 * An inbox page is keyset-paginated on (activity_at, item_key), with one
 * position per budget so paging keeps the first-page guarantee that a Meeting
 * approval backfill cannot crowd other cards out of the list. `undefined`
 * starts a budget at its newest card, `null` marks it exhausted, and a tuple
 * continues strictly after that row.
 */
export type InboxCursorPosition = readonly [activityAt: string, itemKey: string]

export type InboxCursor = {
  readonly approvals: InboxCursorPosition | null | undefined
  readonly others: InboxCursorPosition | null | undefined
}

export const EMPTY_INBOX_CURSOR: InboxCursor = {
  approvals: undefined,
  others: undefined,
}

const canonicalTimestampSchema = z.string().refine((value) => {
  // Cursor timestamps are always produced by Date.toISOString(). Requiring
  // that shape keeps values PostgreSQL cannot parse (year 0000, signed
  // expanded years, impossible calendar dates) out of the ::timestamptz cast.
  const match = /^(\d{4})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.exec(value)
  if (!match || Number(match[1]) < 1) return false
  const time = Date.parse(value)
  return !Number.isNaN(time) && new Date(time).toISOString() === value
}, 'Invalid position')

const positionSchema = z.tuple([canonicalTimestampSchema, z.string().min(1)])

const cursorPayloadSchema = z.object({
  v: z.literal(1),
  approvals: positionSchema.nullable().optional(),
  others: positionSchema.nullable().optional(),
})

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64UrlToBytes(value: string): Uint8Array {
  const padded = value.padEnd(
    value.length + ((4 - (value.length % 4)) % 4),
    '=',
  )
  const binary = atob(padded.replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from(binary, (character) => character.charCodeAt(0))
}

export function encodeInboxCursor(cursor: {
  approvals: InboxCursorPosition | null
  others: InboxCursorPosition | null
}): string {
  const payload = JSON.stringify({ v: 1, ...cursor })
  return bytesToBase64Url(new TextEncoder().encode(payload))
}

export function decodeInboxCursor(
  value: string | undefined,
): Result<InboxCursor, Error> {
  if (value === undefined) return Result.ok(EMPTY_INBOX_CURSOR)
  return Result.try(() => {
    const decoded = new TextDecoder().decode(base64UrlToBytes(value))
    const raw: unknown = JSON.parse(decoded)
    const validated = cursorPayloadSchema.safeParse(raw)
    if (!validated.success) throw new Error('Invalid inbox cursor')
    return {
      approvals: validated.data.approvals,
      others: validated.data.others,
    } satisfies InboxCursor
  })
}
