import { brainWriteProposal } from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createAppRequestContext } from '@/lib/server/context'
import type { AppEnv } from '@/lib/server/env'
import { setup, helixUrl } from '@/test/meeting-notes'
import { invokeRouteHandler } from '@/test/route-handler'
import {
  authTestOrigin,
  seedWorkspaceActor,
  workspaceTestEnv,
} from '../../../-agent-recovery-fixture'
import { Route } from './route'
import { Route as SummariesRoute } from '../summaries'

describe.skipIf(process.env.GARDEN_ITEST_HELIX !== '1')(
  'decision proposal detail route with Postgres and Helix',
  () => {
    let testDb: TestDb
    let env: AppEnv
    let owner: Awaited<ReturnType<typeof seedWorkspaceActor>>
    let other: Awaited<ReturnType<typeof seedWorkspaceActor>>
    let outsider: Awaited<ReturnType<typeof seedWorkspaceActor>>

    beforeAll(async () => {
      testDb = await startTestDb()
      env = { ...workspaceTestEnv(testDb.databaseUrl), HELIX_URL: helixUrl }
      owner = await seedWorkspaceActor(testDb.db, env)
      other = await seedWorkspaceActor(testDb.db, env)
      outsider = await seedWorkspaceActor(testDb.db, env, null)
    }, 120_000)
    afterAll(async () => testDb?.cleanup())

    async function fixture(revision?: string) {
      const source = await setup(testDb.db, {
        ada: owner.userId,
        tunde: other.userId,
      })
      await source.write(owner.userId)
      await source.save()
      const notes = await source.document()
      const meeting = await source.meeting()
      if (!notes?.revision || !meeting)
        throw new Error('Expected live meeting notes')
      const [proposal] = await testDb.db
        .insert(brainWriteProposal)
        .values({
          workspaceId: source.workspaceId,
          runId: 'meeting-extraction:detail-test',
          operationKey: crypto.randomUUID(),
          claimHash: crypto.randomUUID(),
          claim: 'Ship the blue release',
          kind: 'decision',
          proposalType: 'decision',
          confidence: 1,
          scope: { kind: 'org' },
          assignedReviewerId: owner.userId,
          sourceMeetingItemId: meeting.id,
          sourceDocumentKey: `gdrive:${source.fileId}`,
          sourceDocumentRevision: revision ?? notes.revision,
          supportingPassage: 'Decisions',
          links: { decidedByItemId: null, aboutProjectItemId: null },
        })
        .returning({ id: brainWriteProposal.id })
      if (!proposal) throw new Error('Expected proposal row')
      const request = async (
        actor: typeof owner,
        id = proposal.id,
        bindings = env,
      ) => {
        const req = new Request(`${authTestOrigin}/api/brain/proposals/${id}`, {
          headers: {
            cookie: actor.cookie,
            'X-Workspace-ID': source.workspaceId,
            origin: authTestOrigin,
          },
        })
        const context = createAppRequestContext(bindings, req)
        return invokeRouteHandler(Route, 'GET', {
          context,
          request: req,
          params: { id },
        }).finally(() => context.close())
      }
      const summaries = async (actor: typeof owner, bindings = env) => {
        const req = new Request(
          `${authTestOrigin}/api/brain/proposals/summaries`,
          {
            headers: {
              cookie: actor.cookie,
              'X-Workspace-ID': source.workspaceId,
              origin: authTestOrigin,
            },
          },
        )
        const context = createAppRequestContext(bindings, req)
        const response = await invokeRouteHandler(SummariesRoute, 'GET', {
          context,
          request: req,
          params: {},
        }).finally(() => context.close())
        expect(response.status).toBe(200)
        return response.json()
      }
      return { source, meeting, proposal, request, summaries }
    }

    it('returns private details only to the assigned workspace reviewer', async () => {
      const { request } = await fixture()
      const response = await request(owner)
      expect(response.status).toBe(200)
      expect(response.headers.get('Cache-Control')).toBe('private, no-store')
      await expect(response.json()).resolves.toMatchObject({
        claim: 'Ship the blue release',
        supportingPassage: 'Decisions',
        sourceMeetingTitle: 'Notes integration meeting',
        visibility: '2 people with access to the meeting and notes',
        similarOutcome: null,
      })
    })

    it.each([
      ['rejected', 'not_required', 'rejected'],
      ['rejected', 'not_required', null],
      ['approved', 'published', 'published'],
      ['approved', 'pending', 'approved'],
      ['approved', 'failed', 'approved'],
      // A notes edit supersedes an approval that had not finished publishing.
      ['superseded', 'pending', 'approved'],
    ] as const)(
      'similar %s decision with publish status %s shows outcome %s subject to meeting access',
      async (status, publishStatus, similarOutcome) => {
        const { source, meeting, proposal, request } = await fixture()
        let earlierMeeting = meeting
        if (similarOutcome === null) {
          const uid = crypto.randomUUID()
          await source.write(
            other.userId,
            source.event(other.userId, {
              iCalUID: uid,
              organizer: { email: source.tunde.email, self: true },
              attendees: [
                { email: source.third.email, responseStatus: 'accepted' },
              ],
              attachments: [],
            }),
          )
          const hidden = await source.meeting(`gcal:${uid}`)
          if (!hidden) throw new Error('Expected private meeting')
          await expect(source.read(hidden.id, owner.userId)).resolves.toBeNull()
          earlierMeeting = hidden
        }
        const [earlier] = await testDb.db
          .insert(brainWriteProposal)
          .values({
            workspaceId: source.workspaceId,
            runId: 'meeting-extraction:detail-test',
            operationKey: crypto.randomUUID(),
            claimHash: crypto.randomUUID(),
            claim: 'Private earlier claim',
            sourceMeetingItemId: earlierMeeting.id,
            kind: 'decision',
            proposalType: 'decision',
            confidence: 1,
            scope: { kind: 'org' },
            assignedReviewerId: other.userId,
            supportingPassage: 'Private earlier passage',
            status,
            publishStatus,
            decidedBy: other.userId,
            decidedAt: new Date(),
          })
          .returning({ id: brainWriteProposal.id })
        if (!earlier) throw new Error('Expected earlier proposal')
        await testDb.db
          .update(brainWriteProposal)
          .set({ similarToProposalId: earlier.id })
          .where(eq(brainWriteProposal.id, proposal.id))

        const response = await request(owner)
        expect(response.status).toBe(200)
        const text = await response.text()
        expect(JSON.parse(text)).toMatchObject({
          similarOutcome,
          approvedBy: null,
        })
        for (const hidden of ['Private earlier', earlier.id, other.userId])
          expect(text).not.toContain(hidden)

        for (const actor of [other, outsider]) {
          const denied = await request(actor)
          expect(denied.status).toBe(404)
          expect(await denied.text()).not.toContain('similarOutcome')
        }

        await testDb.db
          .delete(brainWriteProposal)
          .where(eq(brainWriteProposal.id, earlier.id))
        const unlinked = await request(owner)
        await expect(unlinked.json()).resolves.toMatchObject({
          similarOutcome: null,
        })
      },
    )

    it('returns no content when the reviewer lost access to the decision', async () => {
      const { source, proposal, request } = await fixture()
      await testDb.db
        .update(brainWriteProposal)
        .set({ scope: { kind: 'user', userId: other.userId } })
        .where(
          and(
            eq(brainWriteProposal.id, proposal.id),
            eq(brainWriteProposal.workspaceId, source.workspaceId),
          ),
        )
      const response = await request(owner)
      expect(response.status).toBe(409)
      expect(await response.text()).not.toContain('Ship the blue release')
    })

    it('returns no content to another reviewer or a non-member', async () => {
      const { request } = await fixture()
      for (const actor of [other, outsider]) {
        const response = await request(actor)
        expect(response.status).toBe(404)
        expect(await response.text()).not.toContain('Ship the blue release')
      }
    })

    it('returns no content when the source revision changed or source data is missing', async () => {
      const changed = await fixture('revision-that-is-not-live')
      const changedResponse = await changed.request(owner)
      expect(changedResponse.status).toBe(409)
      expect(await changedResponse.text()).not.toContain(
        'Ship the blue release',
      )

      const lost = await fixture()
      await testDb.db
        .update(brainWriteProposal)
        .set({ sourceDocumentKey: 'gdrive:missing-file' })
        .where(
          and(
            eq(brainWriteProposal.id, lost.proposal.id),
            eq(brainWriteProposal.workspaceId, lost.source.workspaceId),
          ),
        )
      const lostResponse = await lost.request(owner)
      expect(lostResponse.status).toBe(409)
      expect(await lostResponse.text()).not.toContain('Ship the blue release')
    })

    it('names the decision in the Inbox list only for the assigned reviewer', async () => {
      const { proposal, summaries } = await fixture()
      expect(await summaries(owner)).toEqual([
        {
          id: proposal.id,
          claim: 'Ship the blue release',
          meetingTitle: 'Notes integration meeting',
        },
      ])
      expect(await summaries(other)).toEqual([])
    })

    it('leaves a decision out of the Inbox list when the review would refuse it', async () => {
      const changed = await fixture('revision-that-is-not-live')
      expect(await changed.summaries(owner)).toEqual([])

      const moved = await fixture()
      await testDb.db
        .update(brainWriteProposal)
        .set({ scope: { kind: 'user', userId: other.userId } })
        .where(eq(brainWriteProposal.id, moved.proposal.id))
      expect(await moved.summaries(owner)).toEqual([])

      const offline = await fixture()
      expect(
        await offline.summaries(owner, {
          ...env,
          HELIX_URL: 'http://127.0.0.1:1',
        }),
      ).toEqual([])
    })

    it('returns 503 when Helix cannot read the source', async () => {
      const { request } = await fixture()
      const response = await request(owner, undefined, {
        ...env,
        HELIX_URL: 'http://127.0.0.1:1',
      })
      expect(response.status).toBe(503)
      expect(await response.text()).not.toContain('Ship the blue release')
    })
  },
)
