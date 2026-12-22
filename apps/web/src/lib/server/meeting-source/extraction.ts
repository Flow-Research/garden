import { z } from 'zod'

const text = z
  .string()
  .min(1)
  // Some structured-output engines treat JSON Schema patterns as whole-string matches.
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

/** Checks raw findings against the saved Document body without changing quoted text. */
export function meetingExtractionForNotes(notes: string) {
  return meetingExtractionSchema.superRefine((result, ctx) => {
    for (const list of ['decisions', 'actionItems'] as const) {
      result[list].forEach(({ evidence, ownerWording }, index) => {
        if (!notes.includes(evidence)) {
          ctx.addIssue({
            code: 'custom',
            path: [list, index, 'evidence'],
            message: 'Evidence must match a passage in the saved notes.',
          })
        }
        if (ownerWording !== null && !evidence.includes(ownerWording)) {
          ctx.addIssue({
            code: 'custom',
            path: [list, index, 'ownerWording'],
            message: 'Owner wording must appear in the evidence.',
          })
        }
      })
    }
  })
}
