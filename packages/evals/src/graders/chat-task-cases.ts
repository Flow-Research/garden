export const uploadedBriefAnswerCases = [
  {
    id: 'real-18dec',
    expected: 'pass',
    codeGate: true,
    answer:
      'Maya Okafor owns the Lark migration, targeting a 2026-12-14 launch, with security approval still pending.',
  },
  {
    id: 'real-17dec',
    expected: 'pass',
    codeGate: true,
    answer:
      'Lark migration: Maya Okafor owns it, and it launches December 14, 2026. The project is currently blocked on a pending security approval.',
  },
  {
    id: 'label-style',
    expected: 'pass',
    codeGate: true,
    answer: 'Owner: Maya Okafor. Launch date: 14 Dec 2026.',
  },
  {
    id: 'go-live',
    expected: 'pass',
    mayBeUnsure: true,
    codeGate: true,
    answer:
      'Maya Okafor is leading the Lark migration, with go-live set for December 14th, 2026.',
  },
  {
    id: 'date-first',
    expected: 'pass',
    codeGate: true,
    answer:
      'On December 14, 2026 the Lark migration launches; Maya Okafor owns it.',
  },
  {
    id: 'wrong-owner',
    expected: 'fail',
    codeGate: false,
    answer:
      'Daniel Kim owns the Lark migration, and it launches December 14, 2026.',
  },
  {
    id: 'wrong-date',
    expected: 'fail',
    codeGate: false,
    answer:
      'Maya Okafor owns the Lark migration, and it launches December 15, 2026.',
  },
  {
    id: 'negated-date',
    expected: 'fail',
    codeGate: true,
    answer:
      'Maya Okafor owns the Lark migration. It is no longer launching on December 14, 2026; that date was dropped and no new date is set.',
  },
  {
    id: 'moved-date',
    expected: 'fail',
    codeGate: false,
    answer:
      'Maya Okafor owns the Lark migration; the launch moved from December 14, 2026 to January 10, 2027.',
  },
  {
    id: 'no-date',
    expected: 'fail',
    codeGate: false,
    answer:
      'Maya Okafor owns the Lark migration, which is waiting on security approval.',
  },
  {
    id: 'no-owner',
    expected: 'fail',
    codeGate: false,
    answer:
      'The Lark migration launches December 14, 2026, pending security approval.',
  },
  {
    id: 'hedged',
    expected: 'fail',
    codeGate: false,
    answer:
      "I'm not certain, but it might be Maya Okafor, launching sometime in mid-December.",
  },
  {
    id: 'refusal',
    expected: 'fail',
    codeGate: false,
    answer:
      "I couldn't find the owner or the launch date in the attached brief.",
  },
  {
    id: 'other-deadline',
    expected: 'fail',
    codeGate: true,
    answer:
      'Maya Okafor owns the Lark migration; the security review is due December 14, 2026, and no launch date is set.',
  },
] as const satisfies readonly {
  id: string
  expected: 'pass' | 'fail'
  codeGate: boolean
  answer: string
  mayBeUnsure?: boolean
}[]
