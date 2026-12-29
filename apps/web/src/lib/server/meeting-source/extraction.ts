import { meetingExtractionSchema } from '@garden/db/validation'

export { meetingExtractionSchema } from '@garden/db/validation'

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
