import { describe, expect, it } from 'vitest'
import { collapseSpacing, matchFindings, wordOverlap } from './repeat-matching'

const runId = 'meeting-extraction:file'
const proposalKeyOf = async (passage: string, position: number) =>
  JSON.stringify([passage, position])

const reviewed = (
  supportingPassage: string,
  {
    id = 'earlier',
    position = 0,
    decidedAt = new Date('2026-12-01T10:00:00Z'),
    createdAt = new Date('2026-12-01T09:00:00Z'),
    sourceDocumentRevision = 'first',
  } = {},
) => ({
  id,
  supportingPassage,
  decidedAt,
  createdAt,
  sourceDocumentRevision,
  operationKey: `${runId}:${JSON.stringify([collapseSpacing(supportingPassage), position])}:claim-hash`,
})

const matchAll = async (
  passages: readonly string[],
  earlier: ReturnType<typeof reviewed>[],
  notes = passages.join('\n'),
  submitted: Parameters<typeof matchFindings>[0]['submitted'] = [],
) => {
  const matches = await matchFindings({
    findings: passages.map((passage) => ({ passage })),
    notes,
    reviewed: earlier,
    submitted,
    runId,
    proposalKeyOf,
  })
  return matches.map(({ match }) => match)
}

const duplicate = { kind: 'duplicate' }
const similar = { kind: 'similar', proposalId: 'earlier' }
const fresh = { kind: 'new' }
const policy = 'Julian will send the policy by Friday.'

describe('formatting', () => {
  it.each([
    ['nothing', policy, policy],
    ['spacing', policy, 'Julian  will send\nthe policy by\u00a0Friday.'],
    ['letter case', policy, 'julian will send the Policy by Friday.'],
    ['trailing punctuation', policy, 'Julian will send the policy by Friday'],
    ['quote style', 'Call it “Atlas’s beta”.', `Call it "Atlas's beta".`],
    ['dash style', 'Ship it — in 5–10 days.', 'Ship it - in 5-10 days.'],
  ])('skips a passage when %s changes', async (_, before, after) => {
    await expect(matchAll([after], [reviewed(before)])).resolves.toEqual([
      duplicate,
    ])
  })

  it.each([
    [
      'a decimal point',
      'The budget is $1.5 million.',
      'The budget is $15 million.',
    ],
    ['a sign', 'Set the offset to -5.', 'Set the offset to 5.'],
    ['a currency', 'Set the price to $5.', 'Set the price to €5.'],
    ['a percentage', 'Cut the budget by 5%.', 'Cut the budget by 5.'],
    [
      'a question mark',
      'We will share the meeting notes.',
      'We will share the meeting notes?',
    ],
    [
      'an ellipsis',
      'We will share the meeting notes.',
      'We will share the meeting notes...',
    ],
    [
      'the case inside a unit',
      'Limit transfers to 10 Mbps.',
      'Limit transfers to 10 MBps.',
    ],
    ['a unit prefix', 'Use 1 mW per sensor.', 'Use 1 MW per sensor.'],
    [
      'the first letter of a unit',
      'Add 5 mg to each sample.',
      'Add 5 Mg to each sample.',
    ],
    [
      'an acronym',
      'Send the draft to us first.',
      'Send the draft to US first.',
    ],
  ])('never skips a change to %s', async (_, before, after) => {
    await expect(matchAll([after], [reviewed(before)])).resolves.toEqual([
      similar,
    ])
  })
})

/**
 * Sets the cutoff. `edit` is one finding reworded, `separate` is two findings
 * that share sentence structure. Known errors are listed as they behave.
 */
