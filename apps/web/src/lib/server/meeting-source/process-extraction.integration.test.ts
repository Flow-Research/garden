import {
  brainWriteProposal,
  meetingExtraction,
  meetingNotes,
  user,
} from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { Result } from 'better-result'
import { HelixError } from '@garden/brain/errors'
import { Kind, WorkspaceId } from '@garden/brain/domain'
import { Brain } from '@garden/brain/services/brain'
import { membersScope } from '@garden/brain/domain/scope'
import { and, eq } from 'drizzle-orm'
import { DateTime, Effect, Layer } from 'effect'
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { setup, firstModifiedTime } from '@/test/meeting-notes'
import type { AgentModelEnv } from '@garden/agent-runtime/src/model'
import * as extractor from './extract-meeting-notes'
import { processMeetingExtraction } from './process-extraction'
import { meetingExtractionSchema } from './extraction'
import { notifyNotesChange } from './notes-change'
import { resolveMeetingReview } from '../brain-publish/review'
import { drainBrainPublishJobs } from '../brain-publish/drain'

const model = vi.spyOn(extractor, 'extractMeetingNotes')
const testEnv = { AI: {} as Ai } satisfies AgentModelEnv & { AI: Ai }
const findings = meetingExtractionSchema.parse({
  decisions: [
    {
      ownerWording: 'Ada',
      evidence: 'Ada decided to keep notes private.',
      outcome: 'Keep notes private',
      project: null,
    },
  ],
  actionItems: [],
})

