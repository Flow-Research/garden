import { z } from 'zod'

/** A decision names the Drive version the reviewer actually saw. */
export const meetingApprovalDecisionSchema = z.strictObject({
  action: z.enum(['approve', 'reject']),
  modifiedTime: z.iso.datetime({ offset: true }),
})

export type MeetingApprovalDecision = z.infer<
  typeof meetingApprovalDecisionSchema
>

export type MeetingApprovalReview = {
  meetings: { title: string; occurredAt: string | null }[]
  body: string
  modifiedTime: string
}
