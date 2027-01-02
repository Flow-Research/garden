import { z } from 'zod'

/** Private decision review content returned only after live source checks. */
export const decisionProposalReviewSchema = z.strictObject({
  id: z.uuid(),
  claim: z.string(),
  sourceMeetingItemId: z.string().min(1),
  sourceMeetingTitle: z.string(),
  visibility: z.string(),
  supportingPassage: z.string(),
  links: z.strictObject({
    decidedByItemId: z.string().nullable(),
    decidedByLabel: z.string().nullable(),
    aboutProjectItemId: z.string().nullable(),
    aboutProjectLabel: z.string().nullable(),
  }),
  reviewVersion: z.number().int().nonnegative(),
  publishStatus: z.enum(['not_required', 'pending', 'failed', 'published']),
  /**
   * Outcome of a similar earlier finding. Its text and reviewer stay private.
   * `published` was saved in Brain; `approved` has no confirmed save.
   */
  similarOutcome: z.enum(['approved', 'published', 'rejected']).nullable(),
  approvedBy: z.string().nullable(),
  approvedAt: z.iso.datetime().nullable(),
})

export type DecisionProposalReview = z.infer<
  typeof decisionProposalReviewSchema
>

/** What an Inbox row may show of a decision, read with the review's checks. */
export const decisionProposalSummarySchema = z.strictObject({
  id: z.uuid(),
  claim: z.string(),
  meetingTitle: z.string(),
})

export type DecisionProposalSummary = z.infer<
  typeof decisionProposalSummarySchema
>
