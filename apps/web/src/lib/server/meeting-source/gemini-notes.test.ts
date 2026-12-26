import { describe, expect, it } from 'vitest'
import { previewGeminiNotes } from './gemini-notes'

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
  'The team agreed the launch date and what must be tested first.',
  'Pricing was left for the next meeting.',
  '',
  'Decisions',
  '* Launch on 12 January',
  '* Test sign-up before anything else',
  '',
  'Next steps',
  '[Zainab] Write the test list',
  'Details',
  'Ada opened with the open bugs.',
].join('\n')

describe('previewGeminiNotes', () => {
  it('reads Gemini’s Summary and Decisions sections', () => {
    expect(previewGeminiNotes(exported)).toEqual({
      lead: {
        kind: 'summary',
        text: 'The team agreed the launch date and what must be tested first.\nPricing was left for the next meeting.',
      },
      decisions: ['Launch on 12 January', 'Test sign-up before anything else'],
    })
  })

  it('shows the opening lines, not a summary, when there is no Summary', () => {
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
        text: 'Zainab walked through the new sign-up screens.\nThe group liked the shorter form.\nThey asked for clearer errors.',
      },
      decisions: [],
    })
  })

  it('leaves Decisions out when the notes have none', () => {
    const notes = 'Summary\nA short catch-up.\nNext steps\nNone'
    expect(previewGeminiNotes(notes).decisions).toEqual([])
  })

  it('clips a long Summary and stops at the next heading', () => {
    const long = 'word '.repeat(600)
    const { lead } = previewGeminiNotes(
      `Summary\n${long}\nDetails\nSecret detail`,
    )
    expect(lead?.kind).toBe('summary')
    expect(lead?.text.length).toBeLessThanOrEqual(1_200)
    expect(lead?.text.endsWith('…')).toBe(true)
    expect(lead?.text).not.toContain('Secret detail')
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
      text: 'Gemini’s real summary.',
    })
  })

  it('skips a first line that repeats a meeting title when there is no records line', () => {
    const notes = ['Decisions', 'Ada walked through the plan.'].join('\n')
    expect(previewGeminiNotes(notes, ['Decisions'])).toEqual({
      lead: { kind: 'excerpt', text: 'Ada walked through the plan.' },
      decisions: [],
    })
  })
})
