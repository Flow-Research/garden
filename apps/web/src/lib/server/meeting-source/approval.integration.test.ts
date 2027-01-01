import { Kind, WorkspaceId } from '@garden/brain/domain'
import {
  editBrainProposal,
  searchDecisionLinks,
} from '@/routes/api/brain/proposals/$id/edit'
import { submitMeetingProposal } from '@garden/agent-runtime/src/meeting-proposal'
import { createBrainWriteBackTools } from '@garden/agent-runtime/src/brain-write-back'
import { bindAppEnv, type AppEnv } from '@/lib/server/env'
import type { AppRequestContext } from '@/lib/server/context'
import { resolveBrainProposal } from '@/routes/api/brain/proposals/$id/resolve'
import {
  dispatchPublication,
  publishers,
  type PublisherRegistry,
} from '../brain-publish/publishers'
import { drainBrainPublishJobs } from '../brain-publish/drain'
import { randomUUID } from 'node:crypto'
import { membersScope, orgScope } from '@garden/brain/domain/scope'
import { HelixError } from '@garden/brain/errors'
import type { BrainShape } from '@garden/brain/services/brain'
import {
  brainPublishJob,
  brainWriteProposal,
  calendarMeeting,
  meetingApproval,
  meetingNotes,
  member,
} from '@garden/db/schema'
import * as runtime from '@garden/db/runtime'
import * as webDb from '../db'
import { reconcileInboxItems } from '../inbox-compute'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { and, eq } from 'drizzle-orm'
import { DateTime, Effect } from 'effect'
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest'
import * as changes from './notes-change'
import { saveMeetingNotes } from './notes'
import {
  documentCount,
  editedModifiedTime,
  firstModifiedTime,
  helixUrl,
  setup,
} from '@/test/meeting-notes'
import {
  publishMeetingApproval,
  publishPendingMeetingApprovals,
} from './publish-approval'

async function ready(db: TestDb['db']) {
  const fixture = await setup(db)
  const { ada, third, write, save, brain, workspaceId, fileId } = fixture
  await write(ada.id)
  const workspace = eq(meetingApproval.workspaceId, workspaceId)
  const requests = () =>
    db
      .select()
      .from(meetingApproval)
      .where(workspace)
      .orderBy(meetingApproval.seq)
  expect(await requests()).toEqual([])
  await save()
  const snapshot = () =>
    Effect.runPromise(
      brain.readNoteByCanonicalKey({
        tenantId: workspaceId,
        type: 'document',
        key: `gdrive:${fileId}#approved`,
        canonicalType: 'gdrive_approved',
      }),
    )
  const [submitter] = await db
    .select()
    .from(member)
    .where(
      and(eq(member.organizationId, workspaceId), eq(member.userId, ada.id)),
    )
  if (!submitter) throw new Error('Expected attendee membership')
  const claim = async () => {
    const [row] = await db
      .update(meetingApproval)
      .set({
        status: 'approved',
        requestedAt: new Date(),
        submittedByMemberId: submitter.id,
        decidedBy: third.id,
        decidedAt: new Date(),
      })
      .where(and(workspace, eq(meetingApproval.status, 'pending')))
      .returning()
    if (!row) throw new Error('No pending request')
    return row
  }
  const publish = (id: string, writer = brain) =>
    Effect.runPromise(publishMeetingApproval({ ...fixture, brain: writer }, id))
  return { ...fixture, requests, snapshot, claim, publish, submitter }
}

// These tests drive publication themselves; the route's drain has no env here.
const ignoreDrain = (promise: Promise<unknown>) =>
  void promise.catch(() => undefined)

