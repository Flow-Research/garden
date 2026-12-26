import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { brainWriteProposalPayloadSchema } from '../validation/index.js'

const decision = {
  proposalType: 'decision' as const,
  claim: 'Adopt weekly incident review.',
  kind: 'decision' as const,
  sourceMeetingItemId: 'meeting-1',
  sourceDocumentKey: 'gdrive:file-1',
  sourceDocumentRevision: 'revision-1',
  supportingPassage: 'The team agreed to review incidents every Friday.',
  links: {
    decidedByItemId: 'person-1',
    aboutProjectItemId: 'project-1',
  },
}

describe('brain write proposal contract', () => {
  it('accepts a complete decision proposal', () => {
    expect(brainWriteProposalPayloadSchema.parse(decision)).toEqual(decision)
  })

  it('allows missing decision-maker and project links', () => {
    const result = brainWriteProposalPayloadSchema.safeParse({
      ...decision,
      links: {
        decidedByItemId: null,
        aboutProjectItemId: null,
      },
    })

    expect(result.success).toBe(true)
  })

  it('requires a meeting and supporting passage for decisions', () => {
    expect(
      brainWriteProposalPayloadSchema.safeParse({
        ...decision,
        sourceMeetingItemId: '',
      }).success,
    ).toBe(false)
    expect(
      brainWriteProposalPayloadSchema.safeParse({
        ...decision,
        supportingPassage: ' ',
      }).success,
    ).toBe(false)
  })

  it('rejects decision payloads with unknown fields', () => {
    expect(
      brainWriteProposalPayloadSchema.safeParse({
        ...decision,
        evidence: ['meeting-1'],
      }).success,
    ).toBe(false)
  })

  it('rejects a similar proposal link from a submitter', () => {
    expect(
      brainWriteProposalPayloadSchema.safeParse({
        ...decision,
        similarToProposalId: '018f1f3e-7c5a-7b7e-9d7a-2f5a3c1b0e11',
      }).success,
    ).toBe(false)
  })

  it.each(['decision', ' Decision '])(
    'rejects %s as ordinary knowledge',
    (kind) => {
      expect(
        brainWriteProposalPayloadSchema.safeParse({
          proposalType: 'knowledge',
          kind,
          claim: decision.claim,
        }).success,
      ).toBe(false)
    },
  )

  it('represents recognized and unknown non-decision kinds as knowledge', () => {
    expect(
      brainWriteProposalPayloadSchema.parse({
        proposalType: 'knowledge',
        claim: 'The deploy window starts at 09:00.',
        kind: 'schedule',
      }),
    ).toMatchObject({ proposalType: 'knowledge', kind: 'schedule' })
  })
})

it('bounds the lock wait of the similar-proposal migration', () => {
  const migration = readFileSync(
    new URL('../../drizzle/0089_milky_sister_grimm.sql', import.meta.url),
    'utf8',
  )
  expect(migration.split('--> statement-breakpoint')[0]?.trim()).toBe(
    "SET LOCAL lock_timeout = '5s';",
  )
})
