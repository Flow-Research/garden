import { z } from 'zod'
import { NEEDS_YOU_GROUPS } from '@/lib/inbox/sections'

/** Items waiting on the reader across the whole Inbox, by Needs you group. */
export const needsYouCountsSchema = z.strictObject({
  total: z.number().int().nonnegative(),
  groups: z.record(z.enum(NEEDS_YOU_GROUPS), z.number().int().nonnegative()),
})

export type NeedsYouCounts = z.infer<typeof needsYouCountsSchema>
