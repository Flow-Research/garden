import type { GeminiNotesPreview } from '../meeting-source/gemini-notes'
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

/** Everyone invited, read from the Meeting; null when the guest list is incomplete. */
export type MeetingPeople = { count: number; names: string[] } | null

/**
 * What a reviewer sees. `syncing` counts listed Meetings that Calendar has not
 * written yet. A decision does not cover them; each gets its own review.
 * `meetings` is latest first. `preview` is Gemini's own Summary and Decisions,
 * and `body` is the full notes behind "Read full notes".
 */
export type MeetingApprovalReview = {
  stage: 'attendee' | 'admin'
  meetings: {
    key: string
    title: string
    occurredAt: string | null
    people: MeetingPeople
  }[]
  syncing: number
  label: string
  body: string
  preview: GeminiNotesPreview
  modifiedTime: string
}

/** Names one Inbox card after its latest Meeting. `people` is null when unknown. */
export type MeetingApprovalSummary = {
  id: string
  title: string
  occurredAt: string | null
  people: number | null
  moreMeetings: number
}