describe('word overlap', () => {
  it.each([
    [
      'edit',
      'added word',
      policy,
      'Julian will send the revised policy by Friday.',
    ],
    ['edit', 'fixed typo', 'Julain will send the policy by Friday.', policy],
    ['edit', 'reworded', policy, 'By Friday, Julian will send out the policy.'],
    ['edit', 'changed date', policy, 'Julian will send the policy by Monday.'],
    ['edit', 'changed owner', policy, 'Ada will send the policy by Friday.'],
    [
      'edit',
      'changed number',
      'The budget is $1.5 million.',
      'The budget is $2 million.',
    ],
    ['edit', 'added "not"', 'We will share notes.', 'We will not share notes.'],
    [
      'edit',
      'added scope',
      'The team agreed to use Postgres for billing.',
      'The team agreed to use Postgres for billing and invoicing.',
    ],
    [
      'edit',
      'two added words',
      'We decided to move the launch to March.',
      'We decided to move the public launch to early March.',
    ],
    [
      'separate',
      'same verb and tools',
      'The team agreed to use Postgres for billing.',
      'The team agreed to use Slack for support.',
    ],
    [
      'separate',
      'same owner and date',
      policy,
      'Julian will book the venue by Friday.',
    ],
    [
      'separate',
      'same opening',
      'The team agreed to use Postgres for billing.',
      'The team agreed to drop support for Safari.',
    ],
    [
      'separate',
      'same decision-maker',
      'Ada decided to keep notes private.',
      'Ada decided to keep the Friday standup.',
    ],
    [
      'separate',
      'same place',
      'We will hire two engineers in Lagos.',
      'We will open an office in Lagos.',
    ],
    [
      'separate',
      'same heading',
      'Final decision for Atlas: launch by invitation only.',
      'Final decision for Apollo: delay the launch until June.',
    ],
  ] as const)('%s, %s', async (kind, _, before, after) => {
    if (kind === 'edit')
      expect(wordOverlap(before, after)).toBeGreaterThanOrEqual(0.8)
    else expect(wordOverlap(before, after)).toBeLessThanOrEqual(0.75)
    await expect(matchAll([after], [reviewed(before)])).resolves.toEqual([
      kind === 'edit' ? similar : fresh,
    ])
  })

  it.each([
    [
      'full rewrite',
      policy,
      'The revised policy goes out from Julian before the weekend.',
    ],
    [
      'heavy rewording',
      'Ada decided to keep notes private.',
      'Ada decided that the notes stay private.',
    ],
    [
      'one word of a four-word sentence',
      'Launch moves to March.',
      'Launch moves to April.',
    ],
  ])('known miss, no label: %s', async (_, before, after) => {
    await expect(matchAll([after], [reviewed(before)])).resolves.toEqual([
      fresh,
    ])
  })

  it('known false label: a separate finding that differs by one word', async () => {
    await expect(
      matchAll(['Julian will send the invoice by Friday.'], [reviewed(policy)]),
    ).resolves.toEqual([similar])
  })
})

describe('a passage still in the notes', () => {
  it('does not link a separate finding with similar wording', async () => {
    const other = 'Julian will send the invoice by Friday.'
    await expect(
      matchAll([other], [reviewed(policy)], `${policy} ${other}`),
    ).resolves.toEqual([fresh])
  })

  it.each([
    ['a date', 'Notes 24 Dec 2026\n'],
    ['a time', '10:30 '],
  ])('recognises the passage right after %s', async (_, before) => {
    const other = 'Julian will send the invoice by Friday.'
    for (const wording of [policy, 'julian will send the policy by friday'])
      await expect(
        matchAll([other], [reviewed(wording)], `${before}${policy}\n${other}`),
      ).resolves.toEqual([fresh])
  })

  it('recognises the passage when its trailing punctuation changed', async () => {
    const plain = 'Julian will send the policy by Friday'
    const other = 'Julian will send the invoice by Friday.'
    for (const notes of [`${plain}\n${other}`, `${other} ${plain}; thanks.`])
      await expect(
        matchAll([plain, other], [reviewed(policy)], notes),
      ).resolves.toEqual([duplicate, fresh])
  })

  it.each([
    ['longer', 'send the policy by Friday', policy],
    ['shorter', policy, 'send the policy by Friday'],
  ])('links a %s quote of the same sentence', async (_, before, after) => {
    await expect(
      matchAll([after], [reviewed(before)], `Notes. ${policy} Thanks.`),
    ).resolves.toEqual([similar])
  })

  it('does not treat part of a word as a quote', async () => {
    const notes = 'Ship plan A. Ship plan Atlas.'
    await expect(
      matchAll(['Ship plan Atlas.'], [reviewed('Ship plan A')], notes),
    ).resolves.toEqual([fresh])
  })
})

describe('a passage submitted before', () => {
  const invoice = 'Julian will send the invoice by Friday.'
  const card = (
    supportingPassage: string,
    {
      createdAt = new Date('2026-12-01T09:00:00Z'),
      sourceDocumentRevision = 'first',
      similarToProposalId = null as string | null,
    } = {},
  ) => ({
    supportingPassage,
    createdAt,
    sourceDocumentRevision,
    similarToProposalId,
  })
  const later = {
    createdAt: new Date('2026-12-02T09:00:00Z'),
    sourceDocumentRevision: 'second',
  }

  it.each([
    ['from the same notes', card(invoice)],
    ['after it', card(invoice, later)],
    ['with other formatting', card('julian will send the invoice by Friday')],
  ])(
    'gets no label when a finding submitted %s is deleted',
    async (_, before) => {
      await expect(
        matchAll([invoice], [reviewed(policy)], invoice, [before]),
      ).resolves.toEqual([fresh])
    },
  )

  it('keeps the label it had', async () => {
    await expect(
      matchAll([invoice], [reviewed(policy)], invoice, [
        card(invoice, { ...later, similarToProposalId: 'earlier' }),
      ]),
    ).resolves.toEqual([similar])
  })

  it('is labelled when a reviewed edit of it is reverted', async () => {
    const revised = 'Julian will send the revised policy by Friday.'
    await expect(
      matchAll([policy], [reviewed(revised, later)], policy, [card(policy)]),
    ).resolves.toEqual([similar])
  })
})

