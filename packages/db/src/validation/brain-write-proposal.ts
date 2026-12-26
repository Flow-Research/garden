import { z } from 'zod'

const brainItemIdSchema = z.string().trim().min(1)

const decisionLinksSchema = z
  .object({
    decidedByItemId: brainItemIdSchema.nullable(),
    aboutProjectItemId: brainItemIdSchema.nullable(),
  })
  .strict()

/** Meeting-backed submissions always carry verifiable source evidence. */
export const meetingProposalSchema = z
  .object({
    proposalType: z.literal('decision'),
    claim: z.string().trim().min(1).max(2000),
    kind: z.literal('decision'),
    sourceMeetingItemId: brainItemIdSchema,
    sourceDocumentKey: brainItemIdSchema,
    sourceDocumentRevision: brainItemIdSchema,
    supportingPassage: z.string().trim().min(1).max(10000),
    links: decisionLinksSchema,
  })
  .strict()

export type MeetingProposal = z.infer<typeof meetingProposalSchema>

/** Shared payload for Brain write-back proposals across runtime, database, and Inbox. */
export const brainWriteProposalPayloadSchema = z.discriminatedUnion(
  'proposalType',
  [
    meetingProposalSchema,
    z
      .object({
        proposalType: z.literal('knowledge'),
        claim: z.string().trim().min(1).max(2000),
        kind: z
          .string()
          .trim()
          .min(1)
          .max(60)
          .refine(
            (kind) => kind.toLowerCase() !== 'decision',
            'Decisions require a decision proposal with source evidence.',
          ),
      })
      .strict(),
  ],
)

export type BrainWriteProposalPayload = z.infer<
  typeof brainWriteProposalPayloadSchema
>
