import { randomUUID } from 'node:crypto'
import { brainWriteProposal, organization } from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { notifyNotesChange } from './notes-change'

describe('meeting notes proposal reconciliation (integration)', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
  })

  afterAll(async () => {
    await testDb?.cleanup()
  })

  it('supersedes only pending proposals sourced from the changed Document', async () => {
    const workspaceId = randomUUID()
    const sourceDocumentKey = 'gdrive:notes-file'
    await testDb.db.insert(organization).values({
      id: workspaceId,
      name: 'Proposal reconciliation workspace',
      slug: `proposal-reconciliation-${workspaceId}`,
    })
    const makeProposal = (claim: string, documentKey: string) => ({
      workspaceId,
      runId: 'meeting-extraction:meeting-1',
      operationKey: `${claim}:${documentKey}`,
      claimHash: `${claim}:${documentKey}`,
      claim,
      kind: 'decision',
      proposalType: 'decision' as const,
      confidence: 0.5,
      scope: { kind: 'org' as const },
      sourceMeetingItemId: 'gcal:meeting-1',
      sourceDocumentKey: documentKey,
      sourceDocumentRevision: 'revision-1',
      supportingPassage: 'The decision is supported by this passage.',
      links: { decidedByItemId: null, aboutProjectItemId: null },
    })
    const [matching] = await testDb.db
      .insert(brainWriteProposal)
      .values(makeProposal('Matching decision', sourceDocumentKey))
      .returning({ id: brainWriteProposal.id })
    const [unrelated] = await testDb.db
      .insert(brainWriteProposal)
      .values(makeProposal('Unrelated decision', 'gdrive:other-file'))
      .returning({ id: brainWriteProposal.id })
    if (!matching || !unrelated) throw new Error('Proposal insert failed')

    await testDb.db.transaction((tx) =>
      notifyNotesChange(tx, {
        workspaceId,
        fileKey: sourceDocumentKey,
        change: 'saved',
        modifiedTime: '2026-12-21T09:00:00.000Z',
        contentHash: 'source-version-hash',
        meetingKeys: ['gcal:meeting-1'],
      }),
    )

    const proposals = await testDb.db
      .select({ id: brainWriteProposal.id, status: brainWriteProposal.status })
      .from(brainWriteProposal)
      .where(eq(brainWriteProposal.workspaceId, workspaceId))
    expect(proposals).toContainEqual({
      id: matching.id,
      status: 'superseded',
    })
    expect(proposals).toContainEqual({ id: unrelated.id, status: 'pending' })
  })
})
