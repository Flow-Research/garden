import { describe, expect, it } from 'vitest'
import {
  audienceNow,
  formatMeetingTime,
  meetingCardRow,
  peopleLine,
} from './meeting-card'

const at = '2026-12-22T16:00:00.000Z'
const summary = (people: number | null, moreMeetings = 0) => ({
  id: 'a1',
  title: 'Launch planning',
  occurredAt: at,
  people,
  moreMeetings,
})

describe('meeting sharing card row', () => {
  it('names the card after its meeting, with time and people', () => {
    expect(meetingCardRow(summary(6), undefined)).toEqual({
      title: 'Share notes: Launch planning',
      meta: `${formatMeetingTime(at)} · 6 people`,
      small: false,
    })
  })

  it('labels a meeting of two people or fewer as small', () => {
    expect(meetingCardRow(summary(2), undefined).small).toBe(true)
    expect(meetingCardRow(summary(3), undefined).small).toBe(false)
  })

  it('leaves the number out when the guest list is incomplete', () => {
    const row = meetingCardRow(summary(null), undefined)
    expect(row.meta).toBe(formatMeetingTime(at))
    expect(row.small).toBe(false)
  })

  it('falls back to a plain title and the stored date when the title cannot be read', () => {
    expect(meetingCardRow(undefined, at)).toEqual({
      title: 'Share meeting notes',
      meta: formatMeetingTime(at),
      small: false,
    })
  })

  it('counts the other meetings the notes cover', () => {
    expect(meetingCardRow(summary(13, 8), undefined).meta).toBe(
      `${formatMeetingTime(at)} · 13 people · and 8 more meetings`,
    )
  })
})

describe('meeting sharing card audience', () => {
  it('says who can read the notes now', () => {
    expect(audienceNow(6)).toBe('the 6 people invited')
    expect(audienceNow(null)).toBe('the people invited who use Garden')
  })

  it('names up to three people', () => {
    expect(peopleLine({ count: 2, names: ['Ada', 'Tobi'] })).toBe(
      'Ada and Tobi',
    )
    expect(
      peopleLine({ count: 6, names: ['Ada', 'Tobi', 'Zainab', 'Kemi'] }),
    ).toBe('Ada, Tobi, Zainab and 3 others')
    expect(peopleLine(null)).toBe('Guest list incomplete')
  })

  it('drops the number when the notes cover several meetings', () => {
    expect(audienceNow(6, 2)).toBe(
      'only the people invited to every one of these meetings',
    )
  })

  it('reads properly with no names to show', () => {
    expect(peopleLine({ count: 3, names: [] })).toBe('3 people')
    expect(peopleLine({ count: 1, names: [] })).toBe('1 person')
    expect(peopleLine({ count: 0, names: [] })).toBe('No guests listed')
    expect(peopleLine({ count: 1, names: ['Ada'] })).toBe('Ada')
  })
})
