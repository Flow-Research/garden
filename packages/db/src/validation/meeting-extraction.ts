import { z } from 'zod'

const text = z
  .string()
  .min(1)
  // Structured-output engines can treat JSON Schema patterns as whole-string matches.
  .refine((value) => /\S/.test(value))
const attribution = {
  ownerWording: text.nullable(),
  evidence: text,
}

const decision = z.strictObject({
  ...attribution,
  outcome: text,
  project: text.nullable(),
})

const actionItem = z.strictObject({
  ...attribution,
  deliverable: text,
  recipients: z.array(text),
  purpose: text.nullable(),
  dependencies: z.array(text),
  deadline: text.nullable(),
})

/** Raw meeting findings before identity resolution or review. */
export const meetingExtractionSchema = z.strictObject({
  decisions: z.array(decision),
  actionItems: z.array(actionItem),
})
