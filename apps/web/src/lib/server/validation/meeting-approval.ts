import { z } from 'zod'

/** A decision names the Drive version and the Meetings the reviewer actually saw. */
export const meetingApprovalDecisionSchema = z.strictObject({
  action: z.enum(['request', 'keep_private', 'approve', 'reject']),
  modifiedTime: z.iso.datetime({ offset: true }),
  meetingKeys: z.array(z.string().min(1)).min(1),
})

/** A reviewer's decision, bound to what the review showed. */
export type MeetingApprovalDecision = z.infer<
  typeof meetingApprovalDecisionSchema
>

/**
 * What a reviewer sees. `syncing` counts listed Meetings that Calendar has not
 * written yet. A decision does not cover them; each gets its own review.
 */
export type MeetingApprovalReview = {
  stage: 'organizer' | 'admin'
  organizerCount: number
  meetings: { key: string; title: string; occurredAt: string | null }[]
  syncing: number
  label: string
  body: string
  modifiedTime: string
}