describe.skipIf(process.env.GARDEN_ITEST_HELIX !== '1')(
  'Meeting publication',
  () => {
    let database: TestDb
    beforeAll(async () => {
      database = await startTestDb()
      bindAppEnv({
        HELIX_URL: helixUrl,
        DATABASE_URL: database.databaseUrl,
        BETTER_AUTH_URL: 'https://garden.test',
        BETTER_AUTH_SECRET: 'test',
      } as AppEnv)
    })
    afterAll(async () => {
      await database?.cleanup()
    })

    describe('only recent meetings ask for sharing', () => {
      const hoursAgo = (hours: number) =>
        new Date(Date.now() - hours * 3_600_000).toISOString()
      const pending = async (f: Awaited<ReturnType<typeof setup>>) =>
        (
          await database.db
            .select()
            .from(meetingApproval)
            .where(eq(meetingApproval.workspaceId, f.workspaceId))
        ).filter((row) => row.status === 'pending')

      it('asks for notes from a meeting that started just inside 72 hours', async () => {
        const f = await setup(database.db)
        await f.write(
          f.ada.id,
          f.event(f.ada.id, { start: { dateTime: hoursAgo(71.5) } }),
        )
        await f.save()
        expect(await pending(f)).toHaveLength(1)
      })

      it('keeps notes from an older meeting private without a request', async () => {
        const f = await setup(database.db)
        await f.write(
          f.ada.id,
          f.event(f.ada.id, { start: { dateTime: hoursAgo(72.5) } }),
        )
        await f.save()
        expect(await pending(f)).toEqual([])
        expect((await f.row()).modifiedTime).toBe(firstModifiedTime)
      })

      it('still asks again when shared notes from an older meeting change', async () => {
        const f = await ready(database.db)
        const row = await f.claim()
        await f.publish(row.id)
        await database.db
          .update(meetingNotes)
          .set({ occurredAt: new Date(hoursAgo(24 * 30)) })
          .where(eq(meetingNotes.workspaceId, f.workspaceId))
        await f.save({
          text: 'Summary\nEdited after sharing\n',
          modifiedTime: editedModifiedTime,
        })
        expect(await pending(f)).toMatchObject([
          { modifiedTime: new Date(editedModifiedTime).toISOString() },
        ])
      })
      const age = (f: Awaited<ReturnType<typeof setup>>) =>
        database.db
          .update(meetingNotes)
          .set({ occurredAt: new Date(hoursAgo(24 * 30)) })
          .where(eq(meetingNotes.workspaceId, f.workspaceId))

      it('replaces a waiting request on an edit, even once the meeting is old', async () => {
        const f = await setup(database.db)
        await f.write(f.ada.id)
        await f.save()
        expect(await pending(f)).toHaveLength(1)
        await age(f)
        await f.save({
          text: 'Summary\nEdited while waiting\n',
          modifiedTime: editedModifiedTime,
        })
        expect(await pending(f)).toMatchObject([
          { modifiedTime: new Date(editedModifiedTime).toISOString() },
        ])
      })

      it('keeps a waiting request for the meeting left after a detach, even once both are old', async () => {
        const f = await setup(database.db)
        await f.write(f.ada.id)
        await f.save()
        const uid = randomUUID()
        await f.write(f.ada.id, f.event(f.ada.id, { iCalUID: uid }))
        expect((await pending(f)).map((row) => row.meetingKeys.length)).toEqual(
          [2],
        )
        await age(f)
        await f.write(f.ada.id, f.event(f.ada.id, { attachments: [] }))
        expect((await pending(f)).map((row) => row.meetingKeys)).toEqual([
          [`gcal:${uid}`],
        ])
      })

      it('asks when a recent meeting attaches notes first saved for an older one', async () => {
        const f = await setup(database.db)
        await f.write(
          f.ada.id,
          f.event(f.ada.id, { start: { dateTime: hoursAgo(24 * 30) } }),
        )
        await f.save()
        expect(await pending(f)).toEqual([])
        const uid = randomUUID()
        await f.write(f.ada.id, f.event(f.ada.id, { iCalUID: uid }))
        expect(await pending(f)).toMatchObject([
          {
            modifiedTime: new Date(firstModifiedTime).toISOString(),
            meetingKeys: expect.arrayContaining([f.key, `gcal:${uid}`]),
          },
        ])
      })
    })

    describe('decision publication recovery', () => {
      async function approveDecision(
        f: Awaited<ReturnType<typeof ready>>,
        opts: {
          snapshot?: boolean
          project?: string
          person?: string
          meetingKey?: string
        } = {},
      ) {
        const doc = opts.snapshot ? await f.snapshot() : await f.document()
        const meeting = await f.meeting(opts.meetingKey)
        if (!meeting || !doc?.revision || !doc.canonical)
          throw new Error('Missing source')
        const user = opts.snapshot ? f.third : f.ada
        const runId = randomUUID()
        const submission = (
          await submitMeetingProposal({
            db: f.db,
            brain: f.brain,
            workspaceId: f.workspaceId,
            confidence: 1,
            producer: opts.snapshot
              ? {
                  type: 'run',
                  runId,
                  claimHash: randomUUID(),
                  scope: orgScope(),
                  reviewerId: user.id,
                  getContext: () => ({
                    workspaceId: f.workspaceId,
                    userId: user.id,
                    agentId: 'agent',
                    runId,
                    readAudience: 'org' as const,
                  }),
                }
              : {
                  type: 'extraction',
                  extractionId: runId,
                  reviewerId: user.id,
                  proposalKey: 'release',
                },
            proposal: {
              proposalType: 'decision',
              kind: 'decision',
              claim: 'Ship Cobalt in May',
              sourceMeetingItemId: meeting.id,
              sourceDocumentKey: doc.canonical.value,
              sourceDocumentRevision: doc.revision,
              supportingPassage: 'Decisions',
              links: {
                decidedByItemId: opts.person ?? null,
                aboutProjectItemId: opts.project ?? null,
              },
            },
          })
        ).unwrap()
        if (submission.status !== 'created')
          throw new Error('Expected a new proposal')
        const { id } = submission
        const resolve = (
          action: 'approve' | 'reject' = 'approve',
          proposalId = id,
        ) => {
          const request = new Request('https://garden.test/resolve', {
            method: 'POST',
            headers: { 'X-Workspace-ID': f.workspaceId },
            body: JSON.stringify({ action, reviewVersion: 0 }),
          })
          const context = {
            request,
            db: async () => f.db,
            auth: { getSession: async () => ({ user }) },
            waitUntil: ignoreDrain,
          } as AppRequestContext
          return resolveBrainProposal({
            request,
            context,
            params: { id: proposalId },
          })
        }
        expect((await resolve()).status).toBe(200)
        const row = async () => {
          const [proposal] = await f.db
            .select()
            .from(brainWriteProposal)
            .where(eq(brainWriteProposal.id, id))
          if (!proposal) throw new Error('Missing proposal')
          return proposal
        }
        const decision = () =>
          Effect.runPromise(
            f.brain.readNoteByCanonicalKey({
              tenantId: f.workspaceId,
              type: 'decision',
              key: id,
            }),
          )
        return { id, resolve, row, decision, doc }
      }

      it('blocks a snapshot publication once Calendar commits the detach', async () => {
        const f = await ready(database.db)
        await f.publish((await f.claim()).id)
        const p = await approveDecision(f, { snapshot: true })
        const detach = f.event(f.ada.id, { attachments: [] })
        const failing: BrainShape = {
          ...f.brain,
          addItem: (item, options) =>
            item.type === 'meeting'
              ? Effect.fail(
                  new HelixError({ message: 'temporary outage', status: 503 }),
                )
              : f.brain.addItem(item, options),
        }
        await expect(f.write(f.ada.id, detach, failing)).rejects.toThrow()
        expect((await f.rows())[0]?.detaching).toBe(true)
        const result = await drainBrainPublishJobs(f)
        await f.write(f.ada.id, detach)
        expect(await f.snapshot()).toBeNull()
        const item = await p.decision()
        expect({
          published: result.published,
          visibleToNonAttendee: item
            ? ((await f.read(item.id, f.third.id))?.body ?? null)
            : null,
        }).toEqual({ published: 0, visibleToNonAttendee: null })
      })

      it('honors committed attendee restrictions while the notes write is pending', async () => {
        const f = await ready(database.db)
        const p = await approveDecision(f)
        const { ada, tunde } = f
        const changed = f.event(ada.id, {
          attendees: [
            { email: ada.email, self: true, responseStatus: 'accepted' },
          ],
        })
        const failing: BrainShape = {
          ...f.brain,
          addItem: (item, options) =>
            item.type === 'document'
              ? Effect.fail(
                  new HelixError({ message: 'temporary outage', status: 503 }),
                )
              : f.brain.addItem(item, options),
        }
        await expect(f.write(ada.id, changed, failing)).rejects.toThrow()
        const [meeting] = await f.db
          .select()
          .from(calendarMeeting)
          .where(eq(calendarMeeting.workspaceId, f.workspaceId))
        expect(meeting?.pendingUserIds).toEqual([ada.id])
        expect(await drainBrainPublishJobs(f)).toEqual({
          claimed: 1,
          published: 0,
        })
        expect(await p.decision()).toBeNull()
        await f.write(ada.id, changed)
        const item = await p.decision()
        expect(await f.read(p.doc.id, tunde.id)).toBeNull()
        expect(item ? await f.read(item.id, tunde.id) : null).toBeNull()
      })

      it.each([false, true])(
        'confirms a lost save after notes advance (confirmation delayed = %s)',
        async (delayed) => {
          const f = await ready(database.db)
          const p = await approveDecision(f)
          const interrupted: BrainShape = {
            ...f.brain,
            readNoteByCanonicalKey: (input) =>
              delayed && input.type === 'decision'
                ? Effect.fail(
                    new HelixError({ message: 'offline', status: 503 }),
                  )
                : f.brain.readNoteByCanonicalKey(input),
            addText: (args) =>
              f.brain
                .addText(args)
                .pipe(
                  Effect.flatMap(() =>
                    Effect.fail(
                      new HelixError({ message: 'response lost', status: 503 }),
                    ),
                  ),
                ),
          }
          await drainBrainPublishJobs({ ...f, brain: interrupted })
          const item = await p.decision()
          if (!item?.indexed) throw new Error('Expected Helix to commit')
          await f.save({
            text: 'Updated notes',
            modifiedTime: editedModifiedTime,
          })
          if (delayed) {
            const addText = vi.fn(f.brain.addText.bind(f.brain))
            expect(
              await drainBrainPublishJobs({
                ...f,
                brain: { ...f.brain, addText },
              }),
            ).toEqual({ claimed: 1, published: 1 })
            expect(addText).not.toHaveBeenCalled()
          }
          expect((await f.read(item.id, f.ada.id))?.body).toBe(
            'Ship Cobalt in May',
          )
          const row = await p.row()
          const [job] = await f.db
            .select()
            .from(brainPublishJob)
            .where(eq(brainPublishJob.proposalId, p.id))
          expect({
            status: row.status,
            publishStatus: row.publishStatus,
            job: job?.status,
          }).toEqual({
            status: 'approved',
            publishStatus: 'published',
            job: 'published',
          })
        },
      )

      it('never finishes a hidden decision once its source has changed', async () => {
        const f = await ready(database.db)
        const p = await approveDecision(f)
        await drainBrainPublishJobs({
          ...f,
          brain: {
            ...f.brain,
            addText: () =>
              Effect.fail(new HelixError({ message: 'offline', status: 503 })),
          },
        })
        await f.save({
          text: 'Updated notes',
          modifiedTime: editedModifiedTime,
        })
        expect(await drainBrainPublishJobs(f)).toEqual({
          claimed: 1,
          published: 0,
        })
        expect(await p.row()).toMatchObject({
          status: 'superseded',
          publishStatus: 'failed',
        })
        expect((await p.decision())?.indexed).toBe(false)
        expect(await drainBrainPublishJobs(f)).toEqual({
          claimed: 0,
          published: 0,
        })
      })

      it('preserves a new review of the surviving meeting during a partial detach', async () => {
        const f = await ready(database.db)
        const uid = randomUUID()
        const second = 'gcal:' + uid
        await f.write(f.ada.id, f.event(f.ada.id, { iCalUID: uid }))
        const oldDoc = await f.document()
        const parent = await f.meeting(second)
        const reviews: Awaited<ReturnType<typeof approveDecision>>[] = []
        // Submit after Helix saves the new revision and before Calendar finishes detaching the other parent.
        const writer: BrainShape = {
          ...f.brain,
          linkItems: (args) =>
            f.brain.linkItems(args).pipe(
              Effect.tap(() =>
                Effect.promise(async () => {
                  if (
                    args.edge === 'HAS_NOTES' &&
                    args.from === parent?.id &&
                    !reviews.length
                  )
                    reviews.push(
                      await approveDecision(f, { meetingKey: second }),
                    )
                }),
              ),
            ),
        }
        await f.write(f.ada.id, f.event(f.ada.id, { attachments: [] }), writer)
        const [review] = reviews
        const latest = await f.document()
        if (!review || !latest) throw new Error('Missing review or source')
        expect(latest.revision).not.toBe(oldDoc?.revision)
        expect(latest.revision).toBe(review.doc.revision)
        expect(await f.noteLinks(second)).toContain(latest.id)
        expect(await review.row()).toMatchObject({
          status: 'approved',
          publishStatus: 'pending',
        })
        expect(await drainBrainPublishJobs(f)).toEqual({
          claimed: 1,
          published: 1,
        })
        expect(await review.decision()).toMatchObject({
          indexed: true,
          body: 'Ship Cobalt in May',
        })
      })

      it.each([false, true])(
        'requires fresh approval when a project is deleted (after failed attempt = %s)',
        async (retry) => {
          const f = await ready(database.db)
          const canonical = {
            type: 'project',
            value: 'project:' + randomUUID(),
          }
          const doc = await f.document()
          if (!doc) throw new Error('Missing notes')
          const project = await Effect.runPromise(
            f.brain.addItem({
              tenantId: f.workspaceId,
              kind: Kind.make('note'),
              type: 'project',
              label: 'Cobalt',
              canonical,
              scope: orgScope(),
              origin: doc.origin,
            }),
          )
          const person = await Effect.runPromise(
            f.brain.addItem({
              tenantId: f.workspaceId,
              kind: Kind.make('note'),
              type: 'person',
              label: 'Ada',
              scope: orgScope(),
              origin: doc.origin,
            }),
          )
          const p = await approveDecision(f, {
            project: project.id,
            person: person.id,
          })
          const { id: _, ...original } = await p.row()
          const [earlier] = await f.db
            .insert(brainWriteProposal)
            .values({
              ...original,
              operationKey: randomUUID(),
              claimHash: randomUUID(),
              status: 'rejected',
              publishStatus: 'not_required',
            })
            .returning({ id: brainWriteProposal.id })
          if (!earlier) throw new Error('Missing earlier proposal')
          await f.db
            .update(brainWriteProposal)
            .set({ similarToProposalId: earlier.id })
            .where(eq(brainWriteProposal.id, p.id))
          const approved = await p.row()
          const getDb = vi.spyOn(webDb, 'getDb').mockResolvedValue(f.db)
          onTestFinished(() => getDb.mockRestore())
          const cards = async () =>
            (
              await reconcileInboxItems({
                workspaceId: f.workspaceId,
                userId: f.ada.id,
              })
            ).filter((item) => item.details?.proposal_type === 'decision')
          expect(await cards()).toMatchObject([
            { id: `brain_proposal:${p.id}` },
          ])
          if (retry) {
            const restricted: BrainShape = {
              ...f.brain,
              read: (id, workspaceId, viewer) =>
                id === project.id && viewer !== null
                  ? Effect.succeed(null)
                  : f.brain.read(id, workspaceId, viewer),
            }
            await drainBrainPublishJobs({ ...f, brain: restricted })
            expect(await p.row()).toMatchObject({
              status: 'approved',
              publishStatus: 'failed',
              links: approved.links,
            })
          }
          await Effect.runPromise(
            f.brain.deleteItemByKey({
              tenantId: f.workspaceId,
              canonicalValue: canonical.value,
            }),
          )
          if (retry) expect((await p.resolve()).status).toBe(200)
          expect(await drainBrainPublishJobs(f)).toEqual({
            claimed: 1,
            published: 0,
          })
          expect(await p.row()).toMatchObject({
            status: 'superseded',
            publishStatus: 'failed',
            approvedVersion: approved.approvedVersion,
            decidedBy: approved.decidedBy,
            decidedAt: approved.decidedAt,
            links: approved.links,
          })
          expect((await p.resolve()).status).toBe(409)
          expect((await p.resolve('reject')).status).toBe(409)
          const drafts = await f.db
            .select()
            .from(brainWriteProposal)
            .where(
              and(
                eq(brainWriteProposal.workspaceId, f.workspaceId),
                eq(brainWriteProposal.status, 'pending'),
              ),
            )
          expect(drafts).toMatchObject([
            {
              claim: approved.claim,
              assignedReviewerId: f.ada.id,
              supportingPassage: approved.supportingPassage,
              sourceDocumentRevision: approved.sourceDocumentRevision,
              links: { decidedByItemId: person.id, aboutProjectItemId: null },
              similarToProposalId: earlier.id,
              decidedBy: null,
              decidedAt: null,
              approvedVersion: null,
              publishStatus: 'not_required',
            },
          ])
          const [draft] = drafts
          if (!draft) throw new Error('Missing corrected proposal')
          expect(await cards()).toMatchObject([
            {
              id: `brain_proposal:${draft.id}`,
              details: { publish_status: 'not_required' },
            },
          ])
          expect(await drainBrainPublishJobs(f)).toEqual({
            claimed: 0,
            published: 0,
          })
          expect((await p.resolve('approve', draft.id)).status).toBe(200)
          expect(await drainBrainPublishJobs(f)).toEqual({
            claimed: 1,
            published: 1,
          })
          expect(await p.decision()).toBeNull()
          expect(await cards()).toEqual([])
        },
      )
    })

    it('types changed notes and Helix outages, and refuses a second attachment under the file lock', async () => {
      const f = await ready(database.db)
      const doc = await f.document()
      const meeting = await f.meeting()
      if (!doc?.revision || !doc.canonical || !meeting)
        throw new Error('Missing source')
      const proposal = {
        proposalType: 'decision' as const,
        kind: 'decision' as const,
        claim: 'Keep the notes private',
        sourceMeetingItemId: meeting.id,
        sourceDocumentKey: doc.canonical.value,
        sourceDocumentRevision: doc.revision,
        supportingPassage: 'Decisions',
        links: { decidedByItemId: null, aboutProjectItemId: null },
      }
      const producer = {
        type: 'extraction' as const,
        extractionId: randomUUID(),
        proposalKey: 'private-notes',
        reviewerId: f.ada.id,
      }
      const stale = await submitMeetingProposal({
        db: f.db,
        brain: f.brain,
        workspaceId: f.workspaceId,
        confidence: 1,
        proposal: { ...proposal, sourceDocumentRevision: 'changed-revision' },
        producer,
      })
      expect(stale.isErr()).toBe(true)
      if (stale.isErr()) expect(stale.error.reason).toBe('stale')

      const readDocument = vi
        .spyOn(f.brain, 'readNoteByCanonicalKey')
        .mockReturnValue(Effect.fail(new HelixError({ message: 'offline' })))
      const unavailable = await submitMeetingProposal({
        db: f.db,
        brain: f.brain,
        workspaceId: f.workspaceId,
        confidence: 1,
        proposal,
        producer: { ...producer, extractionId: randomUUID() },
      })
      expect(unavailable.isErr()).toBe(true)
      if (unavailable.isErr())
        expect(unavailable.error.reason).toBe('unavailable')
      readDocument.mockRestore()

      const [attachment] = await f.db
        .select()
        .from(meetingNotes)
        .where(eq(meetingNotes.fileId, f.fileId))
        .limit(1)
      if (!attachment) throw new Error('Missing attachment')
      await f.db.insert(meetingNotes).values({
        ...attachment,
        meetingKey: `${attachment.meetingKey}-second`,
      })
      const multiple = await submitMeetingProposal({
        db: f.db,
        brain: f.brain,
        workspaceId: f.workspaceId,
        confidence: 1,
        proposal,
        producer: { ...producer, extractionId: randomUUID() },
      })
      expect(multiple.isErr()).toBe(true)
      if (multiple.isErr()) expect(multiple.error.reason).toBe('stale')
    })

    it('submits live meeting proposals without a run owner and never assigns a replay', async () => {
      const f = await ready(database.db)
      const meeting = await f.meeting()
      const notes = await f.document()
      if (!meeting || !notes?.revision) throw new Error('Missing source')
      const proposal = {
        proposalType: 'decision' as const,
        kind: 'decision' as const,
        claim: 'Release on Friday',
        sourceMeetingItemId: meeting.id,
        sourceDocumentKey: `gdrive:${f.fileId}`,
        sourceDocumentRevision: notes.revision,
        supportingPassage: 'Decisions',
        links: { decidedByItemId: null, aboutProjectItemId: null },
      }
      const submit = (
        reviewerId: string | null,
        proposalKey: string,
        fields = proposal,
      ) =>
        submitMeetingProposal({
          db: f.db,
          brain: f.brain,
          workspaceId: f.workspaceId,
          confidence: 1,
          producer: {
            type: 'extraction',
            extractionId: randomUUID(),
            proposalKey,
            reviewerId,
          },
          proposal: fields,
        })
      expect((await submit(randomUUID(), 'foreign')).isErr()).toBe(true)
      expect((await submit(f.third.id, 'non-reader')).isErr()).toBe(true)
      expect(
        (
          await submit(f.ada.id, 'stale', {
            ...proposal,
            sourceDocumentRevision: 'old',
          })
        ).isErr(),
      ).toBe(true)
      expect(
        (
          await submit(null, 'unsupported', {
            ...proposal,
            supportingPassage: 'Not in notes',
          })
        ).isErr(),
      ).toBe(true)
      expect((await submit(null, 'unresolved')).unwrap()).toMatchObject({
        status: 'created',
      })
      expect((await submit(f.ada.id, 'unresolved')).unwrap()).toEqual({
        status: 'duplicate',
      })
      const assigned = (await submit(f.ada.id, 'assigned')).unwrap()
      expect(assigned).toMatchObject({ status: 'created' })
      expect(
        (
          await submit(f.tunde.id, 'assigned', {
            ...proposal,
            claim: 'Changed wording',
          })
        ).unwrap(),
      ).toEqual({ status: 'duplicate' })
      const rows = await f.db
        .select()
        .from(brainWriteProposal)
        .where(eq(brainWriteProposal.workspaceId, f.workspaceId))
      expect(rows).toHaveLength(2)
      expect(rows).toEqual(
        expect.arrayContaining(
          [null, f.ada.id].map((assignedReviewerId) =>
            expect.objectContaining({
              assignedReviewerId,
              status: 'pending',
              claim: proposal.claim,
              decidedBy: null,
              sourceDocumentRevision: notes.revision,
            }),
          ),
        ),
      )
      expect(
        await f.db
          .select()
          .from(brainPublishJob)
          .where(eq(brainPublishJob.workspaceId, f.workspaceId)),
      ).toHaveLength(0)

      const approve = async (id: string, user: typeof f.ada) => {
        const request = new Request('https://garden.test/resolve', {
          method: 'POST',
          headers: { 'X-Workspace-ID': f.workspaceId },
          body: JSON.stringify({ action: 'approve', reviewVersion: 0 }),
        })
        const context = {
          request,
          db: async () => f.db,
          auth: { getSession: async () => ({ user }) },
          waitUntil: ignoreDrain,
        } as AppRequestContext
        return resolveBrainProposal({ request, context, params: { id } })
      }
      const unassigned = rows.find((row) => row.assignedReviewerId === null)
      const review = rows.find((row) => row.assignedReviewerId === f.ada.id)
      if (!unassigned || !review) throw new Error('Missing proposals')
      expect((await approve(unassigned.id, f.ada)).status).toBe(404)
      expect((await approve(review.id, f.tunde)).status).toBe(404)
      expect((await approve(review.id, f.ada)).status).toBe(200)
      expect(await drainBrainPublishJobs(f)).toMatchObject({ published: 1 })
      expect(
        await Effect.runPromise(
          f.brain.readNoteByCanonicalKey({
            tenantId: f.workspaceId,
            type: 'decision',
            key: review.id,
          }),
        ),
      ).toMatchObject({
        body: proposal.claim,
        origin: { actor: { _tag: 'Human', userId: f.ada.id } },
      })
    })

    it('routes a second destination through source, version and destination checks', async () => {
      const f = await ready(database.db)
      const meeting = await f.meeting()
      const notes = await f.document()
      if (!meeting || !notes?.revision) throw new Error('Missing source')
      const id = randomUUID()
      const decidedAt = new Date()
      const [row] = await f.db
        .insert(brainWriteProposal)
        .values({
          workspaceId: f.workspaceId,
          runId: id,
          claimHash: id,
          operationKey: id,
          proposalType: 'decision',
          kind: 'decision',
          claim: 'Use blue',
          confidence: 1,
          sourceMeetingItemId: meeting.id,
          sourceDocumentKey: `gdrive:${f.fileId}`,
          sourceDocumentRevision: notes.revision,
          supportingPassage: 'Decisions',
          assignedReviewerId: f.ada.id,
          scope: orgScope(),
          status: 'approved',
          decidedBy: f.ada.id,
          decidedAt,
          approvedVersion: 0,
          publishStatus: 'pending',
        })
        .returning()
      if (!row) throw new Error('Missing proposal')
      const validate = vi.fn(() => Effect.void)
      const publish = vi.fn(() => Effect.void)
      const decision = vi.fn(
        publishers.decision.publish.bind(publishers.decision),
      )
      const registry: PublisherRegistry<'decision' | 'test-destination'> = {
        decision: { ...publishers.decision, publish: decision },
        'test-destination': { validate, publish },
      }
      const input = {
        db: f.db,
        brain: f.brain,
        viewer: { userId: f.ada.id, teamIds: new Set<string>() },
        proposal: { ...row, proposalType: 'test-destination' as const },
        decidedBy: f.ada.id,
        decidedAt,
        approvedVersion: 0,
        operationKey: id,
      }
      for (const invalid of [
        { ...input, approvedVersion: 1 },
        {
          ...input,
          proposal: { ...input.proposal, sourceDocumentRevision: 'stale' },
        },
      ]) {
        expect(
          (await Effect.runPromiseExit(dispatchPublication(registry, invalid)))
            ._tag,
        ).toBe('Failure')
      }
      expect(validate).not.toHaveBeenCalled()
      const denied = {
        ...registry,
        'test-destination': {
          publish,
          validate: () => Effect.fail(new Error('Destination denied')),
        },
      }
      expect(
        (await Effect.runPromiseExit(dispatchPublication(denied, input)))._tag,
      ).toBe('Failure')
      expect(publish).not.toHaveBeenCalled()
      await Effect.runPromise(dispatchPublication(registry, input))
      expect(validate).toHaveBeenCalledBefore(publish)
      expect(publish).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          operationKey: id,
          approvedVersion: 0,
          decidedBy: f.ada.id,
          decidedAt,
          source: expect.objectContaining({ scope: notes.scope }),
        }),
      )
      expect(decision).not.toHaveBeenCalled()
    })

    it('takes an org-only issue proposal from an approved snapshot through human approval and publication', async () => {
      const f = await ready(database.db)
      await f.publish((await f.claim()).id)
      const snapshot = await f.snapshot()
      const live = await f.document()
      const meeting = await f.meeting()
      if (!snapshot?.revision || !live?.revision || !meeting)
        throw new Error('Missing notes')
      const env = { HELIX_URL: helixUrl }
      const pool = vi.spyOn(runtime, 'getPooledDb').mockReturnValue(database.db)
      onTestFinished(() => pool.mockRestore())
      const tools = createBrainWriteBackTools({
        env,
        ai: { run: async () => ({ data: [] }) },
        files: { get: async () => null },
        databaseUrl: database.databaseUrl,
        getContext: () => ({
          workspaceId: f.workspaceId,
          agentId: 'agent',
          runId: 'brain-write-back:issue:run',
          userId: f.third.id,
          readAudience: 'org',
        }),
      })
      const propose = (
        source: typeof snapshot,
        claim: string,
        decidedByItemId: string | null = null,
      ) =>
        tools.propose_brain_item.execute?.(
          {
            kind: 'decision',
            proposalType: 'decision',
            confidence: 1,
            sensitive: false,
            claim,
            links: { decidedByItemId, aboutProjectItemId: null },
            sourceMeetingItemId: meeting.id,
            supportingPassage: 'Decisions',
            sourceDocumentKey: source.canonical?.value,
            sourceDocumentRevision: source.revision,
          },
          { toolCallId: claim, messages: [], context: {} },
        )
      await expect(propose(live, 'Private')).resolves.toMatchObject({
        ok: false,
      })
      const person = {
        kind: Kind.make('note'),
        type: 'person' as const,
        label: 'Review lead',
        origin: snapshot.origin,
        tenantId: f.workspaceId,
        scope: orgScope(),
      }
      const foreign = await Effect.runPromise(
        f.brain.addItem({
          ...person,
          tenantId: WorkspaceId.make(randomUUID()),
        }),
      )
      const privatePerson = await Effect.runPromise(
        f.brain.addItem({
          ...person,
          scope: membersScope([f.third.id]),
        }),
      )
      for (const id of [foreign.id, privatePerson.id, meeting.id]) {
        await expect(
          propose(snapshot, 'Invalid link', id),
        ).resolves.toMatchObject({
          ok: false,
          error: expect.stringContaining('readable'),
        })
      }
      const visible = await Effect.runPromise(f.brain.addItem(person))
      await expect(
        propose(snapshot, 'Release in May', visible.id),
      ).resolves.toMatchObject({
        action: 'proposed',
      })
      await expect(propose(snapshot, 'Release in June')).resolves.toMatchObject(
        { action: 'proposed' },
      )
      const rows = () =>
        f.db
          .select()
          .from(brainWriteProposal)
          .where(eq(brainWriteProposal.workspaceId, f.workspaceId))
          .orderBy(brainWriteProposal.claim)
      await f.save({ text: 'New notes', modifiedTime: editedModifiedTime })
      const proposals = await rows()
      expect(proposals).toHaveLength(2)
      expect(
        proposals.every(
          (row) =>
            row.status === 'pending' && row.assignedReviewerId === f.third.id,
        ),
      ).toBe(true)
      const proposal = proposals.find((row) => row.claim === 'Release in May')
      if (!proposal) throw new Error('Missing proposal')
      expect(proposal.links?.decidedByItemId).toBe(visible.id)
      const request = new Request('https://garden.test/resolve', {
        method: 'POST',
        headers: { 'X-Workspace-ID': f.workspaceId },
        body: JSON.stringify({ action: 'approve', reviewVersion: 0 }),
      })
      const context = {
        request,
        db: async () => f.db,
        auth: { getSession: async () => ({ user: f.third }) },
        waitUntil: ignoreDrain,
      } as AppRequestContext
      expect(
        (
          await resolveBrainProposal({
            request,
            context,
            params: { id: proposal.id },
          })
        ).status,
      ).toBe(200)
      expect(await drainBrainPublishJobs(f)).toMatchObject({ published: 1 })
      expect(
        await Effect.runPromise(
          f.brain.readNoteByCanonicalKey({
            tenantId: f.workspaceId,
            type: 'decision',
            key: proposal.id,
          }),
        ),
      ).toMatchObject({
        body: proposal.claim,
        scope: orgScope(),
        origin: { actor: { _tag: 'Human', userId: f.third.id } },
      })
      await f.publish((await f.claim()).id)
      expect(await rows()).toMatchObject([
        { status: 'superseded' },
        { status: 'approved', publishStatus: 'published' },
      ])
    })

    it('searches by visible name, checks edited links and locks a rejected review', async () => {
      const f = await ready(database.db)
      const meeting = await f.meeting()
      const live = await f.document()
      if (!meeting || !live?.revision) throw new Error('Missing notes')
      const base = {
        kind: Kind.make('note'),
        tenantId: f.workspaceId,
        scope: orgScope(),
        origin: live.origin,
        label: 'Garden [North]',
        type: 'person' as const,
      }
      const person = await Effect.runPromise(f.brain.addItem(base))
      const project = await Effect.runPromise(
        f.brain.addItem({ ...base, type: 'project' }),
      )
      const foreign = await Effect.runPromise(
        f.brain.addItem({
          ...base,
          tenantId: WorkspaceId.make(crypto.randomUUID()),
        }),
      )
      const hidden = await Effect.runPromise(
        f.brain.addItem({ ...base, scope: membersScope([f.third.id]) }),
      )
      const id = crypto.randomUUID()
      await f.db.insert(brainWriteProposal).values({
        id,
        workspaceId: f.workspaceId,
        kind: 'decision',
        proposalType: 'decision',
        claim: 'Use green',
        runId: 'run',
        operationKey: id,
        claimHash: id,
        confidence: 1,
        scope: orgScope(),
        assignedReviewerId: f.ada.id,
        sourceDocumentKey: `gdrive:${f.fileId}`,
        sourceDocumentRevision: live.revision,
        sourceMeetingItemId: meeting.id,
        supportingPassage: 'Decisions',
      })
      const props = (request: Request, user = f.ada) => {
        request.headers.set('X-Workspace-ID', f.workspaceId)
        return {
          context: {
            request,
            db: async () => f.db,
            auth: { getSession: async () => ({ user }) },
            waitUntil: ignoreDrain,
          } as AppRequestContext,
          params: { id },
          request,
        }
      }
      const search = new Request(
        'https://garden.test/edit?type=person&q=%5BnOr',
      )
      expect((await searchDecisionLinks(props(search, f.tunde))).status).toBe(
        409,
      )
      const result = await searchDecisionLinks(props(search))
      expect(await result.json()).toEqual([
        { id: person.id, label: base.label },
      ])
      const edit = (
        decidedByItemId: string,
        claim = 'Use yellow',
        reviewVersion = 0,
      ) =>
        editBrainProposal(
          props(
            new Request('https://garden.test/edit', {
              method: 'PATCH',
              body: JSON.stringify({
                claim,
                reviewVersion,
                links: { decidedByItemId, aboutProjectItemId: project.id },
              }),
            }),
          ),
        )
      for (const target of [foreign, hidden, project]) {
        const denied = await edit(target.id)
        expect(denied.status).toBe(400)
        expect(await denied.json()).toMatchObject({
          error: expect.stringContaining('decision-maker'),
        })
      }
      expect((await edit(person.id, ' ')).status).toBe(400)
      expect(await (await edit(person.id)).json()).toMatchObject({
        proposal: {
          reviewVersion: 1,
          decidedByLabel: base.label,
          aboutProjectLabel: base.label,
        },
      })
      const reject = new Request('https://garden.test/resolve', {
        method: 'POST',
        body: JSON.stringify({ action: 'reject', reviewVersion: 1 }),
      })
      expect((await resolveBrainProposal(props(reject))).status).toBe(200)
      expect((await edit(person.id, 'Use blue', 1)).status).toBe(409)
      expect(
        await f.db
          .select()
          .from(brainPublishJob)
          .where(eq(brainPublishJob.proposalId, id)),
      ).toEqual([])
    })

    it('commits delivery with the checkpoint and retries without losing the reviewed version', async () => {
      const f = await setup(database.db)
      await f.write(f.ada.id)
      const delivery = vi.spyOn(changes, 'notifyNotesChange')
      onTestFinished(() => delivery.mockRestore())
      delivery.mockImplementationOnce(async (tx, event) => {
        await changes.meetingNotesChangeHandlers[0]?.(tx, event)
        return Promise.reject(new Error('Injected consumer failure'))
      })
      await expect(f.save()).rejects.toThrow()
      const rows = () =>
        database.db
          .select()
          .from(meetingApproval)
          .where(eq(meetingApproval.workspaceId, f.workspaceId))
      expect((await f.row()).modifiedTime).toBeNull()
      expect(await rows()).toEqual([])
      await f.save()
      await f.write(f.ada.id, f.decline(f.ada.id))
      await f.save()
      expect(delivery).toHaveBeenCalledTimes(2)
      expect(delivery.mock.calls[1]?.[1]).toEqual({
        workspaceId: f.workspaceId,
        meetingKeys: [f.key],
        fileKey: `gdrive:${f.fileId}`,
        change: 'saved',
        revision: expect.any(String),
        contentHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        modifiedTime: '2026-12-01T15:00:00.000Z',
      })
      expect(await rows()).toHaveLength(1)
    })

    it('preserves the last approved text and visibility across sync, edits, decline and cancellation', async () => {
      const f = await ready(database.db)
      const { ada, third, tunde } = f
      const live = await f.document()
      if (!live) throw new Error('Missing live notes')
      expect(await f.read(live.id, third.id)).toBeNull()
      await f.save()
      expect(await f.requests()).toHaveLength(1)
      const row = await f.claim()
      expect(await f.publish(row.id)).toBe('published')
      const snapshot = await f.snapshot()
      if (!snapshot || !row.decidedAt) throw new Error('Missing snapshot')
      expect(snapshot).toMatchObject({
        label: live.label,
        body: live.body,
        occurredAt: live.occurredAt,
        scope: orgScope(),
        origin: {
          actor: { _tag: 'Human', userId: third.id },
          at: DateTime.makeUnsafe(row.decidedAt),
        },
      })
      expect(await f.read(snapshot.id, third.id)).toMatchObject({
        body: live.body,
      })
      expect((await f.noteLinks()).sort()).toEqual(
        [live.id, snapshot.id].sort(),
      )
      await f.write(ada.id)
      expect(await f.meeting()).toMatchObject({
        scope: orgScope(),
        attendeeUserIds: [ada.id, tunde.id].sort(),
      })
      await f.save({ text: 'New version', modifiedTime: editedModifiedTime })
      expect(await f.read(live.id, ada.id)).toMatchObject({
        body: 'New version',
      })
      expect(await f.read(live.id, third.id)).toBeNull()
      expect(await f.snapshot()).toMatchObject({
        id: snapshot.id,
        body: live.body,
      })
      await f.write(ada.id, f.decline(ada.id))
      const meeting = await f.meeting()
      if (!meeting) throw new Error('Missing Meeting')
      expect(meeting).toMatchObject({
        scope: orgScope(),
        attendeeUserIds: [ada.id],
      })
      expect(await f.read(live.id, tunde.id)).toBeNull()
      const graph = await Effect.runPromise(
        f.brain.neighborhood({
          tenantId: f.workspaceId,
          itemId: meeting.id,
          viewer: null,
          edge: 'ATTENDED_BY',
          direction: 'outgoing',
        }),
      )
      expect(graph.edges).toHaveLength(1)
      expect(graph.items.map((item) => item.canonical?.value)).not.toContain(
        `user:${tunde.id}`,
      )
      await f.write(ada.id, { id: f.event(ada.id).id, status: 'cancelled' })
      expect(await f.meeting()).toMatchObject({
        scope: orgScope(),
        summary: 'Cancelled',
      })
      expect(await f.read(live.id, ada.id)).toMatchObject({
        body: 'New version',
      })
      expect(await f.read(live.id, tunde.id)).toBeNull()
      expect(await f.read(snapshot.id, third.id)).toMatchObject({
        body: live.body,
      })
      expect(await f.snapshot()).toMatchObject({
        id: snapshot.id,
        body: live.body,
      })
      expect((await f.noteLinks()).sort()).toEqual(
        [live.id, snapshot.id].sort(),
      )
      expect((await f.requests()).map((r) => r.status)).toEqual([
        'approved',
        'pending',
      ])
    })

    it('revokes a removed attendee’s live access while retaining the published snapshot', async () => {
      const f = await ready(database.db)
      await f.publish((await f.claim()).id)
      const live = await f.document()
      const snapshot = await f.snapshot()
      if (!live || !snapshot) throw new Error('Expected both versions')
      await f.write(
        f.ada.id,
        f.event(f.ada.id, {
          attendees: [
            { email: f.ada.email, self: true, responseStatus: 'accepted' },
          ],
        }),
      )
      await f.save({ text: 'Private edit', modifiedTime: editedModifiedTime })
      expect(await f.read(live.id, f.tunde.id)).toBeNull()
      expect(await f.read(snapshot.id, f.tunde.id)).toMatchObject({
        body: live.body,
      })
      expect(await f.meeting()).toMatchObject({
        scope: orgScope(),
        attendeeUserIds: [f.ada.id],
      })
    })

    it.each([0, 1])(
      'repairs publication interrupted after %i snapshot links',
      async (completed) => {
        const f = await ready(database.db)
        const uid = randomUUID()
        await f.write(f.ada.id, f.event(f.ada.id, { iCalUID: uid }))
        const row = await f.claim()
        expect(row.meetingKeys).toHaveLength(2)
        let links = 0
        const broken: BrainShape = {
          ...f.brain,
          linkItems: (input) =>
            links++ === completed
              ? Effect.fail(
                  new HelixError({
                    message: 'Injected link failure',
                    status: 503,
                  }),
                )
              : f.brain.linkItems(input),
        }
        await expect(f.publish(row.id, broken)).rejects.toThrow()
        const snapshot = await f.snapshot()
        if (!snapshot) throw new Error('Expected saved snapshot')
        const linked = async () =>
          (await Promise.all(row.meetingKeys.map((key) => f.noteLinks(key))))
            .flat()
            .filter((id) => id === snapshot.id)
        expect(await linked()).toHaveLength(completed)
        expect(
          (await f.requests()).find((r) => r.id === row.id)?.publishedAt,
        ).toBeNull()
        await expect(
          Effect.runPromise(publishPendingMeetingApprovals(f)),
        ).resolves.toEqual([])
        expect(await documentCount(f.workspaceId, `${f.fileId}#approved`)).toBe(
          1,
        )
        for (const key of row.meetingKeys) {
          expect((await f.meeting(key))?.scope).toEqual(orgScope())
          expect(
            (await f.noteLinks(key)).filter((id) => id === snapshot.id),
          ).toHaveLength(1)
        }
        expect(
          (await f.requests()).find((r) => r.id === row.id)?.publishedAt,
        ).toBeInstanceOf(Date)
      },
    )

    it.each(['snapshot', 'meeting'] as const)(
      'retries a failed %s write once across concurrent calendar runs',
      async (stage) => {
        const f = await ready(database.db)
        const row = await f.claim()
        const broken: BrainShape = {
          ...f.brain,
          addItem: (item, condition) =>
            (
              stage === 'meeting'
                ? item.type === 'meeting'
                : item.canonical?.type === 'gdrive_approved'
            )
              ? Effect.fail(
                  new HelixError({ message: 'Injected failure', status: 503 }),
                )
              : f.brain.addItem(item, condition),
        }
        await expect(f.publish(row.id, broken)).rejects.toThrow()
        expect(
          await Effect.runPromise(
            publishPendingMeetingApprovals({ ...f, brain: broken }),
          ),
        ).toEqual([{ id: row.id, cause: expect.anything() }])
        expect(await f.requests()).toMatchObject([
          { status: 'approved', publishedAt: null },
        ])
        const retries = await Promise.all(
          [1, 2].map(() =>
            Effect.runPromise(publishPendingMeetingApprovals(f)),
          ),
        )
        expect(retries).toEqual([[], []])
        expect(await f.requests()).toMatchObject([
          { id: row.id, publishedAt: expect.any(Date) },
        ])
        expect(await documentCount(f.workspaceId, `${f.fileId}#approved`)).toBe(
          1,
        )
        expect(await f.noteLinks()).toHaveLength(2)
        expect(await f.meeting()).toMatchObject({ scope: orgScope() })
      },
    )

    it.each(['before-read', 'before-write'] as const)(
      'retries stale Calendar decisions %s',
      async (stage) => {
        const f = await ready(database.db)
        const row = await f.claim()
        let published = false
        const publish = Effect.promise(async () => {
          if (published) return
          published = true
          await f.publish(row.id)
        })
        const writer: BrainShape = {
          ...f.brain,
          readNoteByCanonicalKey: (input) =>
            input.type === 'meeting' && stage === 'before-read'
              ? Effect.andThen(publish, () =>
                  f.brain.readNoteByCanonicalKey(input),
                )
              : f.brain.readNoteByCanonicalKey(input),
          addItem: (item, condition) =>
            item.type === 'meeting' && stage === 'before-write'
              ? Effect.andThen(publish, () => f.brain.addItem(item, condition))
              : f.brain.addItem(item, condition),
        }
        await f.write(
          f.ada.id,
          f.event(f.ada.id, { summary: 'Rescheduled' }),
          writer,
        )
        expect(published).toBe(true)
        expect(await f.meeting()).toMatchObject({
          scope: orgScope(),
          label: 'Rescheduled',
        })
      },
    )

    it('discards an export fetched under a different organizer before the new checkpoint', async () => {
      const f = await ready(database.db)
      const row = await f.row()
      await f.write(
        f.ada.id,
        f.event(f.ada.id, { organizer: { email: f.tunde.email } }),
      )
      const result = await Effect.runPromise(
        saveMeetingNotes(f, {
          row,
          memberId: f.ada.id,
          name: 'Planning - Notes by Gemini',
          text: 'Stale export',
          modifiedTime: editedModifiedTime,
        }),
      )
      expect(result.kind).toBe('skipped')
      expect((await f.document())?.body).not.toBe('Stale export')
      expect((await f.row()).modifiedTime).toBe(row.modifiedTime)
    })

    it('retires a deferred publication after the submitter leaves the workspace', async () => {
      const f = await ready(database.db)
      const { id } = await f.claim()
      await database.db
        .delete(member)
        .where(
          and(
            eq(member.organizationId, f.workspaceId),
            eq(member.userId, f.ada.id),
          ),
        )
      await expect(
        Effect.runPromise(publishPendingMeetingApprovals(f)),
      ).resolves.toEqual([])
      expect(await f.requests()).toMatchObject([
        { id, status: 'superseded', publishedAt: null },
      ])
      expect(await f.snapshot()).toBeNull()
      expect((await f.meeting())?.scope?.kind).toBe('members')
    })

    it('supersedes pending and unpublished decisions at the next checkpoint', async () => {
      const f = await ready(database.db)
      await f.save({ modifiedTime: editedModifiedTime, text: 'Updated' })
      expect((await f.requests()).map((r) => r.status)).toEqual([
        'superseded',
        'pending',
      ])
      const row = await f.claim()
      await f.save({
        modifiedTime: '2026-12-05T16:00:00Z',
        text: 'Edited again',
      })
      expect(await f.publish(row.id)).toBe('stale')
      expect((await f.requests()).map((r) => r.status)).toEqual([
        'superseded',
        'superseded',
        'pending',
      ])
      expect(await f.snapshot()).toBeNull()
    })

    it.each([
      { body: 'Edited' },
      { label: 'Private - Notes by Gemini' },
      { occurredAt: DateTime.makeUnsafe(editedModifiedTime) },
    ])(
      'retires an unpublished approval when the live Document changes (%j)',
      async (change) => {
        const f = await ready(database.db)
        const row = await f.claim()
        const live = await f.document()
        if (!live) throw new Error('Expected live notes')
        await Effect.runPromise(
          f.brain.addItem(
            {
              ...live,
              ...change,
            },
            { ifRevision: live.revision ?? '' },
          ),
        )
        expect(await f.publish(row.id)).toBe('stale')
        expect(await f.requests()).toMatchObject([
          { id: row.id, status: 'superseded', publishedAt: null },
        ])
        expect(await f.snapshot()).toBeNull()
      },
    )

    it('requires separate review for a later attachment and retires only detached links', async () => {
      const f = await ready(database.db)
      const { ada } = f
      await f.publish((await f.claim()).id)
      const uid = randomUUID()
      const second = `gcal:${uid}`
      await f.write(ada.id, f.event(ada.id, { iCalUID: uid }))
      expect((await f.meeting(second))?.scope?.kind).toBe('members')
      const row = await f.claim()
      expect(row.meetingKeys.sort()).toEqual([second, f.key].sort())
      await f.publish(row.id)
      expect((await f.meeting(second))?.scope).toEqual(orgScope())
      expect(await f.noteLinks(second)).toHaveLength(2)
      await f.write(ada.id, f.event(ada.id, { attachments: [] }))
      expect(await f.noteLinks()).toEqual([])
      expect((await f.meeting())?.scope).toEqual(
        membersScope([ada.id, f.tunde.id]),
      )
      expect(await f.snapshot()).not.toBeNull()
      await f.write(ada.id, f.event(ada.id, { iCalUID: uid, attachments: [] }))
      expect(await f.snapshot()).toBeNull()
      expect((await f.meeting(second))?.scope?.kind).toBe('members')
    })

    it('keeps an unchanged version reviewable for the Meetings left after a partial detach', async () => {
      const f = await ready(database.db)
      const { ada } = f
      const uid = randomUUID()
      const second = `gcal:${uid}`
      await f.write(ada.id, f.event(ada.id, { iCalUID: uid }))
      await f.write(ada.id, f.event(ada.id, { attachments: [] }))
      const pending = (await f.requests()).filter(
        (row) => row.status === 'pending',
      )
      expect(pending.map((row) => row.meetingKeys)).toEqual([[second]])
      expect(await f.publish((await f.claim()).id)).toBe('published')
      expect((await f.meeting(second))?.scope).toEqual(orgScope())
      expect((await f.meeting())?.scope?.kind).toBe('members')
    })

    it('does not let a claim made during a detach cover the Meeting once it is restored', async () => {
      const f = await ready(database.db)
      const { ada, brain } = f
      const uid = randomUUID()
      const second = `gcal:${uid}`
      await f.write(ada.id, f.event(ada.id, { iCalUID: uid }))
      const failing: BrainShape = {
        ...brain,
        addItem: (item, options) =>
          item.type === 'meeting'
            ? Effect.fail(
                new HelixError({
                  message: 'Injected Meeting write failure',
                  status: 503,
                }),
              )
            : brain.addItem(item, options),
      }
      await expect(
        f.write(
          ada.id,
          f.event(ada.id, { iCalUID: uid, attachments: [] }),
          failing,
        ),
      ).rejects.toThrow()
      expect(
        (await f.rows()).find((row) => row.meetingKey === second)?.detaching,
      ).toBe(true)
      const row = await f.claim()
      expect(row.meetingKeys).toEqual([f.key])
      await f.write(ada.id, f.event(ada.id, { iCalUID: uid }))
      expect(await f.publish(row.id)).toBe('published')
      expect((await f.meeting())?.scope).toEqual(orgScope())
      expect((await f.meeting(second))?.scope?.kind).toBe('members')
      const pending = (await f.requests()).filter(
        (request) => request.status === 'pending',
      )
      expect(pending.map((request) => [...request.meetingKeys].sort())).toEqual(
        [[f.key, second].sort()],
      )
    })

    it('does not reopen a review for Meetings an earlier decision still covers', async () => {
      const f = await ready(database.db)
      const { ada } = f
      await f.publish((await f.claim()).id)
      const uid = randomUUID()
      await f.write(ada.id, f.event(ada.id, { iCalUID: uid }))
      await f.write(ada.id, f.event(ada.id, { iCalUID: uid, attachments: [] }))
      expect((await f.requests()).map((request) => request.status)).toEqual([
        'approved',
        'superseded',
      ])
    })

    it('retires the request of an unsaved attachment when its notes are deleted', async () => {
      const f = await ready(database.db)
      const { ada, tunde, third } = f
      const second = `gcal:${randomUUID()}`
      await f.write(
        ada.id,
        f.event(ada.id, { iCalUID: second.slice('gcal:'.length) }),
      )
      await f.write(ada.id, f.event(ada.id, { attachments: [] }))
      const pending = async () =>
        (await f.requests()).filter((row) => row.status === 'pending')
      expect((await pending()).map((row) => row.meetingKeys)).toEqual([
        [second],
      ])
      await f.write(
        third.id,
        f.event(third.id, {
          iCalUID: randomUUID(),
          organizer: { email: third.email, self: true },
          attendees: [{ email: tunde.email, responseStatus: 'declined' }],
        }),
      )
      expect(await f.document()).toBeNull()
      expect((await f.rows()).map((row) => row.modifiedTime)).toEqual([
        null,
        null,
      ])
      expect(await pending()).toEqual([])
    })

    it('requests review for a new attachment when a retry finds its reservation committed', async () => {
      const f = await ready(database.db)
      const { ada, brain } = f
      await f.publish((await f.claim()).id)
      const uid = randomUUID()
      const second = `gcal:${uid}`
      const attach = f.event(ada.id, { iCalUID: uid })
      const failing: BrainShape = {
        ...brain,
        addItem: (item, options) =>
          item.type === 'meeting'
            ? Effect.fail(
                new HelixError({
                  message: 'Injected Meeting write failure',
                  status: 503,
                }),
              )
            : brain.addItem(item, options),
      }
      await expect(f.write(ada.id, attach, failing)).rejects.toThrow()
      expect((await f.rows()).some((row) => row.meetingKey === second)).toBe(
        true,
      )
      await f.write(ada.id, attach)
      const pending = (await f.requests()).filter(
        (row) => row.status === 'pending',
      )
      expect(pending.map((row) => [...row.meetingKeys].sort())).toEqual([
        [f.key, second].sort(),
      ])
      await f.write(ada.id, attach)
      expect(
        (await f.requests()).filter((row) => row.status === 'pending'),
      ).toHaveLength(1)
    })

    it('publishes and replaces a large escaped body on one canonical snapshot', async () => {
      const f = await ready(database.db)
      const text = '\u0000'.repeat(1536 * 1024)
      await f.save({ text, modifiedTime: editedModifiedTime })
      await f.publish((await f.claim()).id)
      const first = await f.snapshot()
      expect(first?.body === text).toBe(true)
      await f.save({
        text: text + 'edited',
        modifiedTime: '2026-12-05T16:00:00Z',
      })
      await f.publish((await f.claim()).id)
      const edited = await f.snapshot()
      expect(edited?.id).toBe(first?.id)
      expect(edited?.body === text + 'edited').toBe(true)
      expect(await f.noteLinks()).toHaveLength(2)
    })

    it('retries snapshot cleanup after the attachment row has gone, then requires a fresh review', async () => {
      const f = await ready(database.db)
      await f.publish((await f.claim()).id)
      const { ada, brain } = f
      const detached = f.event(ada.id, { attachments: [] })
      const failing: BrainShape = {
        ...brain,
        deleteItemByKey: () =>
          Effect.fail(
            new HelixError({
              message: 'Injected cleanup failure',
              status: 503,
            }),
          ),
      }
      await expect(f.write(ada.id, detached, failing)).rejects.toThrow()
      expect(await f.rows()).toEqual([])
      expect(await f.snapshot()).not.toBeNull()
      await f.write(ada.id, detached)
      expect(await f.snapshot()).toBeNull()
      await f.write(ada.id)
      await f.save()
      expect((await f.meeting())?.scope?.kind).toBe('members')
      expect((await f.requests()).map((row) => row.status)).toEqual([
        'approved',
        'pending',
      ])
    })

    it('restores attendee-only visibility when a guest save finishes a failed detach', async () => {
      const f = await ready(database.db)
      const { ada, tunde, brain } = f
      await f.publish((await f.claim()).id)
      await f.write(tunde.id)
      const failing: BrainShape = {
        ...brain,
        addItem: (item, options) =>
          item.type === 'meeting'
            ? Effect.fail(
                new HelixError({
                  message: 'Injected Meeting write failure',
                  status: 503,
                }),
              )
            : brain.addItem(item, options),
      }
      await expect(
        f.write(ada.id, f.event(ada.id, { attachments: [] }), failing),
      ).rejects.toThrow()
      expect((await f.meeting())?.scope).toEqual(orgScope())
      await f.write(tunde.id)
      expect(await f.snapshot()).toBeNull()
      expect((await f.meeting())?.scope).toEqual(
        membersScope([ada.id, tunde.id].sort()),
      )
    })

    it('asks again when a rejected version gains a Meeting', async () => {
      const f = await ready(database.db)
      await database.db
        .update(meetingApproval)
        .set({
          status: 'rejected',
          requestedAt: new Date(),
          submittedByMemberId: f.submitter.id,
          decidedBy: f.third.id,
          decidedAt: new Date(),
        })
        .where(eq(meetingApproval.workspaceId, f.workspaceId))
      await f.save()
      expect((await f.requests()).map((row) => row.status)).toEqual([
        'rejected',
      ])
      const uid = randomUUID()
      await f.write(f.ada.id, f.event(f.ada.id, { iCalUID: uid }))
      const [rejected, pending] = await f.requests()
      expect(rejected).toMatchObject({
        status: 'rejected',
        meetingKeys: [f.key],
      })
      expect(pending?.status).toBe('pending')
      expect(pending?.meetingKeys.sort()).toEqual([`gcal:${uid}`, f.key].sort())
      expect((await f.meeting(`gcal:${uid}`))?.scope?.kind).toBe('members')
    })

    it('retires an unpublished decision after its last parent goes away', async () => {
      const f = await ready(database.db)
      await f.claim()
      await f.write(f.ada.id, f.event(f.ada.id, { attachments: [] }))
      expect(await f.requests()).toMatchObject([
        { status: 'superseded', publishedAt: null },
      ])
      await Effect.runPromise(publishPendingMeetingApprovals(f))
      expect(await f.snapshot()).toBeNull()
    })

    it('retires an unpublished decision when its live notes are deleted', async () => {
      const f = await ready(database.db)
      const { tunde, third } = f
      const row = await f.claim()
      const unrelated = randomUUID()
      const stranger = (attachments?: []) =>
        f.event(third.id, {
          iCalUID: unrelated,
          organizer: { email: third.email, self: true },
          attendees: [{ email: tunde.email, responseStatus: 'declined' }],
          ...(attachments && { attachments }),
        })
      await f.write(third.id, stranger())
      expect(await f.document()).toBeNull()
      await f.write(third.id, stranger([]))
      // Drive lets an editor set modifiedTime, so other text can return at
      // the reviewed version.
      await f.save({ text: 'Text nobody reviewed' })
      expect(await f.publish(row.id)).toBe('stale')
      expect(await f.snapshot()).toBeNull()
      expect((await f.requests()).map((request) => request.status)).toEqual([
        'superseded',
        'pending',
      ])
    })

    it('keeps the approved snapshot when a recreated Document has different content at the same Drive time', async () => {
      const f = await ready(database.db)
      const approved = await f.claim()
      await f.publish(approved.id)
      const live = await f.document()
      if (!live?.revision) throw new Error('Expected a saved Document')
      await Effect.runPromise(
        f.brain.deleteMeetingNotes({
          tenantId: f.workspaceId,
          itemId: live.id,
          ifRevision: live.revision,
        }),
      )
      await f.save({ text: 'Replacement' })
      expect(await f.requests()).toMatchObject([
        { id: approved.id, status: 'approved', publishedAt: expect.any(Date) },
        { status: 'pending', modifiedTime: approved.modifiedTime },
      ])
      expect((await f.snapshot())?.body).toBe(live.body)
    })

    it('requires fresh review when a refresh races detachment after the deletion transaction failed', async () => {
      const f = await ready(database.db)
      const { tunde, third, brain } = f
      const original = await f.claim()
      const unrelated = f.event(third.id, {
        iCalUID: randomUUID(),
        organizer: { email: third.email, self: true },
        attendees: [{ email: tunde.email, responseStatus: 'declined' }],
      })
      const delivery = vi.spyOn(changes, 'notifyNotesChange')
      onTestFinished(() => delivery.mockRestore())
      delivery.mockRejectedValueOnce(new Error('Injected reset failure'))
      await expect(f.write(third.id, unrelated)).rejects.toThrow()
      expect(delivery.mock.calls[0]?.[1].change).toBe('deleted')
      expect(await f.document()).toBeNull()
      expect((await f.row()).modifiedTime).not.toBeNull()

      // The original lead can refresh as soon as the other attachment is
      // marked detaching, before that Calendar save repairs the reset.
      let refreshed = false
      const writer: BrainShape = {
        ...brain,
        readNoteByCanonicalKey: (input) =>
          Effect.gen(function* () {
            if (input.type === 'document' && !refreshed) {
              refreshed = true
              yield* Effect.promise(() => f.save({ text: 'Replacement' }))
            }
            return yield* brain.readNoteByCanonicalKey(input)
          }),
      }
      await f.write(third.id, { ...unrelated, attachments: [] }, writer)
      expect(refreshed).toBe(true)
      expect((await f.document())?.body).toBe('Replacement')
      expect(await f.publish(original.id)).toBe('stale')
      expect(await f.snapshot()).toBeNull()
      await f.save({ text: 'Replacement' })
      expect(await f.requests()).toMatchObject([
        { id: original.id, status: 'superseded' },
        {
          status: 'pending',
          modifiedTime: original.modifiedTime,
          contentHash: expect.not.stringMatching(original.contentHash),
        },
      ])
      expect(await f.publish((await f.claim()).id)).toBe('published')
      expect((await f.snapshot())?.body).toBe('Replacement')
    })

    it('does not let an older retry overwrite the reviewer of a later attachment', async () => {
      const f = await ready(database.db)
      const original = await f.claim()
      await f.write(f.ada.id, f.event(f.ada.id, { iCalUID: randomUUID() }))
      const latest = await f.claim()
      // Creation times can repeat; only the insertion sequence orders them.
      await database.db
        .update(meetingApproval)
        .set({ createdAt: original.createdAt })
        .where(eq(meetingApproval.id, latest.id))
      await f.publish(latest.id)
      expect(await f.publish(original.id)).toBe('stale')
      expect((await f.snapshot())?.origin.at).toEqual(
        DateTime.makeUnsafe(latest.decidedAt ?? 0),
      )
      expect((await f.requests()).map((row) => row.status)).toEqual([
        'superseded',
        'approved',
      ])
    })

    it('removes the snapshot on Meeting deletion and retires the pending edit', async () => {
      const f = await ready(database.db)
      await f.publish((await f.claim()).id)
      await f.save({ modifiedTime: editedModifiedTime, text: 'Edit' })
      await f.write(
        f.ada.id,
        f.event(f.ada.id, {
          attendees: [f.ada, f.tunde].map(({ email }) => ({
            email,
            self: email === f.ada.email,
            responseStatus: 'declined',
          })),
        }),
      )
      expect(await f.meeting()).toBeNull()
      expect(await f.snapshot()).toBeNull()
      expect((await f.requests()).map((r) => r.status)).toEqual([
        'approved',
        'superseded',
      ])
    })
  },
)