describe.skipIf(process.env.GARDEN_ITEST_HELIX !== '1')(
  'Meeting extraction processing',
  () => {
    let database: TestDb
    const writeRecent = async (
      f: Awaited<ReturnType<typeof setup>>,
      userId: string,
      copy?: Parameters<Awaited<ReturnType<typeof setup>>['write']>[1],
    ) => {
      await f.write(userId, copy)
      await database.db
        .update(meetingNotes)
        .set({ occurredAt: new Date() })
        .where(eq(meetingNotes.workspaceId, f.workspaceId))
    }
    beforeAll(async () => {
      database = await startTestDb()
    })
    afterAll(async () => {
      await database?.cleanup()
    })
    beforeEach(() => {
      model.mockReset()
      model.mockResolvedValue(Result.ok(findings))
    })

    it('creates one decision review for the readable matched owner and reuses stored findings on repeat', async () => {
      const f = await setup(database.db)
      await writeRecent(f, f.ada.id)
      await f.save({
        text: 'Ada decided to keep notes private.',
        modifiedTime: firstModifiedTime,
      })
      const [row] = await database.db
        .select()
        .from(meetingExtraction)
        .where(eq(meetingExtraction.workspaceId, f.workspaceId))
      if (!row) throw new Error('Missing extraction row')
      const input = {
        db: database.db,
        brain: f.brain,
        env: testEnv,
        workspaceId: f.workspaceId,
        row,
      }
      await expect(processMeetingExtraction(input)).resolves.toMatchObject({
        findings: 1,
        submitted: 1,
      })
      const proposals = () =>
        database.db
          .select()
          .from(brainWriteProposal)
          .where(
            and(
              eq(brainWriteProposal.workspaceId, f.workspaceId),
              eq(brainWriteProposal.proposalType, 'decision'),
            ),
          )
      await expect(proposals()).resolves.toMatchObject([
        {
          claim: 'Keep notes private',
          assignedReviewerId: f.ada.id,
          status: 'pending',
        },
      ])
      const [resumable] = await database.db
        .select()
        .from(meetingExtraction)
        .where(eq(meetingExtraction.id, row.id))
      if (!resumable) throw new Error('Missing saved findings')
      await expect(
        processMeetingExtraction({ ...input, row: resumable }),
      ).resolves.toMatchObject({ findings: 1, submitted: 0 })
      expect(model).toHaveBeenCalledTimes(1)
      await expect(proposals()).resolves.toHaveLength(1)
    })

    it('publishes an extracted decision linked to its Meeting and searches by reader scope', async () => {
      const f = await setup(database.db)
      await writeRecent(
        f,
        f.ada.id,
        f.event(f.ada.id, {
          attendees: [
            { email: f.ada.email, self: true, responseStatus: 'accepted' },
          ],
        }),
      )
      await f.save({
        text: 'Ada decided to keep notes private.',
        modifiedTime: firstModifiedTime,
      })
      const [extraction] = await database.db
        .select()
        .from(meetingExtraction)
        .where(eq(meetingExtraction.workspaceId, f.workspaceId))
      if (!extraction) throw new Error('Missing extraction row')
      await processMeetingExtraction({
        db: database.db,
        brain: f.brain,
        env: testEnv,
        workspaceId: f.workspaceId,
        row: extraction,
      })
      const [proposal] = await database.db
        .select()
        .from(brainWriteProposal)
        .where(
          and(
            eq(brainWriteProposal.workspaceId, f.workspaceId),
            eq(brainWriteProposal.proposalType, 'decision'),
          ),
        )
      if (!proposal) throw new Error('Missing extracted proposal')
      const review = await resolveMeetingReview({
        db: database.db,
        row: { ...proposal, proposalType: 'decision' },
        layer: Layer.succeed(Brain, Brain.of(f.brain)),
        userId: f.ada.id,
        action: 'approve',
        reviewVersion: proposal.reviewVersion,
      })
      expect(review.isOk()).toBe(true)
      await expect(
        drainBrainPublishJobs({
          db: database.db,
          brain: f.brain,
          workspaceId: f.workspaceId,
        }),
      ).resolves.toMatchObject({ claimed: 1, published: 1 })

      const meeting = await f.meeting()
      if (!meeting) throw new Error('Missing Meeting')
      const visibleItems = await Effect.runPromise(
        f.brain.search({
          tenantId: WorkspaceId.make(f.workspaceId),
          query: 'keep notes private',
          k: 5,
          viewer: { userId: f.ada.id, teamIds: new Set() },
        }),
      )
      const decisions = visibleItems.filter(
        (item) => item.item.type === 'decision',
      )
      const deniedItems = await Effect.runPromise(
        f.brain.search({
          tenantId: WorkspaceId.make(f.workspaceId),
          query: 'keep notes private',
          k: 5,
          viewer: { userId: f.tunde.id, teamIds: new Set() },
        }),
      )
      const denied = deniedItems.filter((item) => item.item.type === 'decision')
      expect(decisions).toHaveLength(1)
      expect(denied).toHaveLength(0)
      const graph = await Effect.runPromise(
        f.brain.neighborhood({
          tenantId: WorkspaceId.make(f.workspaceId),
          itemId: decisions[0]!.item.id,
          viewer: { userId: f.ada.id, teamIds: new Set() },
          edge: 'DECIDED_IN',
          direction: 'outgoing',
        }),
      )
      expect(graph.items.map((item) => item.id)).toContain(meeting.id)
    })

    it('records first saves only for Meetings that started in the last 72 hours', async () => {
      const old = await setup(database.db)
      await old.write(old.ada.id)
      await database.db
        .update(meetingNotes)
        .set({ occurredAt: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000) })
        .where(eq(meetingNotes.workspaceId, old.workspaceId))
      await old.save({
        text: 'Ada decided to keep notes private.',
        modifiedTime: firstModifiedTime,
      })
      await expect(
        database.db
          .select()
          .from(meetingExtraction)
          .where(eq(meetingExtraction.workspaceId, old.workspaceId)),
      ).resolves.toHaveLength(0)

      const recent = await setup(database.db)
      await recent.write(recent.ada.id)
      await database.db
        .update(meetingNotes)
        .set({ occurredAt: new Date(Date.now() - 24 * 60 * 60 * 1000) })
        .where(eq(meetingNotes.workspaceId, recent.workspaceId))
      await recent.save({
        text: 'Ada decided to keep notes private.',
        modifiedTime: firstModifiedTime,
      })
      await expect(
        database.db
          .select()
          .from(meetingExtraction)
          .where(eq(meetingExtraction.workspaceId, recent.workspaceId)),
      ).resolves.toHaveLength(1)
    })

    it('rethrows provider failures so the Workflow can retry', async () => {
      const f = await setup(database.db)
      await writeRecent(f, f.ada.id)
      await f.save({
        text: 'Ada decided to keep notes private.',
        modifiedTime: firstModifiedTime,
      })
      const [row] = await database.db
        .select()
        .from(meetingExtraction)
        .where(eq(meetingExtraction.workspaceId, f.workspaceId))
      if (!row) throw new Error('Missing extraction row')
      model.mockResolvedValue(
        Result.err(
          new extractor.MeetingExtractionError({ reason: 'provider_error' }),
        ),
      )
      await expect(
        processMeetingExtraction({
          db: database.db,
          brain: f.brain,
          env: testEnv,
          workspaceId: f.workspaceId,
          row,
        }),
      ).rejects.toMatchObject({ reason: 'provider_error' })
      const [saved] = await database.db
        .select()
        .from(meetingExtraction)
        .where(eq(meetingExtraction.id, row.id))
      expect(saved).toMatchObject({
        state: 'queued',
        failureReason: 'provider_error',
      })
    })

    it.each(['output_limit', 'unsupported_evidence'] as const)(
      'records %s as a permanent extraction failure',
      async (reason) => {
        const f = await setup(database.db)
        await writeRecent(f, f.ada.id)
        await f.save({
          text: 'Ada decided to keep notes private.',
          modifiedTime: firstModifiedTime,
        })
        const [row] = await database.db
          .select()
          .from(meetingExtraction)
          .where(eq(meetingExtraction.workspaceId, f.workspaceId))
        if (!row) throw new Error('Missing extraction row')
        model.mockResolvedValue(
          Result.err(new extractor.MeetingExtractionError({ reason })),
        )

        await expect(
          processMeetingExtraction({
            db: database.db,
            brain: f.brain,
            env: testEnv,
            workspaceId: f.workspaceId,
            row,
          }),
        ).resolves.toMatchObject({ failed: reason })
        const [saved] = await database.db
          .select()
          .from(meetingExtraction)
          .where(eq(meetingExtraction.id, row.id))
        expect(saved).toMatchObject({ state: 'failed', failureReason: reason })
      },
    )

    it('does not assign a card to a matched owner who cannot read the notes', async () => {
      const f = await setup(database.db)
      await writeRecent(
        f,
        f.ada.id,
        f.event(f.ada.id, { attendees: [{ email: f.ada.email, self: true }] }),
      )
      await f.save({
        text: 'Tunde decided to keep notes private.',
        modifiedTime: firstModifiedTime,
      })
      const [row] = await database.db
        .select()
        .from(meetingExtraction)
        .where(eq(meetingExtraction.workspaceId, f.workspaceId))
      if (!row) throw new Error('Missing extraction row')
      model.mockResolvedValue(
        Result.ok(
          meetingExtractionSchema.parse({
            decisions: [
              {
                ownerWording: 'Tunde',
                evidence: 'Tunde decided to keep notes private.',
                outcome: 'Keep notes private',
                project: null,
              },
            ],
            actionItems: [],
          }),
        ),
      )
      await processMeetingExtraction({
        db: database.db,
        brain: f.brain,
        env: testEnv,
        workspaceId: f.workspaceId,
        row,
      })
      const proposals = await database.db
        .select()
        .from(brainWriteProposal)
        .where(eq(brainWriteProposal.workspaceId, f.workspaceId))
      expect(proposals).toMatchObject([
        { assignedReviewerId: f.ada.id, links: { decidedByItemId: null } },
      ])
      expect(
        proposals.some(
          (proposal) => proposal.assignedReviewerId === f.tunde.id,
        ),
      ).toBe(false)
    })

    it.each([null, 'the team', 'Morgan'] as const)(
      'routes unresolved owner wording %s to the readable organizer',
      async (ownerWording) => {
        const f = await setup(database.db)
        await writeRecent(f, f.ada.id)
        const evidence = ownerWording
          ? `${ownerWording} decided to keep notes private.`
          : 'Decision: keep notes private.'
        await f.save({
          text: evidence,
          modifiedTime: firstModifiedTime,
        })
        const [row] = await database.db
          .select()
          .from(meetingExtraction)
          .where(eq(meetingExtraction.workspaceId, f.workspaceId))
        if (!row) throw new Error('Missing extraction row')
        model.mockResolvedValue(
          Result.ok(
            meetingExtractionSchema.parse({
              decisions: [
                {
                  ownerWording,
                  evidence,
                  outcome: 'Keep notes private',
                  project: null,
                },
              ],
              actionItems: [],
            }),
          ),
        )
        await processMeetingExtraction({
          db: database.db,
          brain: f.brain,
          env: testEnv,
          workspaceId: f.workspaceId,
          row,
        })
        const [proposal] = await database.db
          .select()
          .from(brainWriteProposal)
          .where(eq(brainWriteProposal.workspaceId, f.workspaceId))
        expect(proposal).toMatchObject({
          assignedReviewerId: f.ada.id,
          links: { decidedByItemId: null },
        })
      },
    )

    it('leaves a shared first name unresolved', async () => {
      const f = await setup(database.db)
      await database.db
        .update(user)
        .set({ name: 'Ada Tunde' })
        .where(eq(user.id, f.tunde.id))
      await writeRecent(f, f.ada.id)
      await f.save({
        text: 'Ada decided to keep notes private.',
        modifiedTime: firstModifiedTime,
      })
      const [row] = await database.db
        .select()
        .from(meetingExtraction)
        .where(eq(meetingExtraction.workspaceId, f.workspaceId))
      if (!row) throw new Error('Missing extraction row')
      model.mockResolvedValue(
        Result.ok(
          meetingExtractionSchema.parse({
            decisions: [
              {
                ownerWording: 'Ada',
                evidence: 'Ada decided to keep notes private.',
                outcome: 'Keep notes private',
                project: null,
              },
            ],
            actionItems: [],
          }),
        ),
      )
      await processMeetingExtraction({
        db: database.db,
        brain: f.brain,
        env: testEnv,
        workspaceId: f.workspaceId,
        row,
      })
      const [proposal] = await database.db
        .select()
        .from(brainWriteProposal)
        .where(eq(brainWriteProposal.workspaceId, f.workspaceId))
      expect(proposal).toMatchObject({
        assignedReviewerId: f.ada.id,
        links: { decidedByItemId: null },
      })
    })

    it('rechecks the source after extraction when notes change during the model call', async () => {
      const f = await setup(database.db)
      await writeRecent(f, f.ada.id)
      await f.save({
        text: 'Ada decided to keep notes private.',
        modifiedTime: firstModifiedTime,
      })
      const [row] = await database.db
        .select()
        .from(meetingExtraction)
        .where(eq(meetingExtraction.workspaceId, f.workspaceId))
      if (!row) throw new Error('Missing extraction row')
      model.mockImplementation(async () => {
        await f.save({
          text: 'Ada decided to keep notes public.',
          modifiedTime: '2026-12-02T15:00:00Z',
        })
        return Result.ok(findings)
      })
      await processMeetingExtraction({
        db: database.db,
        brain: f.brain,
        env: testEnv,
        workspaceId: f.workspaceId,
        row,
      })
      const proposals = await database.db
        .select()
        .from(brainWriteProposal)
        .where(eq(brainWriteProposal.workspaceId, f.workspaceId))
      expect(proposals).toHaveLength(0)
    })

    it('lets a Helix outage fail the document step for Workflow retry', async () => {
      const f = await setup(database.db)
      await writeRecent(f, f.ada.id)
      await f.save({
        text: 'Ada decided to keep notes private.',
        modifiedTime: firstModifiedTime,
      })
      const [row] = await database.db
        .select()
        .from(meetingExtraction)
        .where(eq(meetingExtraction.workspaceId, f.workspaceId))
      if (!row) throw new Error('Missing extraction row')
      vi.spyOn(f.brain, 'readNoteByCanonicalKey').mockReturnValue(
        Effect.fail(new HelixError({ message: 'offline' })),
      )
      await expect(
        processMeetingExtraction({
          db: database.db,
          brain: f.brain,
          env: testEnv,
          workspaceId: f.workspaceId,
          row,
        }),
      ).rejects.toBeInstanceOf(HelixError)
    })

    it('throws only a typed unavailable submission so the Workflow step can retry', async () => {
      const f = await setup(database.db)
      await writeRecent(f, f.ada.id)
      await f.save({
        text: 'Ada decided to keep notes private.',
        modifiedTime: firstModifiedTime,
      })
      const [row] = await database.db
        .select()
        .from(meetingExtraction)
        .where(eq(meetingExtraction.workspaceId, f.workspaceId))
      if (!row) throw new Error('Missing extraction row')
      const neighborhood = f.brain.neighborhood.bind(f.brain)
      let neighborhoodReads = 0
      vi.spyOn(f.brain, 'neighborhood').mockImplementation((input) => {
        neighborhoodReads += 1
        return neighborhoodReads === 2
          ? Effect.fail(new HelixError({ message: 'offline' }))
          : neighborhood(input)
      })
      await expect(
        processMeetingExtraction({
          db: database.db,
          brain: f.brain,
          env: testEnv,
          workspaceId: f.workspaceId,
          row,
        }),
      ).rejects.toMatchObject({ reason: 'unavailable' })
      const [saved] = await database.db
        .select()
        .from(meetingExtraction)
        .where(eq(meetingExtraction.id, row.id))
      expect(saved).toMatchObject({ state: 'resubmit', findings })
    })

    it('resubmits saved findings after an audience-only revision without another model call', async () => {
      const f = await setup(database.db)
      await writeRecent(f, f.ada.id)
      await f.save({
        text: 'Ada decided to keep notes private.',
        modifiedTime: firstModifiedTime,
      })
      const [queued] = await database.db
        .select()
        .from(meetingExtraction)
        .where(eq(meetingExtraction.workspaceId, f.workspaceId))
      if (!queued) throw new Error('Missing extraction row')
      await processMeetingExtraction({
        db: database.db,
        brain: f.brain,
        env: testEnv,
        workspaceId: f.workspaceId,
        row: queued,
      })
      const current = await f.document()
      if (!current?.canonical) throw new Error('Missing notes Document')
      const at = await Effect.runPromise(DateTime.now)
      const updated = await Effect.runPromise(
        f.brain.addItem(
          {
            tenantId: WorkspaceId.make(f.workspaceId),
            kind: Kind.make('note'),
            type: 'document',
            label: current.label,
            body: current.body,
            canonical: current.canonical,
            scope: membersScope([f.ada.id]),
            origin: { actor: { _tag: 'Human', userId: f.ada.id }, at },
          },
          { ifRevision: current.revision ?? null },
        ),
      )
      const revision = updated.revision
      if (!revision) throw new Error('Missing revised Document version')
      const checkpoint = DateTime.formatIso(updated.occurredAt ?? at)
      await database.db
        .update(meetingNotes)
        .set({ modifiedTime: checkpoint })
        .where(eq(meetingNotes.workspaceId, f.workspaceId))
      await database.db.transaction((tx) =>
        notifyNotesChange(tx, {
          workspaceId: f.workspaceId,
          fileKey: `gdrive:${f.fileId}`,
          meetingKeys: [f.key],
          change: 'revised',
          revision,
        }),
      )
      const [saved] = await database.db
        .select()
        .from(meetingExtraction)
        .where(eq(meetingExtraction.id, queued.id))
      if (!saved) throw new Error('Missing saved findings')
      expect(saved.state).toBe('resubmit')
      const [retired] = await database.db
        .select()
        .from(brainWriteProposal)
        .where(eq(brainWriteProposal.workspaceId, f.workspaceId))
      expect(revision).not.toBe(current.revision)
      expect(retired?.sourceDocumentRevision).not.toBe(revision)
      expect(retired?.status).toBe('superseded')
      const outcome = await processMeetingExtraction({
        db: database.db,
        brain: f.brain,
        env: testEnv,
        workspaceId: f.workspaceId,
        row: saved,
      })
      expect(outcome).toMatchObject({ submitted: 1 })
      const proposals = await database.db
        .select()
        .from(brainWriteProposal)
        .where(eq(brainWriteProposal.workspaceId, f.workspaceId))
      expect(proposals.map((proposal) => proposal.status).sort()).toEqual([
        'pending',
        'superseded',
      ])
      expect(model).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['approved', 'Keep notes private'],
      ['rejected', 'Keep notes private'],
      ['rejected', 'The team will not share its notes'],
    ] as const)(
      'does not restore a %s decision after an edit elsewhere, claim: %s',
      async (status, outcome) => {
        const f = await setup(database.db)
        await writeRecent(f, f.ada.id)
        await f.save({
          text: 'Ada decided to keep notes private.',
          modifiedTime: firstModifiedTime,
        })
        const [first] = await database.db
          .select()
          .from(meetingExtraction)
          .where(eq(meetingExtraction.workspaceId, f.workspaceId))
        if (!first) throw new Error('Missing first extraction row')
        await processMeetingExtraction({
          db: database.db,
          brain: f.brain,
          env: testEnv,
          workspaceId: f.workspaceId,
          row: first,
        })
        await database.db
          .update(brainWriteProposal)
          .set({ status })
          .where(eq(brainWriteProposal.workspaceId, f.workspaceId))
        await f.save({
          text: 'Ada decided to keep notes private. The team recorded the choice.',
          modifiedTime: '2026-12-02T15:00:00Z',
        })
        const [second] = await database.db
          .select()
          .from(meetingExtraction)
          .where(eq(meetingExtraction.workspaceId, f.workspaceId))
          .orderBy(meetingExtraction.createdAt)
        const rows = await database.db
          .select()
          .from(meetingExtraction)
          .where(eq(meetingExtraction.workspaceId, f.workspaceId))
        const latest = rows.find((row) => row.id !== first.id)
        if (!second || !latest) throw new Error('Missing edited extraction row')
        model.mockResolvedValue(
          Result.ok(
            meetingExtractionSchema.parse({
              decisions: [
                {
                  ownerWording: 'Ada',
                  evidence: 'Ada decided to keep notes private.',
                  outcome,
                  project: null,
                },
              ],
              actionItems: [],
            }),
          ),
        )
        await processMeetingExtraction({
          db: database.db,
          brain: f.brain,
          env: testEnv,
          workspaceId: f.workspaceId,
          row: latest,
        })
        const proposals = await database.db
          .select()
          .from(brainWriteProposal)
          .where(eq(brainWriteProposal.workspaceId, f.workspaceId))
        expect(proposals).toHaveLength(1)
        expect(proposals[0]?.status).toBe(status)
      },
    )
  },
)
