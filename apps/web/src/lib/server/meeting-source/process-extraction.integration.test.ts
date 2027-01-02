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
import type { BrainShape } from '@garden/brain/services/brain'
import { and, desc, eq } from 'drizzle-orm'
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
import {
  setup,
  editedModifiedTime,
  firstModifiedTime,
} from '@/test/meeting-notes'
import * as proposalModule from '@garden/agent-runtime/src/meeting-proposal'
import type { AgentModelEnv } from '@garden/agent-runtime/src/model'
import * as extractor from './extract-meeting-notes'
import { processMeetingExtraction } from './process-extraction'
import { meetingExtractionSchema } from './extraction'
import { notifyNotesChange } from './notes-change'
import { resolveMeetingReview } from '../brain-publish/review'
import { drainBrainPublishJobs } from '../brain-publish/drain'

const model = vi.spyOn(extractor, 'extractMeetingNotes')
const testEnv = { AI: {} as Ai } satisfies AgentModelEnv & { AI: Ai }
const notesText = 'Ada decided to keep notes private.'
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
    type Fixture = Awaited<ReturnType<typeof setup>>
    const extractionRow = async (f: Fixture) => {
      const [row] = await database.db
        .select()
        .from(meetingExtraction)
        .where(eq(meetingExtraction.workspaceId, f.workspaceId))
        .orderBy(desc(meetingExtraction.updatedAt))
        .limit(1)
      if (!row) throw new Error('Missing extraction row')
      return row
    }
    const processRow = (
      f: Fixture,
      row: typeof meetingExtraction.$inferSelect,
    ) =>
      processMeetingExtraction({
        db: database.db,
        brain: f.brain,
        env: testEnv,
        workspaceId: f.workspaceId,
        row,
      })
    const proposalsOf = (f: Fixture) =>
      database.db
        .select()
        .from(brainWriteProposal)
        .where(
          and(
            eq(brainWriteProposal.workspaceId, f.workspaceId),
            eq(brainWriteProposal.proposalType, 'decision'),
          ),
        )
        .orderBy(brainWriteProposal.createdAt)
    /** Narrows the notes audience the way an access rewrite does. */
    const reviseAudience = async (f: Fixture) => {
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
      if (!updated.revision) throw new Error('Missing revised Document version')
      await database.db.transaction((tx) =>
        notifyNotesChange(tx, {
          workspaceId: f.workspaceId,
          fileKey: `gdrive:${f.fileId}`,
          meetingKeys: [f.key],
          change: 'revised',
          revision: updated.revision!,
        }),
      )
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

    const firstRow = async (workspaceId: string) => {
      const [row] = await database.db
        .select()
        .from(meetingExtraction)
        .where(eq(meetingExtraction.workspaceId, workspaceId))
        .orderBy(meetingExtraction.createdAt)
      if (!row) throw new Error('Missing extraction row')
      return row
    }
    // Runs `during` once, when processing reads the owner's Person item,
    // which happens after findings are saved and before submission.
    const brainWithHook = (
      brain: BrainShape,
      during: () => Promise<unknown>,
    ): BrainShape => {
      let fired = false
      return {
        ...brain,
        readNoteByCanonicalKey: (args) =>
          args.type === 'person' && !fired
            ? Effect.flatMap(
                Effect.promise(() => {
                  fired = true
                  return during()
                }),
                () => brain.readNoteByCanonicalKey(args),
              )
            : brain.readNoteByCanonicalKey(args),
      }
    }

    it('reschedules saved findings when the notes return to earlier text', async () => {
      const f = await setup(database.db)
      await writeRecent(f, f.ada.id)
      await f.save({
        text: 'Ada decided to keep notes private.',
        modifiedTime: firstModifiedTime,
      })
      const first = await firstRow(f.workspaceId)
      await processMeetingExtraction({
        db: database.db,
        brain: f.brain,
        env: testEnv,
        workspaceId: f.workspaceId,
        row: first,
      })
      await f.save({
        text: 'Ada decided to keep notes private. Draft line.',
        modifiedTime: '2026-12-02T15:00:00Z',
      })
      await f.save({
        text: 'Ada decided to keep notes private.',
        modifiedTime: '2026-12-02T16:00:00Z',
      })
      const [back] = await database.db
        .select()
        .from(meetingExtraction)
        .where(eq(meetingExtraction.id, first.id))
      if (!back) throw new Error('Missing extraction row')
      expect(back.state).toBe('resubmit')
      await expect(
        processMeetingExtraction({
          db: database.db,
          brain: f.brain,
          env: testEnv,
          workspaceId: f.workspaceId,
          row: back,
        }),
      ).resolves.toMatchObject({ submitted: 1 })
      expect(model).toHaveBeenCalledTimes(1)
      const pending = await database.db
        .select()
        .from(brainWriteProposal)
        .where(
          and(
            eq(brainWriteProposal.workspaceId, f.workspaceId),
            eq(brainWriteProposal.status, 'pending'),
          ),
        )
      expect(pending).toHaveLength(1)
    })

    it('keeps a row scheduled when a notes change reschedules it mid-step', async () => {
      const f = await setup(database.db)
      await writeRecent(f, f.ada.id)
      await f.save({
        text: 'Ada decided to keep notes private.',
        modifiedTime: firstModifiedTime,
      })
      const row = await firstRow(f.workspaceId)
      const outcome = await processMeetingExtraction({
        db: database.db,
        brain: brainWithHook(f.brain, () =>
          database.db
            .update(meetingExtraction)
            .set({ state: 'resubmit', updatedAt: new Date(Date.now() + 1000) })
            .where(eq(meetingExtraction.id, row.id)),
        ),
        env: testEnv,
        workspaceId: f.workspaceId,
        row,
      })
      expect(outcome).toMatchObject({
        skippedByReason: { changed_during_processing: 1 },
      })
      const [after] = await database.db
        .select()
        .from(meetingExtraction)
        .where(eq(meetingExtraction.id, row.id))
      expect(after?.state).toBe('resubmit')
    })

    it('leaves the row for the next sync when the Document revision moves during submission', async () => {
      const f = await setup(database.db)
      await writeRecent(f, f.ada.id)
      await f.save({
        text: 'Ada decided to keep notes private.',
        modifiedTime: firstModifiedTime,
      })
      const row = await firstRow(f.workspaceId)
      const revise = async () => {
        const current = await f.document()
        if (!current?.canonical) throw new Error('Missing notes Document')
        const at = await Effect.runPromise(DateTime.now)
        await Effect.runPromise(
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
      }
      await expect(
        processMeetingExtraction({
          db: database.db,
          brain: brainWithHook(f.brain, revise),
          env: testEnv,
          workspaceId: f.workspaceId,
          row,
        }),
      ).resolves.toMatchObject({ failed: 'stale' })
      const [after] = await database.db
        .select()
        .from(meetingExtraction)
        .where(eq(meetingExtraction.id, row.id))
      expect(after?.state).toBe('resubmit')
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
        // Approval leaves publishing unfinished, so the edit supersedes it.
        const [card] = await proposalsOf(f)
        if (!card) throw new Error('Missing first proposal')
        const review = await resolveMeetingReview({
          db: database.db,
          row: { ...card, proposalType: 'decision' },
          layer: Layer.succeed(Brain, Brain.of(f.brain)),
          userId: f.ada.id,
          action: status === 'approved' ? 'approve' : 'reject',
          reviewVersion: card.reviewVersion,
        })
        expect(review.isOk()).toBe(true)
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
        expect(proposals[0]?.status).toBe(
          status === 'approved' ? 'superseded' : status,
        )
      },
    )

    it('restores pending cards when the same text is saved again at a new Drive time', async () => {
      const f = await setup(database.db)
      await writeRecent(f, f.ada.id)
      await f.save({ text: notesText, modifiedTime: firstModifiedTime })
      await processRow(f, await extractionRow(f))
      await f.save({ text: notesText, modifiedTime: editedModifiedTime })
      const row = await extractionRow(f)
      expect(row.state).toBe('resubmit')
      await expect(processRow(f, row)).resolves.toMatchObject({ submitted: 1 })
      const statuses = (await proposalsOf(f)).map((item) => item.status).sort()
      expect(statuses).toEqual(['pending', 'superseded'])
      expect(model).toHaveBeenCalledTimes(1)
    })

    it('restores pending cards after an A to B to A edit', async () => {
      const f = await setup(database.db)
      await writeRecent(f, f.ada.id)
      await f.save({ text: notesText, modifiedTime: firstModifiedTime })
      const first = await extractionRow(f)
      await processRow(f, first)
      await f.save({
        text: 'Ada decided to keep notes public.',
        modifiedTime: editedModifiedTime,
      })
      await f.save({ text: notesText, modifiedTime: '2026-12-03T15:00:00Z' })
      const [again] = await database.db
        .select()
        .from(meetingExtraction)
        .where(eq(meetingExtraction.id, first.id))
      if (!again) throw new Error('Missing first extraction row')
      expect(again.state).toBe('resubmit')
      await expect(processRow(f, again)).resolves.toMatchObject({
        submitted: 1,
      })
      expect(
        (await proposalsOf(f)).filter((p) => p.status === 'pending'),
      ).toHaveLength(1)
      expect(model).toHaveBeenCalledTimes(1)
    })

    it('leaves a stale submission for the next sync instead of refusing it', async () => {
      const f = await setup(database.db)
      await writeRecent(f, f.ada.id)
      await f.save({ text: notesText, modifiedTime: firstModifiedTime })
      const row = await extractionRow(f)
      vi.spyOn(proposalModule, 'submitMeetingProposal').mockResolvedValueOnce(
        Result.err({ reason: 'stale' } as never),
      )
      await processRow(f, row)
      const [saved] = await database.db
        .select()
        .from(meetingExtraction)
        .where(eq(meetingExtraction.id, row.id))
      expect(saved?.state).toBe('resubmit')
      await expect(processRow(f, saved!)).resolves.toMatchObject({
        submitted: 1,
      })
    })

    it('does not mark the run submitted when an audience change retires its cards mid-run', async () => {
      const f = await setup(database.db)
      await writeRecent(f, f.ada.id)
      await f.save({ text: notesText, modifiedTime: firstModifiedTime })
      const row = await extractionRow(f)
      const submit = proposalModule.submitMeetingProposal
      vi.spyOn(proposalModule, 'submitMeetingProposal').mockImplementationOnce(
        async (input) => {
          const result = await submit(input)
          await reviseAudience(f)
          return result
        },
      )
      await processRow(f, row)
      const [saved] = await database.db
        .select()
        .from(meetingExtraction)
        .where(eq(meetingExtraction.id, row.id))
      expect((await proposalsOf(f)).map((p) => p.status)).toEqual([
        'superseded',
      ])
      expect(saved?.state).toBe('resubmit')
    })

    it('gives two decisions from one passage a card each', async () => {
      const f = await setup(database.db)
      await writeRecent(f, f.ada.id)
      await f.save({ text: notesText, modifiedTime: firstModifiedTime })
      model.mockResolvedValue(
        Result.ok(
          meetingExtractionSchema.parse({
            decisions: [
              {
                ownerWording: 'Ada',
                evidence: notesText,
                outcome: 'Keep notes private',
                project: null,
              },
              {
                ownerWording: 'Ada',
                evidence: notesText,
                outcome: 'Store notes in Drive',
                project: null,
              },
            ],
            actionItems: [],
          }),
        ),
      )
      await expect(
        processRow(f, await extractionRow(f)),
      ).resolves.toMatchObject({ submitted: 2 })
      expect((await proposalsOf(f)).map((p) => p.claim).sort()).toEqual([
        'Keep notes private',
        'Store notes in Drive',
      ])
    })

    it('links the one readable project with the exact name when other names contain it', async () => {
      const f = await setup(database.db)
      await writeRecent(f, f.ada.id)
      await f.save({ text: notesText, modifiedTime: firstModifiedTime })
      const base = {
        tenantId: WorkspaceId.make(f.workspaceId),
        kind: Kind.make('note'),
        scope: { kind: 'org' as const },
        origin: {
          actor: { _tag: 'Human' as const, userId: f.ada.id },
          at: await Effect.runPromise(DateTime.now),
        },
      }
      const atlas = await Effect.runPromise(
        f.brain.addItem({ ...base, type: 'project', label: 'Atlas' }),
      )
      for (const label of ['Atlas Migration', 'Apollo Atlas'])
        await Effect.runPromise(
          f.brain.addItem({ ...base, type: 'project', label }),
        )
      model.mockResolvedValue(
        Result.ok(
          meetingExtractionSchema.parse({
            decisions: [
              {
                ownerWording: 'Ada',
                evidence: notesText,
                outcome: 'Keep notes private',
                project: 'atlas',
              },
            ],
            actionItems: [],
          }),
        ),
      )
      await processRow(f, await extractionRow(f))
      const [card] = await proposalsOf(f)
      expect(card?.links).toMatchObject({ aboutProjectItemId: atlas.id })
    })

    const policy = 'Julian will send the policy by Friday.'
    const revisedPolicy = 'Julian will send the revised policy by Friday.'
    const decisionsFrom = (
      ...items: readonly (readonly [evidence: string, outcome: string])[]
    ) =>
      Result.ok(
        meetingExtractionSchema.parse({
          decisions: items.map(([evidence, outcome]) => ({
            ownerWording: null,
            evidence,
            outcome,
            project: null,
          })),
          actionItems: [],
        }),
      )
    const decide = async (
      f: Fixture,
      card: typeof brainWriteProposal.$inferSelect | undefined,
      status: 'approved' | 'rejected',
    ) => {
      if (!card) throw new Error('Missing proposal to decide')
      const review = await resolveMeetingReview({
        db: database.db,
        row: { ...card, proposalType: 'decision' },
        layer: Layer.succeed(Brain, Brain.of(f.brain)),
        userId: f.ada.id,
        action: status === 'approved' ? 'approve' : 'reject',
        reviewVersion: card.reviewVersion,
      })
      expect(review.isOk()).toBe(true)
    }
    /** Saves `text`, then processes it with a model that returns `items`. */
    const extract = async (
      f: Fixture,
      text: string,
      modifiedTime: string,
      ...items: readonly (readonly [evidence: string, outcome: string])[]
    ) => {
      model.mockResolvedValue(decisionsFrom(...items))
      await f.save({ text, modifiedTime })
      return processRow(f, await extractionRow(f))
    }
    const pendingOf = async (f: Fixture) =>
      (await proposalsOf(f)).filter((item) => item.status === 'pending')

    it.each(['rejected', 'approved'] as const)(
      'links the card for a reworded passage to the earlier %s decision',
      async (status) => {
        const f = await setup(database.db)
        await writeRecent(f, f.ada.id)
        await extract(f, policy, firstModifiedTime, [policy, 'Send the policy'])
        const [earlier] = await proposalsOf(f)
        await decide(f, earlier, status)

        await expect(
          extract(f, revisedPolicy, editedModifiedTime, [
            revisedPolicy,
            'Send the revised policy',
          ]),
        ).resolves.toMatchObject({ submitted: 1 })
        await expect(pendingOf(f)).resolves.toMatchObject([
          {
            supportingPassage: revisedPolicy,
            similarToProposalId: earlier?.id,
          },
        ])

        await processRow(f, await extractionRow(f))
        await expect(proposalsOf(f)).resolves.toHaveLength(2)
      },
    )

    it.each(['rejected', 'approved'] as const)(
      'creates no card when only the formatting of a %s passage changes',
      async (status) => {
        const f = await setup(database.db)
        await writeRecent(f, f.ada.id)
        await extract(f, policy, firstModifiedTime, [policy, 'Send the policy'])
        const [earlier] = await proposalsOf(f)
        await decide(f, earlier, status)

        const reformatted = 'julian will send the Policy by Friday'
        await expect(
          extract(f, reformatted, editedModifiedTime, [
            reformatted,
            'Send the policy',
          ]),
        ).resolves.toMatchObject({
          submitted: 0,
          skippedByReason: { duplicate: 1 },
        })
        await expect(proposalsOf(f)).resolves.toHaveLength(1)
      },
    )

    it('keeps the other finding of a passage when one was declined', async () => {
      const f = await setup(database.db)
      await writeRecent(f, f.ada.id)
      await extract(
        f,
        policy,
        firstModifiedTime,
        [policy, 'Send the policy'],
        [policy, 'Finish by Friday'],
      )
      const declined = (await proposalsOf(f)).find(
        (item) => item.claim === 'Send the policy',
      )
      await decide(f, declined, 'rejected')

      const reformatted = 'Julian will send the policy by friday'
      await expect(
        extract(
          f,
          reformatted,
          editedModifiedTime,
          [reformatted, 'Send the policy'],
          [reformatted, 'Finish by Friday'],
        ),
      ).resolves.toMatchObject({
        submitted: 1,
        skippedByReason: { duplicate: 1 },
      })
      await expect(pendingOf(f)).resolves.toMatchObject([
        { claim: 'Finish by Friday', similarToProposalId: null },
      ])
    })

    it('adds no label to an unchanged passage when a reviewed one is deleted', async () => {
      const f = await setup(database.db)
      await writeRecent(f, f.ada.id)
      const invoice = 'Julian will send the invoice by Friday.'
      await extract(
        f,
        `${policy}\n${invoice}`,
        firstModifiedTime,
        [policy, 'Send the policy'],
        [invoice, 'Send the invoice'],
      )
      await decide(
        f,
        (await proposalsOf(f)).find(
          (item) => item.supportingPassage === policy,
        ),
        'rejected',
      )

      await expect(
        extract(f, invoice, editedModifiedTime, [invoice, 'Send the invoice']),
      ).resolves.toMatchObject({ submitted: 1 })
      await expect(pendingOf(f)).resolves.toMatchObject([
        { supportingPassage: invoice, similarToProposalId: null },
      ])
    })

    it('never matches the same wording in another file or workspace', async () => {
      const f = await setup(database.db)
      await writeRecent(f, f.ada.id)
      await extract(f, policy, firstModifiedTime, [policy, 'Send the policy'])
      await decide(f, (await proposalsOf(f))[0], 'rejected')

      const uid = crypto.randomUUID()
      await writeRecent(
        f,
        f.ada.id,
        f.event(f.ada.id, {
          iCalUID: uid,
          attachments: [
            {
              fileId: crypto.randomUUID(),
              title: 'Review - Notes by Gemini',
              mimeType: 'application/vnd.google-apps.document',
            },
          ],
        }),
      )
      await f.save({
        text: policy,
        modifiedTime: firstModifiedTime,
        meetingKey: `gcal:${uid}`,
      })
      const other = await extractionRow(f)
      expect(other.fileId).not.toBe(f.fileId)
      await processRow(f, other)
      await expect(pendingOf(f)).resolves.toMatchObject([
        { supportingPassage: policy, similarToProposalId: null },
      ])

      const elsewhere = await setup(database.db)
      await writeRecent(elsewhere, elsewhere.ada.id)
      await extract(elsewhere, revisedPolicy, firstModifiedTime, [
        revisedPolicy,
        'Send the revised policy',
      ])
      await expect(pendingOf(elsewhere)).resolves.toMatchObject([
        { similarToProposalId: null },
      ])
    })

    it('keeps the link when a pending card is withdrawn and resubmitted', async () => {
      const f = await setup(database.db)
      await writeRecent(f, f.ada.id)
      await extract(f, policy, firstModifiedTime, [policy, 'Send the policy'])
      const [earlier] = await proposalsOf(f)
      await decide(f, earlier, 'rejected')
      await extract(f, revisedPolicy, editedModifiedTime, [
        revisedPolicy,
        'Send the revised policy',
      ])
      const linked = [
        { supportingPassage: revisedPolicy, similarToProposalId: earlier?.id },
      ]
      await expect(pendingOf(f)).resolves.toMatchObject(linked)

      const calls = model.mock.calls.length
      await f.save({
        text: 'Nothing was decided.',
        modifiedTime: '2026-12-03T15:00:00Z',
      })
      await expect(pendingOf(f)).resolves.toEqual([])
      await f.save({
        text: revisedPolicy,
        modifiedTime: '2026-12-04T15:00:00Z',
      })
      const back = await extractionRow(f)
      expect(back.state).toBe('resubmit')
      await processRow(f, back)
      await expect(pendingOf(f)).resolves.toMatchObject(linked)

      await reviseAudience(f)
      const document = await f.document()
      if (!document?.occurredAt) throw new Error('Missing notes Document')
      await database.db
        .update(meetingNotes)
        .set({ modifiedTime: DateTime.formatIso(document.occurredAt) })
        .where(eq(meetingNotes.workspaceId, f.workspaceId))
      await expect(pendingOf(f)).resolves.toEqual([])
      await processRow(f, await extractionRow(f))
      await expect(pendingOf(f)).resolves.toMatchObject(linked)
      expect(model).toHaveBeenCalledTimes(calls)
    })

    it('clears saved findings when the notes Document is deleted', async () => {
      const f = await setup(database.db)
      await writeRecent(f, f.ada.id)
      await f.save({ text: notesText, modifiedTime: firstModifiedTime })
      const row = await extractionRow(f)
      await processRow(f, row)
      await database.db.transaction((tx) =>
        notifyNotesChange(tx, {
          workspaceId: f.workspaceId,
          fileKey: `gdrive:${f.fileId}`,
          meetingKeys: [f.key],
          change: 'deleted',
        }),
      )
      const [saved] = await database.db
        .select()
        .from(meetingExtraction)
        .where(eq(meetingExtraction.id, row.id))
      expect(saved?.findings).toBeNull()
    })
  },
)
