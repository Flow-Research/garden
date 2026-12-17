import { isDeepStrictEqual } from 'node:util'
import { beforeAll, describe, expect, it } from 'vitest'
import type { z } from 'zod'
import { extractMeetingNotes } from './extract-meeting-notes'
import { meetingExtractionSchema } from './extraction'
import { meetingExamples } from './extraction.fixtures'

type Findings = z.infer<typeof meetingExtractionSchema>
type Example = (typeof meetingExamples)[number]['expected']

// Only descriptive fields tolerate paraphrases. Attribution and deadlines stay literal.
function wording(value: string | null) {
  return value
    ?.toLowerCase()
    .trim()
    .replace(/\.$/, '')
    .replace(/^(?:for |to )/, '')
    .replace(/\b(?:the|a|an) /g, '')
    .replace('invitation-only', 'by invitation only')
    .replace('legal signoff', 'legal sign-off')
}

// Compare against a complete supporting passage once, regardless of result order.
// Return safe field labels so failed live assertions never print generated content.
function discrepancies(expected: Example, actual: Findings) {
  const issues: string[] = []
  for (const kind of ['decisions', 'actionItems'] as const) {
    const remaining = [...actual[kind]]
    for (const [index, target] of expected[kind].entries()) {
      const label = `${kind}[${index}]`
      const match = remaining.findIndex((candidate) =>
        candidate.evidence.includes(target.evidence),
      )
      const item = remaining[match]
      if (!item) {
        issues.push(`${label} missing supporting passage`)
        continue
      }
      remaining.splice(match, 1)
      if (item.ownerWording !== target.ownerWording)
        issues.push(`${label} ownerWording`)
      if ('outcome' in item && 'outcome' in target) {
        if (wording(item.outcome) !== wording(target.outcome))
          issues.push(`${label} outcome`)
        if (item.project !== target.project) issues.push(`${label} project`)
      }
      if ('deliverable' in item && 'deliverable' in target) {
        if (wording(item.deliverable) !== wording(target.deliverable))
          issues.push(`${label} deliverable`)
        if (item.deadline !== target.deadline) issues.push(`${label} deadline`)
        if (wording(item.purpose) !== wording(target.purpose))
          issues.push(`${label} purpose`)
        if (
          !isDeepStrictEqual(
            [...item.recipients].sort(),
            [...target.recipients].sort(),
          )
        )
          issues.push(`${label} recipients`)
        if (
          !isDeepStrictEqual(
            item.dependencies.map(wording).sort(),
            target.dependencies.map(wording).sort(),
          )
        )
          issues.push(`${label} dependencies`)
      }
    }
    if (remaining.length) issues.push(`${kind} unmatched: ${remaining.length}`)
  }
  return issues
}

describe('meeting extraction grading', () => {
  it('allows reordered findings, recipients and equivalent descriptions', () => {
    const { expected } = meetingExamples[2]
    const actual = meetingExtractionSchema.parse(expected)
    const [first] = actual.actionItems
    expect.assert(first)
    first.recipients.reverse()
    first.deliverable = 'Send draft.'
    actual.actionItems.reverse()
    expect(discrepancies(expected, actual)).toEqual([])
  })

  it('flags missed, duplicated and misattributed findings even with real quotes', () => {
    const { expected } = meetingExamples[0]
    const actual = meetingExtractionSchema.parse(expected)
    actual.decisions = []
    const action = {
      ...expected.actionItems[0],
      ownerWording: 'Rapture',
      recipients: ['Julian'],
      deadline: null,
    }
    actual.actionItems = [action, action]
    expect(discrepancies(expected, actual)).toEqual([
      'decisions[0] missing supporting passage',
      'actionItems[0] ownerWording',
      'actionItems[0] deadline',
      'actionItems[0] recipients',
      'actionItems unmatched: 1',
    ])
  })
})

describe.skipIf(process.env.GARDEN_EVAL_MEETING_NOTES !== '1')(
  'live meeting extraction',
  () => {
    const baseURL = process.env.GARDEN_MODEL_BASE_URL?.trim()
    const modelId = process.env.GARDEN_MODEL_ID?.trim()
    beforeAll(() => {
      expect(
        baseURL,
        'Set GARDEN_MODEL_BASE_URL for the live evaluation',
      ).toBeTruthy()
      expect(
        modelId,
        'Set GARDEN_MODEL_ID for the live evaluation',
      ).toBeTruthy()
    })

    it.for([...meetingExamples])(
      '$name',
      async ({ notes, expected }, { signal }) => {
        const result = await extractMeetingNotes(
          notes,
          {
            AI: {} as Ai,
            GARDEN_MODEL_PROVIDER: 'openai-compatible',
            GARDEN_MODEL_BASE_URL: baseURL,
            GARDEN_MODEL_ID: modelId,
            GARDEN_MODEL_API_KEY: process.env.GARDEN_MODEL_API_KEY,
          },
          signal,
        )
        const issues = result.match({
          ok: (actual) => discrepancies(expected, actual),
          err: (error) => [error.reason],
        })
        expect(issues).toEqual([])
      },
    )
  },
)
