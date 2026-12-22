import { Kind } from '@garden/brain/domain'
import { membersScope } from '@garden/brain/domain/scope'
import { HelixError } from '@garden/brain/errors'
import { DateTime, Effect } from 'effect'
import { editedModifiedTime, setup } from '@/test/meeting-notes'
import { drainBrainPublishJobs } from '../brain-publish/drain'
import { randomUUID } from 'node:crypto'
import {
  brainPublishJob,
  brainWriteProposal,
  organization,
} from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { lockNotesFile } from '@garden/db/runtime'
import * as changes from './notes-change'

describe('meeting notes proposal reconciliation (integration)', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
  })

  afterAll(async () => {
    await testDb?.cleanup()
  })

  it('retires stale reviews and leased jobs while preserving current and published decisions', async () => {
    const workspaceId = randomUUID()
    const sourceDocumentKey = 'gdrive:notes-file'
    await testDb.db.insert(organization).values({
      id: workspaceId,
      name: 'Proposal reconciliation workspace',
      slug: `proposal-reconciliation-${workspaceId}`,
    })
    const makeProposal = (
      claim: string,
      documentKey: string,
      sourceDocumentRevision: string | null = 'revision-1',
    ) => ({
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
      sourceDocumentRevision,
      supportingPassage: 'The decision is supported by this passage.',
      links: { decidedByItemId: null, aboutProjectItemId: null },
    })
    const [matching] = await testDb.db
      .insert(brainWriteProposal)
      .values(makeProposal('Matching decision', sourceDocumentKey))
      .returning({ id: brainWriteProposal.id })
    const [current] = await testDb.db
      .insert(brainWriteProposal)
      .values(
        makeProposal(
          'Current revision decision',
          sourceDocumentKey,
          'revision-2',
        ),
      )
      .returning({ id: brainWriteProposal.id })
    const [legacy] = await testDb.db
      .insert(brainWriteProposal)
      .values(makeProposal('Legacy decision', sourceDocumentKey, null))
      .returning({ id: brainWriteProposal.id })
    const [unrelated] = await testDb.db
      .insert(brainWriteProposal)
      .values(makeProposal('Unrelated decision', 'gdrive:other-file'))
      .returning({ id: brainWriteProposal.id })
    if (!matching || !current || !legacy || !unrelated)
      throw new Error('Proposal insert failed')

    const approvals = [
      { id: randomUUID(), revision: 'revision-1', status: 'pending' },
      { id: randomUUID(), revision: 'revision-2', status: 'pending' },
      { id: randomUUID(), revision: 'revision-1', status: 'published' },
    ] as const
    const [staleJob, liveJob, publishedJob] = approvals
    await testDb.db.insert(brainWriteProposal).values(
      approvals.map(({ id, revision, status }) => ({
        ...makeProposal(id, sourceDocumentKey, revision),
        id,
        status: 'approved' as const,
        approvedVersion: 0,
        publishStatus: status,
      })),
    )
    await testDb.db.insert(brainPublishJob).values(
      approvals.map(({ id, status }) => ({
        workspaceId,
        proposalId: id,
        operationKey: id,
        approvedVersion: 0,
        status,
        ...(id === staleJob.id
          ? { leaseToken: randomUUID(), leaseUntil: new Date('2030-01-01') }
          : {}),
      })),
    )

    await testDb.db.transaction((tx) =>
      changes.notifyNotesChange(tx, {
        workspaceId,
        fileKey: sourceDocumentKey,
        change: 'saved',
        revision: 'revision-2',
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
    expect(proposals).toContainEqual({
      id: legacy.id,
      status: 'superseded',
    })
    expect(proposals).toContainEqual({ id: current.id, status: 'pending' })
    expect(proposals).toContainEqual({ id: unrelated.id, status: 'pending' })
    expect(proposals).toContainEqual({ id: staleJob.id, status: 'superseded' })
    expect(proposals).toContainEqual({ id: liveJob.id, status: 'approved' })
    expect(proposals).toContainEqual({
      id: publishedJob.id,
      status: 'approved',
    })
    const jobs = await testDb.db
      .select()
      .from(brainPublishJob)
      .where(eq(brainPublishJob.workspaceId, workspaceId))
    expect(jobs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          proposalId: staleJob.id,
          status: 'failed',
          leaseToken: null,
          leaseUntil: null,
        }),
        expect.objectContaining({ proposalId: liveJob.id, status: 'pending' }),
        expect.objectContaining({
          proposalId: publishedJob.id,
          status: 'published',
        }),
      ]),
    )
  })

  it('supersedes every pending proposal when the Document is deleted', async () => {
    const workspaceId = randomUUID()
    const sourceDocumentKey = 'gdrive:deleted-notes-file'
    await testDb.db.insert(organization).values({
      id: workspaceId,
      name: 'Deleted notes workspace',
      slug: `proposal-delete-${workspaceId}`,
    })
    const [current] = await testDb.db
      .insert(brainWriteProposal)
      .values({
        workspaceId,
        runId: 'meeting-extraction:meeting-1',
        operationKey: 'deleted-current',
        claimHash: 'deleted-current',
        claim: 'Current revision decision',
        kind: 'decision',
        proposalType: 'decision',
        confidence: 0.5,
        scope: { kind: 'org' },
        sourceMeetingItemId: 'gcal:meeting-1',
        sourceDocumentKey,
        sourceDocumentRevision: 'revision-2',
        supportingPassage: 'The decision is supported by this passage.',
        links: { decidedByItemId: null, aboutProjectItemId: null },
      })
      .returning({ id: brainWriteProposal.id })
    if (!current) throw new Error('Proposal insert failed')

    await testDb.db.transaction((tx) =>
      changes.notifyNotesChange(tx, {
        workspaceId,
        fileKey: sourceDocumentKey,
        change: 'deleted',
        meetingKeys: ['gcal:meeting-1'],
      }),
    )

    const [proposal] = await testDb.db
      .select({ status: brainWriteProposal.status })
      .from(brainWriteProposal)
      .where(eq(brainWriteProposal.id, current.id))
    expect(proposal?.status).toBe('superseded')
  })

  it.skipIf(process.env.GARDEN_ITEST_HELIX !== '1')(
    'keeps a partial decision hidden and publishes its three links once on retry',
    async () => {
      const {
        db,
        brain,
        workspaceId,
        ada,
        third,
        write,
        save,
        document,
        meeting,
        read,
        fileId,
      } = await setup(testDb.db)
      await write(ada.id)
      await save()
      const notes = await document()
      const parent = await meeting()
      if (!notes?.revision || !parent)
        throw new Error('Missing Calendar source')
      const decidedAt = new Date('2026-12-21T13:30:00Z')
      const actor = { _tag: 'Human' as const, userId: ada.id }
      const base = {
        tenantId: workspaceId,
        kind: Kind.make('note'),
        scope: { kind: 'org' as const },
        origin: { actor, at: DateTime.makeUnsafe(decidedAt) },
      }
      const person = await Effect.runPromise(
        brain.addItem({ ...base, type: 'person', label: 'Ada' }),
      )
      const project = await Effect.runPromise(
        brain.addItem({ ...base, type: 'project', label: 'Release' }),
      )
      const id = randomUUID()
      const claim = 'Ship Cobalt in May'
      await db.insert(brainWriteProposal).values({
        id,
        workspaceId,
        runId: 'run',
        claimHash: id,
        operationKey: id,
        claim,
        kind: 'decision',
        proposalType: 'decision',
        scope: base.scope,
        confidence: 1,
        status: 'approved',
        publishStatus: 'pending',
        approvedVersion: 0,
        assignedReviewerId: ada.id,
        decidedBy: ada.id,
        decidedAt,
        sourceMeetingItemId: parent.id,
        sourceDocumentKey: `gdrive:${fileId}`,
        sourceDocumentRevision: notes.revision,
        supportingPassage: 'Decisions',
        links: { decidedByItemId: person.id, aboutProjectItemId: project.id },
      })
      await db.insert(brainPublishJob).values({
        workspaceId,
        proposalId: id,
        approvedVersion: 0,
        operationKey: id,
      })
      const viewer = { userId: ada.id, teamIds: new Set<string>() }
      const search = async () =>
        (
          await Effect.runPromise(
            brain.search({
              tenantId: workspaceId,
              viewer,
              query: 'Cobalt',
              k: 10,
            }),
          )
        ).filter((hit) => hit.item.type === 'decision')
      const lookup = () =>
        Effect.runPromise(
          brain.readNoteByCanonicalKey({
            tenantId: workspaceId,
            key: id,
            type: 'decision',
          }),
        )
      const failed = await drainBrainPublishJobs({
        db,
        workspaceId,
        brain: {
          ...brain,
          linkItems: (args) =>
            args.edge === 'ABOUT'
              ? Effect.fail(new HelixError({ message: 'offline', status: 503 }))
              : brain.linkItems(args),
        },
      })
      expect(failed).toEqual({ claimed: 1, published: 0 })
      const pending = await lookup()
      if (!pending) throw new Error('Expected a staged decision')
      expect(pending.body).toBeUndefined()
      expect(await read(pending.id, ada.id)).toBeNull()
      expect(await search()).toHaveLength(0)
      await db
        .update(brainPublishJob)
        .set({ nextAttemptAt: new Date(0) })
        .where(eq(brainPublishJob.proposalId, id))
      expect(await drainBrainPublishJobs({ db, brain, workspaceId })).toEqual({
        claimed: 1,
        published: 1,
      })
      expect(await search()).toHaveLength(1)
      expect(await read(pending.id, third.id)).toBeNull()
      const published = await lookup()
      expect(published).toMatchObject({
        id: pending.id,
        indexed: true,
        body: claim,
        type: 'decision',
        origin: { actor, at: DateTime.makeUnsafe(decidedAt) },
        scope: notes.scope,
      })
      const graph = await Effect.runPromise(
        brain.neighborhood({
          tenantId: workspaceId,
          viewer,
          itemId: pending.id,
        }),
      )
      expect(graph.edges.map((edge) => edge.edge).sort()).toEqual([
        'ABOUT',
        'DECIDED_BY',
        'DECIDED_IN',
      ])
    },
  )

  it.skipIf(process.env.GARDEN_ITEST_HELIX !== '1')(
    'keeps a proposal created against newer live notes before an older checkpoint locks the file',
    async (test) => {
      const f = await setup(testDb.db)
      await f.write(f.ada.id)
      await f.save()
      const id = randomUUID()
      const lock = vi.spyOn(changes, 'lockNotesFile')
      test.onTestFinished(() => lock.mockRestore())
      lock.mockImplementationOnce(async (tx, workspaceId, fileId) => {
        // Another lead writes the next revision. A proposal sees it before
        // that lead advances the Drive checkpoint.
        const retained = await f.document()
        if (!retained?.revision) throw new Error('Missing notes revision')
        const newer = await Effect.runPromise(
          f.brain.addItem(
            {
              ...retained,
              body: 'Ship on Friday',
              occurredAt: DateTime.makeUnsafe('2026-12-03T15:00:00Z'),
            },
            { ifRevision: retained.revision },
          ),
        )
        await f.db.transaction(async (producer) => {
          await lockNotesFile(producer, workspaceId, fileId)
          await producer.insert(brainWriteProposal).values({
            id,
            workspaceId,
            runId: 'run',
            operationKey: id,
            claimHash: id,
            claim: 'Ship on Friday',
            kind: 'decision',
            proposalType: 'decision',
            confidence: 1,
            scope: { kind: 'org' },
            sourceDocumentKey: `gdrive:${fileId}`,
            sourceDocumentRevision: newer.revision,
            supportingPassage: 'Ship on Friday',
            assignedReviewerId: f.ada.id,
          })
        })
        await lockNotesFile(tx, workspaceId, fileId)
      })
      await f.save({ text: 'Earlier notes', modifiedTime: editedModifiedTime })
      const live = await f.document()
      expect(live?.body).toBe('Ship on Friday')
      const [proposal] = await f.db
        .select()
        .from(brainWriteProposal)
        .where(eq(brainWriteProposal.id, id))
      expect(proposal).toMatchObject({
        status: 'pending',
        sourceDocumentRevision: live?.revision,
      })
    },
  )

  it.skipIf(process.env.GARDEN_ITEST_HELIX !== '1')(
    'supersedes a decision when an audience rewrite changes the notes revision',
    async () => {
      const {
        db,
        workspaceId,
        ada,
        third,
        write,
        save,
        document,
        event,
        fileId,
      } = await setup(testDb.db)
      await write(ada.id)
      await save()
      const notes = await document()
      if (!notes?.revision) throw new Error('Missing notes revision')
      const [proposal] = await db
        .insert(brainWriteProposal)
        .values({
          workspaceId,
          runId: 'run',
          operationKey: 'audience-decision',
          claimHash: 'audience-decision',
          claim: 'Ship on Friday',
          kind: 'decision',
          proposalType: 'decision',
          confidence: 1,
          scope: { kind: 'org' },
          sourceMeetingItemId: 'meeting',
          sourceDocumentKey: `gdrive:${fileId}`,
          sourceDocumentRevision: notes.revision,
          supportingPassage: 'Decisions',
          assignedReviewerId: ada.id,
          links: { decidedByItemId: null, aboutProjectItemId: null },
        })
        .returning({ id: brainWriteProposal.id })
      if (!proposal) throw new Error('Proposal insert failed')
      await write(
        ada.id,
        event(ada.id, {
          iCalUID: randomUUID(),
          attendees: [ada, third].map(({ id, email }) => ({
            email,
            self: id === ada.id,
            responseStatus: 'accepted' as const,
          })),
        }),
      )
      const rewritten = await document()
      expect(rewritten?.revision).not.toBe(notes.revision)
      expect(rewritten?.scope).toEqual(membersScope([ada.id]))
      const [row] = await db
        .select({ status: brainWriteProposal.status })
        .from(brainWriteProposal)
        .where(eq(brainWriteProposal.id, proposal.id))
      expect(row?.status).toBe('superseded')
    },
  )
})
