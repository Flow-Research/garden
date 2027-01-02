import { describe, expect, it } from 'vitest'
import { previewGeminiNotes, splitItem } from './gemini-notes'

// Mirrors the layout of Gemini's text/plain export, with made-up content.
const exported = [
  '📝 Notes',
  'Dec 22, 2026',
  'Launch planning',
  'Invited Ada Tobi Zainab',
  'Next steps',
  '[Ada] Send the test list',
  '',
  'Dec 22, 2026',
  'Meeting records Transcript',
  'Summary',
  'The pilot moved closer, with payments nearly ready.',
  '',
  'Launch blockers',
  'Sign-in bugs are the main blocker.',
  'Setup is almost complete.',
  '',
  'Testing',
  'Testing continues on the test environment.',
  '',
  'Decisions',
  'Aligned',
  'Payout provider The team chose Ledgerline to pay out rewards.',
  'Weekly demo slot The group agreed to hold demos on Thursdays.',
  'Needs Further Discussion',
  'Office move timing The team deferred the move until the lease is confirmed.',
  '',
  'Next steps',
  '[Zainab] Write the test list',
  'Details',
  'Ada opened with the open bugs.',
].join('\n')

describe('previewGeminiNotes', () => {
  it('reads the takeaway, titled topics, and both decision groups', () => {
    expect(previewGeminiNotes(exported)).toEqual({
      lead: {
        kind: 'summary',
        takeaway: 'The pilot moved closer, with payments nearly ready.',
        topics: [
          {
            title: 'Launch blockers',
            body: 'Sign-in bugs are the main blocker.\nSetup is almost complete.',
          },
          {
            title: 'Testing',
            body: 'Testing continues on the test environment.',
          },
        ],
      },
      decisions: [
        {
          kind: 'decided',
          label: 'Aligned',
          items: [
            {
              title: 'Payout provider',
              text: 'The team chose Ledgerline to pay out rewards.',
            },
            {
              title: 'Weekly demo slot',
              text: 'The group agreed to hold demos on Thursdays.',
            },
          ],
        },
        {
          kind: 'discussing',
          label: 'Needs Further Discussion',
          items: [
            {
              title: 'Office move timing',
              text: 'The team deferred the move until the lease is confirmed.',
            },
          ],
        },
      ],
    })
  })

  it('never turns a group label into an item', () => {
    const items = previewGeminiNotes(exported).decisions.flatMap((group) =>
      group.items.map((item) => item.text),
    )
    expect(items).not.toContain('Aligned')
    expect(items).not.toContain('Needs Further Discussion')
  })

  it('keeps a label it does not know above its items, as written', () => {
    const notes = [
      'Summary',
      'A short catch-up.',
      'Decisions',
      'Parked for Q2:',
      'Hiring plan The team will revisit hiring in April.',
      'Aligned',
      'Budget owner The group agreed Tobi owns the budget.',
    ].join('\n')
    expect(previewGeminiNotes(notes).decisions).toEqual([
      {
        kind: 'other',
        label: 'Parked for Q2',
        items: [
          {
            title: 'Hiring plan',
            text: 'The team will revisit hiring in April.',
          },
        ],
      },
      {
        kind: 'decided',
        label: 'Aligned',
        items: [
          {
            title: 'Budget owner',
            text: 'The group agreed Tobi owns the budget.',
          },
        ],
      },
    ])
  })

  it('puts items with no label under Decisions, whole when no title is clear', () => {
    const notes = [
      'Summary',
      'A short catch-up.',
      'Decisions',
      '* Launch on 12 January',
      '* Test sign-up before anything else',
    ].join('\n')
    expect(previewGeminiNotes(notes).decisions).toEqual([
      {
        kind: 'ungrouped',
        label: 'Decisions',
        items: [
          { title: null, text: 'Launch on 12 January' },
          { title: null, text: 'Test sign-up before anything else' },
        ],
      },
    ])
  })

  it('shows the opening paragraphs, not a summary, when there is no Summary', () => {
    const notes = [
      'Dec 21, 2026',
      'Zainab walked through the new sign-up screens.',
      'The group liked the shorter form.',
      'They asked for clearer errors.',
      'Zainab will share again on Wednesday.',
    ].join('\n')
    expect(previewGeminiNotes(notes)).toEqual({
      lead: {
        kind: 'excerpt',
        paragraphs: [
          'Zainab walked through the new sign-up screens.',
          'The group liked the shorter form.',
          'They asked for clearer errors.',
        ],
      },
      decisions: [],
    })
  })

  it('keeps one long Summary paragraph whole as the takeaway', () => {
    const long = Array.from(
      { length: 80 },
      (_, i) => `Point ${i} was raised.`,
    ).join(' ')
    const { lead } = previewGeminiNotes(`Summary\n${long}\nDetails\nMore`)
    expect(lead).toEqual({ kind: 'summary', takeaway: long, topics: [] })
  })

  it('keeps an untitled paragraph as a topic without a title', () => {
    const notes = [
      'Summary',
      'Takeaway.',
      '',
      'The team also talked about the office, briefly.',
      'Nothing was settled.',
    ].join('\n')
    expect(previewGeminiNotes(notes).lead).toMatchObject({
      topics: [
        {
          title: null,
          body: 'The team also talked about the office, briefly.\nNothing was settled.',
        },
      ],
    })
  })

  it('returns no lead for empty notes', () => {
    expect(previewGeminiNotes('')).toEqual({ lead: null, decisions: [] })
  })

  it('does not read a meeting titled "Summary" as the Summary section', () => {
    const notes = [
      'Summary',
      'Dec 24, 2026',
      'Meeting records Transcript',
      'Summary',
      'Gemini’s real summary.',
      'Details',
      'More.',
    ].join('\n')
    expect(previewGeminiNotes(notes, ['Summary']).lead).toEqual({
      kind: 'summary',
      takeaway: 'Gemini’s real summary.',
      topics: [],
    })
  })

  it('skips a first line that repeats a meeting title when there is no records line', () => {
    const notes = ['Decisions', 'Ada walked through the plan.'].join('\n')
    expect(previewGeminiNotes(notes, ['Decisions'])).toEqual({
      lead: { kind: 'excerpt', paragraphs: ['Ada walked through the plan.'] },
      decisions: [],
    })
  })

  it('keeps an unknown label even when another label follows it', () => {
    const notes = [
      'Summary',
      'A short catch-up.',
      'Decisions',
      'Parked for Q2:',
      'Aligned',
      'Launch date The team agreed Friday.',
    ].join('\n')
    expect(previewGeminiNotes(notes).decisions).toEqual([
      { kind: 'other', label: 'Parked for Q2', items: [] },
      {
        kind: 'decided',
        label: 'Aligned',
        items: [{ title: 'Launch date', text: 'The team agreed Friday.' }],
      },
    ])
  })

  it('does not treat built-in object keys as known labels', () => {
    const notes = 'Summary\nA.\nDecisions\nconstructor\n__proto__'
    expect(
      previewGeminiNotes(notes).decisions.map((group) => group.kind),
    ).toEqual(['ungrouped'])
  })

  it('ignores a trailing newline when choosing excerpt paragraphs', () => {
    expect(previewGeminiNotes('One.\nTwo.\nThree.\nFour.\n').lead).toEqual({
      kind: 'excerpt',
      paragraphs: ['One.', 'Two.', 'Three.'],
    })
  })
})

describe('splitItem', () => {
  it.each([
    'Payout provider The team chose Ledgerline.',
    'Demo slot: Thursdays at 4 PM.',
    'The team agreed to ship on Friday.',
    'Launch on 12 January',
    'Ship it',
  ])('never drops or rewords text: %s', (line) => {
    const { title, text } = splitItem(line)
    expect(title === null ? text : `${title} ${text}`).toBe(
      line.replace(/^([^:]+): /, '$1 '),
    )
  })

  it('stays fast on a very long line with no sentence end', () => {
    const line = `Title ${'The x '.repeat(8000)}`
    const started = performance.now()
    expect(splitItem(line).title).toBeNull()
    expect(performance.now() - started).toBeLessThan(250)
  })

  it('leaves a line whole when the title is not clear', () => {
    expect(splitItem('The team agreed to ship on Friday.')).toEqual({
      title: null,
      text: 'The team agreed to ship on Friday.',
    })
  })
})
