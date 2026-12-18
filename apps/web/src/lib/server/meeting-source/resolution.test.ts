import { describe, expect, it } from 'vitest'
import { meetingExamples } from './extraction.fixtures'
import { createOwnerResolver } from './resolution'

describe('meeting owner attribution', () => {
  const resolve = createOwnerResolver([
    { userId: 'julian', name: 'Julian  Okeke' },
    { userId: 'rapture', name: 'Rapture' },
    { userId: 'lee', name: 'Sam Lee' },
    { userId: 'okafor', name: 'Sam Okafor' },
    { userId: 'jo', name: 'Jo' },
  ])

  it.each(['Julian Okeke', ' Julian ', '  jULIAN\t oKeKe  '])(
    'recognizes %j without changing the name in the finding',
    (wording) => {
      expect(resolve(wording)).toEqual({
        kind: 'resolved',
        userId: 'julian',
        personKey: 'user:julian',
      })
    },
  )

  it('keeps the decision-maker and recipient separate from the action owner', () => {
    const { decisions, actionItems } = meetingExamples[0].expected
    expect(resolve(decisions[0].ownerWording)).toMatchObject({
      userId: 'rapture',
    })
    expect(actionItems[0].recipients).toEqual(['Rapture'])
    expect(resolve(actionItems[0].ownerWording)).toMatchObject({
      userId: 'julian',
    })
  })

  it('preserves namesakes, explicit outsiders and missing owners', () => {
    const { actionItems } = meetingExamples[2].expected
    expect(actionItems.map((item) => resolve(item.ownerWording))).toEqual([
      { kind: 'ambiguous' },
      { kind: 'external' },
      { kind: 'unassigned' },
    ])
    expect(resolve('Sam Lee')).toMatchObject({ userId: 'lee' })
    expect(resolve('Jo(vendor)')).toEqual({ kind: 'external' })
    expect(resolve('Jo(external)')).toEqual({ kind: 'external' })
    expect(resolve('Jo (EXTERNAL)')).toEqual({ kind: 'external' })
    expect(
      resolve(meetingExamples[1].expected.decisions[0].ownerWording),
    ).toEqual({
      kind: 'unassigned',
    })
  })

  it.each([
    ['Sam', 'Sam Lee', 'Sam'],
    ['Sam Lee', ' SAM   LEE ', 'Sam Lee'],
  ])('keeps %s and %s ambiguous for %s in either order', (a, b, wording) => {
    const members = [
      { userId: 'a', name: a },
      { userId: 'b', name: b },
    ]
    for (const list of [members, [...members].reverse()]) {
      expect(createOwnerResolver(list)(wording)).toEqual({ kind: 'ambiguous' })
    }
  })

  it.each(['Unknown', 'Lee', 'Juli', 'Julien', 'julian@example.test'])(
    'does not infer a member or external status for %s',
    (wording) => expect(resolve(wording)).toEqual({ kind: 'unmatched' }),
  )

  it.each([
    meetingExamples[3].expected.actionItems[0].ownerWording,
    'they',
    'herself',
    'himself',
    'itself',
    'ourselves',
    'yourself',
    'yourselves',
    'themself',
    'themselves',
    'We',
    'everyone',
    'the design team',
    'Sam and Jo',
  ])('leaves %s unresolved even with a matching display name', (wording) => {
    const match = createOwnerResolver([{ userId: 'a', name: wording }])
    expect(match(wording)).toEqual({ kind: 'unresolved' })
  })
})
