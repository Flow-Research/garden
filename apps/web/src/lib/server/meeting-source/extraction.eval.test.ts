import { isDeepStrictEqual } from 'node:util'
import { beforeAll, describe, expect, it } from 'vitest'
import type { z } from 'zod'
import { extractMeetingNotes } from './extract-meeting-notes'
import {
  meetingExtractionForNotes,
  meetingExtractionSchema,
} from './extraction'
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

function differingFields(
  target: Example[keyof Example][number],
  item: Findings[keyof Findings][number],
) {
  const fields: string[] = []
  if (item.ownerWording !== target.ownerWording) fields.push('ownerWording')
  if ('outcome' in item && 'outcome' in target) {
    if (wording(item.outcome) !== wording(target.outcome))
      fields.push('outcome')
    if (item.project !== target.project) fields.push('project')
  }
  if ('deliverable' in item && 'deliverable' in target) {
    if (wording(item.deliverable) !== wording(target.deliverable))
      fields.push('deliverable')
    if (item.deadline !== target.deadline) fields.push('deadline')
    if (wording(item.purpose) !== wording(target.purpose))
      fields.push('purpose')
    if (
      !isDeepStrictEqual(
        [...item.recipients].sort(),
        [...target.recipients].sort(),
      )
    )
      fields.push('recipients')
    if (
      !isDeepStrictEqual(
        item.dependencies.map(wording).sort(),
        target.dependencies.map(wording).sort(),
      )
    )
      fields.push('dependencies')
  }
  return fields
}

// Compare against a complete supporting passage once, regardless of result order.
// Return safe field labels so failed live assertions never print generated content.
function discrepancies(expected: Example, actual: Findings) {
  const issues: string[] = []
  for (const kind of ['decisions', 'actionItems'] as const) {
    const remaining = [...actual[kind]]
    const pending = new Map([...expected[kind]].entries())

    // A broad quote may cover several actions. Match correct findings before diagnosing the rest.
    for (const [index, target] of pending) {
      const match = remaining.findIndex(
        (item) =>
          item.evidence.includes(target.evidence) &&
          differingFields(target, item).length === 0,
      )
      if (match < 0) continue
      remaining.splice(match, 1)
      pending.delete(index)
    }

    for (const [index, target] of pending) {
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
      for (const field of differingFields(target, item))
        issues.push(`${label} ${field}`)
    }
    if (remaining.length) issues.push(`${kind} unmatched: ${remaining.length}`)
  }
  return issues
}

describe('meeting extraction grading', () => {
  it('matches reversed actions that all quote the same passage', () => {
    const { notes, expected } = meetingExamples[2]
    const actual = meetingExtractionForNotes(notes).parse({
      decisions: [],
      actionItems: expected.actionItems
        .map((item) => ({ ...item, evidence: notes }))
        .reverse(),
    })
    expect(discrepancies(expected, actual)).toEqual([])
  })

  it('keeps a shared quote with its matching action when another is missing', () => {
    const { notes, expected } = meetingExamples[2]
    const actual = meetingExtractionForNotes(notes).parse({
      decisions: [],
      actionItems: expected.actionItems
        .slice(1)
        .map((item) => ({ ...item, evidence: notes })),
    })
    expect(discrepancies(expected, actual)).toEqual([
      'actionItems[0] missing supporting passage',
    ])
  })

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
            GARDEN_MODEL_CONTEXT_WINDOW_TOKENS:
              process.env.GARDEN_MODEL_CONTEXT_WINDOW_TOKENS,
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