describe('several findings', () => {
  it('skips only the reviewed finding of a shared passage', async () => {
    const plain = 'Julian will send the policy by friday'
    for (const passage of [policy, plain]) {
      await expect(
        matchAll([passage, passage], [reviewed(policy)]),
      ).resolves.toEqual([duplicate, fresh])
      await expect(
        matchAll([passage, passage], [reviewed(policy, { position: 1 })]),
      ).resolves.toEqual([fresh, duplicate])
    }
  })

  it('uses a reviewed finding once when quotes differ only in formatting', async () => {
    const plain = 'Julian will send the policy by Friday'
    await expect(
      matchAll([plain, policy], [reviewed(policy)], policy),
    ).resolves.toEqual([fresh, duplicate])
  })

  it('uses every reviewed finding once across formatting variants', async () => {
    const plain = 'Julian will send the policy by Friday'
    const both = [reviewed(policy), reviewed(policy, { position: 1 })]
    await expect(matchAll([plain, policy], both)).resolves.toEqual([
      duplicate,
      duplicate,
    ])
    await expect(matchAll([plain, policy, plain], both)).resolves.toEqual([
      duplicate,
      duplicate,
      fresh,
    ])
    await expect(
      matchAll([plain, plain], [reviewed(policy), reviewed(`${plain};`)]),
    ).resolves.toEqual([duplicate, duplicate])
  })

  it('uses earlier free positions when two spellings compete for the last one', async () => {
    const plain = 'Julian will send the policy by Friday'
    const variant = `${plain};`
    await expect(
      matchAll(
        [variant, variant, policy, plain],
        [
          reviewed(policy),
          reviewed(policy, { position: 1 }),
          reviewed(plain),
          reviewed(plain, { position: 1 }),
        ],
      ),
    ).resolves.toEqual([duplicate, duplicate, duplicate, duplicate])
  })

  it('shows an unreviewed finding when formatting changes on those before the last', async () => {
    const plain = 'Julian will send the policy by Friday'
    await expect(
      matchAll(
        [plain, plain, policy],
        [reviewed(policy), reviewed(policy, { position: 2 })],
      ),
    ).resolves.toEqual([duplicate, fresh, duplicate])
  })

  it('counts positions separately for differently formatted passages', async () => {
    const plain = 'Julian will send the policy by Friday'
    const both = [reviewed(policy), reviewed(plain, { position: 1 })]
    await expect(
      matchAll([policy, `${plain};`, `${plain};`], both),
    ).resolves.toEqual([duplicate, fresh, duplicate])
  })

  it('does not let two reviews of one finding hide another', async () => {
    const plain = 'Julian will send the policy by Friday'
    await expect(
      matchAll([policy, plain], [reviewed(policy), reviewed(policy)]),
    ).resolves.toEqual([duplicate, fresh])
  })

  it('links the closest earlier finding, then the latest decision', async () => {
    const revised = 'Julian will send the revised policy by Friday.'
    const later = new Date('2026-12-02T10:00:00Z')
    const far = reviewed('Julian will send the draft policy by Monday.', {
      id: 'far',
      decidedAt: later,
    })
    await expect(matchAll([revised], [far, reviewed(policy)])).resolves.toEqual(
      [similar],
    )

    const tied = reviewed('Julian will send the revised policy Friday.', {
      id: 'later',
      decidedAt: later,
    })
    for (const earlier of [
      [tied, reviewed(policy)],
      [reviewed(policy), tied],
    ])
      await expect(matchAll([revised], earlier)).resolves.toEqual([
        { kind: 'similar', proposalId: 'later' },
      ])
  })

  it('ignores keys from another file', async () => {
    const matches = await matchFindings({
      findings: [{ passage: policy }],
      notes: policy,
      reviewed: [reviewed(policy)],
      submitted: [],
      runId: 'meeting-extraction:other',
      proposalKeyOf,
    })
    expect(matches[0]?.match).toEqual(fresh)
  })
})
