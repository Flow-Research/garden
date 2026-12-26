import { describe, expect, it } from 'vitest'
import {
  meetingExtractionForNotes,
  meetingExtractionSchema,
} from './extraction'
import { meetingExamples } from './extraction.fixtures'

describe('meeting extraction contract', () => {
  it.each(meetingExamples)(
    'accepts $name without rewriting it',
    ({ notes, expected }) => {
      expect(meetingExtractionForNotes(notes).parse(expected)).toEqual(expected)
    },
  )

  const { notes, expected } = meetingExamples[0]
  const decision = expected.decisions[0]
  const action = expected.actionItems[0]

  it.each([
    { decisions: [] },
    { ...expected, approved: true },
    { ...expected, decisions: [{ ...decision, projectId: 'atlas' }] },
    { ...expected, decisions: [{ ...decision, outcome: '  ' }] },
    { ...expected, decisions: [{ ...decision, evidence: '' }] },
    { ...expected, actionItems: [{ ...action, assigneeId: 'julian' }] },
    { ...expected, actionItems: [{ ...action, deliverable: '\n' }] },
    { ...expected, actionItems: [{ ...action, deadline: undefined }] },
    { ...expected, actionItems: [{ ...action, recipients: [''] }] },
    { ...expected, actionItems: [{ ...action, ownerWording: '' }] },
  ])('rejects malformed or downstream fields in case %#', (candidate) => {
    expect(meetingExtractionSchema.safeParse(candidate).success).toBe(false)
  })

  it('identifies unsupported passages and owner wording on the affected items', () => {
    const parsed = meetingExtractionForNotes(notes).safeParse({
      decisions: [
        { ...decision, evidence: 'Rapture decided to publish the notes.' },
      ],
      actionItems: [action, { ...action, ownerWording: 'Ada' }],
    })
    expect(parsed.error?.issues.map((issue) => issue.path)).toEqual([
      ['decisions', 0, 'evidence'],
      ['actionItems', 1, 'ownerWording'],
    ])
  })

  it('checks action evidence against this version of the notes', () => {
    const edited = notes.replace('18 December', '19 December')
    expect(
      meetingExtractionForNotes(edited).safeParse(expected).error?.issues,
    ).toMatchObject([{ path: ['actionItems', 0, 'evidence'] }])
  })
})
