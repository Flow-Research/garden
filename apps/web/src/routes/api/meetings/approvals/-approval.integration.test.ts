import { randomUUID } from 'node:crypto'
import { HelixError } from '@garden/brain/errors'
import type { BrainShape } from '@garden/brain/services/brain'
import { inboxItem, meetingApproval, member } from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { and, eq } from 'drizzle-orm'
import { DateTime, Effect } from 'effect'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createAppRequestContext } from '@/lib/server/context'
import type { AppEnv } from '@/lib/server/env'
import {
  documentCount,
  editedModifiedTime,
  firstModifiedTime,
  helixUrl,
  meetingStart,
  setup,
} from '@/test/meeting-notes'
import type {
  MeetingApprovalReview,
  MeetingApprovalSummary,
} from '@/lib/server/validation/meeting-approval'
import { invokeRouteHandler } from '@/test/route-handler'
import {
  authTestOrigin,
  seedWorkspaceActor,
  workspaceTestEnv,
} from '../../-agent-recovery-fixture'
import { Route as ReviewRoute } from './$id'
import { Route as ResolveRoute } from './$id/resolve'
import { Route as SummariesRoute } from './summaries'
import { bindAppEnv } from '@/lib/server/env'
import { reconcileInboxItems } from '@/lib/server/inbox-compute'
import { previewGeminiNotes } from '@/lib/server/meeting-source/gemini-notes'

/** Sign-up sends a confirmation mail; this test has no Resend key. */
vi.mock('@/lib/server/email/verification', () => ({
  sendAccountVerificationEmail: vi.fn(async () => undefined),
}))

type Actor = Awaited<ReturnType<typeof seedWorkspaceActor>>
const modifiedTime = new Date(firstModifiedTime).toISOString()

describe.skipIf(process.env.GARDEN_ITEST_HELIX !== '1')(
  'Meeting review endpoints with signed sessions, Postgres and Helix',
  () => {
    let db: TestDb
    let env: AppEnv
    let owner: Actor
    let admin: Actor
    let guest: Actor
    let organizer: Actor
    let second: Actor

    beforeAll(async () => {
      db = await startTestDb()
      env = { ...workspaceTestEnv(db.databaseUrl), HELIX_URL: helixUrl }
      owner = await seedWorkspaceActor(db.db, env, 'owner')
      admin = await seedWorkspaceActor(db.db, env, 'admin')
      guest = await seedWorkspaceActor(db.db, env, 'member')
      organizer = await seedWorkspaceActor(db.db, env, 'member')
      second = await seedWorkspaceActor(db.db, env, 'member')
    })

    afterAll(async () => db?.cleanup())

    async function fixture({
      sharedFile = false,
      syncing = false,
      requestSharing = true,
      twoOrganizers = false,
      limited = false,
      guestLead = false,
      external = false,
    } = {}) {
      const source = await setup(db.db, {
        ada: organizer.userId,
        tunde: second.userId,
      })
      const { workspaceId, ada, fileId } = source
      await db.db.insert(member).values([
        { organizationId: workspaceId, userId: owner.userId, role: 'owner' },
        { organizationId: workspaceId, userId: admin.userId, role: 'admin' },
        { organizationId: workspaceId, userId: guest.userId, role: 'member' },
      ])
      const lead = guestLead ? source.tunde.id : ada.id
      await source.write(
        lead,
        source.event(
          lead,
          external ? { organizer: { email: 'external@example.test' } } : {},
        ),
      )
      if (twoOrganizers) {
        await source.write(
          source.tunde.id,
          source.event(source.tunde.id, {
            iCalUID: randomUUID(),
            summary: 'Second meeting',
            ...(limited && {
              attendees: [{ email: source.tunde.email, self: true }],
            }),
            organizer: { email: source.tunde.email, self: true },
          }),
        )
      }
      if (sharedFile) {
        await source.write(
          ada.id,
          source.event(ada.id, {
            iCalUID: randomUUID(),
            summary: 'Second meeting',
          }),
        )
      }
      // Calendar reserves an attachment before its Meeting write, so a
      // checkpoint can list a Meeting that does not exist yet.
      const syncingEvent = source.event(ada.id, {
        iCalUID: randomUUID(),
        summary: 'Syncing meeting',
      })
      if (syncing) {
        const failing: BrainShape = {
          ...source.brain,
          addItem: (item, options) =>
            item.type === 'meeting'
              ? Effect.fail(
                  new HelixError({
                    message: 'Injected Meeting write failure',
                    status: 503,
                  }),
                )
              : source.brain.addItem(item, options),
        }
        await expect(
          source.write(ada.id, syncingEvent, failing),
        ).rejects.toThrow()
      }
      await source.save()
      const rows = () =>
        db.db
          .select()
          .from(meetingApproval)
          .where(
            and(
              eq(meetingApproval.workspaceId, workspaceId),
              eq(meetingApproval.fileId, fileId),
            ),
          )
      const requests = await rows()
      expect(requests).toHaveLength(1)
      const [row] = requests
      if (!row) throw new Error('Expected a meeting approval')
      expect(row).toMatchObject({
        status: 'pending',
        requestedAt: null,
        submittedByMemberId: null,
        modifiedTime,
      })
      const invoke = async (
        actor: Actor | null,
        body?: unknown,
        workspace: string = workspaceId,
        bindings = env,
        approvalId = row.id,
      ) => {
        const method = body === undefined ? 'GET' : 'POST'
        const path = `/api/meetings/approvals/${approvalId}${method === 'POST' ? '/resolve' : ''}`
        const request = new Request(`${authTestOrigin}${path}`, {
          method,
          headers: {
            cookie: actor?.cookie ?? '',
            'X-Workspace-ID': workspace,
            origin: authTestOrigin,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        })
        const context = createAppRequestContext(bindings, request)
        return invokeRouteHandler(
          method === 'POST' ? ResolveRoute : ReviewRoute,
          method,
          {
            context,
            request,
            params: { id: approvalId },
          },
        ).finally(() => context.close())
      }
      const titles = async (actor: Actor, bindings = env) => {
        const request = new Request(
          `${authTestOrigin}/api/meetings/approvals/summaries`,
          {
            headers: {
              cookie: actor.cookie,
              'X-Workspace-ID': workspaceId,
              origin: authTestOrigin,
            },
          },
        )
        const context = createAppRequestContext(bindings, request)
        const response = await invokeRouteHandler(SummariesRoute, 'GET', {
          context,
          request,
          params: {},
        }).finally(() => context.close())
        expect(response.status).toBe(200)
        return (await response.json()) as MeetingApprovalSummary[]
      }
      const snapshots = () => documentCount(workspaceId, `${fileId}#approved`)
      const meetingKeys = syncing ? [source.key] : row.meetingKeys
      const request = { action: 'request', modifiedTime, meetingKeys }
      if (requestSharing) {
        const consent = await invoke(organizer, request)
        expect(consent.status).toBe(200)
        expect(await consent.json()).toEqual({ status: 'pending' })
      }
      const approve = { action: 'approve', modifiedTime, meetingKeys }
      const reject = { action: 'reject', modifiedTime, meetingKeys }
      return {
        source,
        row,
        rows,
        invoke,
        snapshots,
        approve,
        request,
        reject,
        syncingEvent,
        titles,
      }
    }

    it('keeps notes private until an eligible guest submits that exact version', async () => {
      const { invoke, request, approve, rows, source } = await fixture({
        requestSharing: false,
        guestLead: true,
      })
      for (const actor of [owner, admin, guest]) {
        for (const action of [undefined, request, approve])
          expect((await invoke(actor, action)).status).toBe(404)
      }
      expect(await (await invoke(second)).json()).toMatchObject({
        stage: 'attendee',
      })
      expect((await invoke(second, approve)).status).toBe(409)
      expect((await invoke(second, request)).status).toBe(200)
      expect((await invoke(admin, request)).status).toBe(409)
      expect((await invoke(admin)).status).toBe(200)
      expect((await invoke(admin, approve)).status).toBe(200)
      await source.save({
        modifiedTime: editedModifiedTime,
        text: 'Private edit',
      })
      const fresh = (await rows()).find((r) => r.status === 'pending')
      if (!fresh) throw new Error('Expected a fresh request')
      const edit = { ...request, modifiedTime: fresh.modifiedTime }
      const review = (actor: Actor, body?: unknown) =>
        invoke(actor, body, source.workspaceId, env, fresh.id)
      expect((await review(admin)).status).toBe(404)
      expect((await review(admin, { ...edit, action: 'approve' })).status).toBe(
        404,
      )
      expect((await review(second, edit)).status).toBe(200)
      expect(await (await review(admin)).json()).toMatchObject({
        body: 'Private edit',
      })
    })

    it('allows attending admins to review and approve directly', async () => {
      const { invoke, approve, source, snapshots } = await fixture({
        requestSharing: false,
      })
      await db.db
        .update(member)
        .set({ role: 'admin' })
        .where(
          and(
            eq(member.organizationId, source.workspaceId),
            eq(member.userId, second.userId),
          ),
        )
      expect(await (await invoke(second)).json()).toMatchObject({
        stage: 'admin',
      })
      expect((await invoke(owner)).status).toBe(404)
      expect(await (await invoke(second, approve)).json()).toEqual({
        status: 'approved',
      })
      expect(await snapshots()).toBe(1)
    })

    it('requires attendance across every attachment even for an owner or admin', async () => {
      const { invoke, request, source, approve } = await fixture({
        requestSharing: false,
        twoOrganizers: true,
        limited: true,
      })
      expect((await invoke(organizer, request)).status).toBe(404)
      await db.db
        .update(member)
        .set({ role: 'owner' })
        .where(
          and(
            eq(member.organizationId, source.workspaceId),
            eq(member.userId, organizer.userId),
          ),
        )
      expect((await invoke(organizer)).status).toBe(404)
      expect((await invoke(organizer, approve)).status).toBe(404)
      expect((await invoke(second, request)).status).toBe(200)
      expect((await invoke(organizer)).status).toBe(200)
    })

    it('lets an attendee keep the version private', async () => {
      const { invoke, request, rows, source } = await fixture({
        requestSharing: false,
        twoOrganizers: true,
      })
      expect(
        await (
          await invoke(second, { ...request, action: 'keep_private' })
        ).json(),
      ).toEqual({ status: 'kept_private' })
      await source.save()
      expect(await rows()).toMatchObject([
        { status: 'kept_private', requestedAt: null, decidedBy: second.userId },
      ])
      expect((await invoke(owner)).status).toBe(404)
    })

    it('accepts only one simultaneous submission, including for externally organized meetings', async () => {
      const { invoke, request } = await fixture({
        requestSharing: false,
        external: true,
      })
      const results = await Promise.all([
        invoke(second, request),
        invoke(organizer, request),
      ])
      expect(results.filter((r) => r.status === 200)).toHaveLength(1)
      expect((await invoke(owner)).status).toBe(200)
    })

    it('withdraws review access when the submitter loses attendance', async () => {
      const { invoke, request, source } = await fixture({
        requestSharing: false,
      })
      expect((await invoke(second, request)).status).toBe(200)
      await source.write(source.ada.id, source.decline(source.ada.id))
      expect((await invoke(owner)).status).toBe(404)
      expect((await invoke(organizer, request)).status).toBe(200)
      expect((await invoke(owner)).status).toBe(200)
    })

    it('revokes a pending review when the submitter leaves, even if they rejoin', async () => {
      const { invoke, approve, source, snapshots } = await fixture()
      const organizationId = source.workspaceId
      await db.db
        .delete(member)
        .where(
          and(
            eq(member.organizationId, organizationId),
            eq(member.userId, organizer.userId),
          ),
        )
      expect((await invoke(owner)).status).toBe(404)
      await db.db
        .insert(member)
        .values({ organizationId, userId: organizer.userId })
      expect((await invoke(admin, approve)).status).toBe(404)
      expect(await snapshots()).toBe(0)
    })

    it('names cards for the people who may review them, and nobody else', async () => {
      const before = await fixture({ requestSharing: false })
      expect(await before.titles(organizer)).toEqual([
        {
          id: before.row.id,
          title: 'Notes integration meeting',
          occurredAt: new Date(meetingStart).toISOString(),
          people: 2,
          moreMeetings: 0,
        },
      ])
      expect(await before.titles(owner)).toEqual([])
      expect(await before.titles(guest)).toEqual([])
      // The stored card holds the meeting date, never its title.
      bindAppEnv(env)
      const cards = await reconcileInboxItems({
        workspaceId: before.source.workspaceId,
        userId: organizer.userId,
      })
      expect(
        cards.find((card) => card.type === 'meeting_approval'),
      ).toMatchObject({
        title: 'Share meeting notes',
        details: {
          approval_id: before.row.id,
          meeting_at: new Date(meetingStart).toISOString(),
        },
      })
      expect(JSON.stringify(cards)).not.toContain('Notes integration meeting')

      const after = await fixture()
      for (const reviewer of [owner, admin])
        expect(await after.titles(reviewer)).toMatchObject([
          { id: after.row.id, title: 'Notes integration meeting', people: 2 },
        ])
      expect(await after.titles(guest)).toEqual([])
    })

    it('hides the title once the reviewed notes version is no longer live', async () => {
      const { row, titles } = await fixture()
      await db.db
        .update(meetingApproval)
        .set({ contentHash: 'replaced-version' })
        .where(eq(meetingApproval.id, row.id))
      expect(await titles(owner)).toEqual([])
    })

    it('returns no titles when the Brain cannot be read', async () => {
      const { titles } = await fixture()
      expect(await titles(owner, { ...env, HELIX_URL: '' })).toEqual([])
    })

    it('exposes Brain content only for a pending request in a workspace the reviewer administers', async () => {
      const { source, invoke, row, approve } = await fixture({
        sharedFile: true,
      })
      const live = await source.document()
      if (!live) throw new Error('Expected live notes')
      for (const reviewer of [owner, admin]) {
        expect(await source.read(live.id, reviewer.userId)).toBeNull()
        const response = await invoke(reviewer)
        expect(response.status).toBe(200)
        expect(response.headers.get('cache-control')).toContain('no-store')
        const review: MeetingApprovalReview = await response.json()
        expect(review).toEqual({
          stage: 'admin',
          label: live.label,
          body: live.body,
          modifiedTime,
          syncing: 0,
          preview: previewGeminiNotes(live.body ?? ''),
          meetings: expect.arrayContaining(
            ['Notes integration meeting', 'Second meeting'].map((title) => ({
              key: expect.any(String),
              title,
              occurredAt: new Date(meetingStart).toISOString(),
              people: expect.objectContaining({ count: expect.any(Number) }),
            })),
          ),
        })
        expect(review.meetings.map((meeting) => meeting.key).sort()).toEqual(
          [...row.meetingKeys].sort(),
        )
      }
      for (const request of [undefined, approve]) {
        expect((await invoke(null, request)).status).toBe(401)
        expect((await invoke(guest, request)).status).toBe(404)
        expect((await invoke(owner, request, owner.workspaceId)).status).toBe(
          404,
        )
      }
      expect(
        (await invoke(admin, { action: 'approve', modifiedTime })).status,
      ).toBe(400)
      expect(
        (await invoke(admin, { ...approve, meetingKeys: ['gcal:other'] }))
          .status,
      ).toBe(409)
      expect(
        (await invoke(admin, { ...approve, modifiedTime: editedModifiedTime }))
          .status,
      ).toBe(409)
      await source.save({ modifiedTime: editedModifiedTime })
      expect((await invoke(owner)).status).toBe(409)
      expect((await invoke(admin, approve)).status).toBe(409)
    })

    it.each([
      { body: 'Edited' },
      { label: 'Private - Notes by Gemini' },
      { occurredAt: DateTime.makeUnsafe(editedModifiedTime) },
    ])(
      'refuses a review and decision when the live Document changes (%j)',
      async (change) => {
        const { invoke, source, rows, snapshots, approve, reject } =
          await fixture()
        const live = await source.document()
        if (!live) throw new Error('Expected live notes')
        await Effect.runPromise(
          source.brain.addItem(
            {
              ...live,
              ...change,
            },
            { ifRevision: live.revision ?? '' },
          ),
        )
        const response = await invoke(admin)
        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({
          error: expect.stringMatching(/reload/i),
        })
        for (const decision of [approve, reject])
          expect((await invoke(owner, decision)).status).toBe(409)
        expect(await rows()).toMatchObject([
          { status: 'pending', decidedBy: null, decidedAt: null },
        ])
        expect(await snapshots()).toBe(0)
      },
    )

    it('rejects once, archives all recipients, and leaves unchanged notes private', async () => {
      const { row, source, invoke, rows, snapshots, approve, reject } =
        await fixture()
      const itemKey = `meeting_approval:${row.id}`
      await db.db.insert(inboxItem).values(
        [owner, admin].map(({ userId }) => ({
          id: randomUUID(),
          workspaceId: source.workspaceId,
          recipientType: 'member',
          recipientId: userId,
          itemKey,
          type: 'meeting_approval',
          title: 'Share meeting notes',
          activityAt: new Date(),
        })),
      )
      const response = await invoke(admin, reject)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ status: 'rejected' })
      const cards = await db.db
        .select()
        .from(inboxItem)
        .where(eq(inboxItem.itemKey, itemKey))
      expect(cards.map((card) => card.archived && card.read)).toEqual([
        true,
        true,
      ])
      expect((await invoke(owner)).status).toBe(409)
      expect((await invoke(owner, approve)).status).toBe(409)
      await source.save()
      expect(await rows()).toMatchObject([
        { status: 'rejected', decidedBy: admin.userId, publishedAt: null },
      ])
      expect(await snapshots()).toBe(0)
      expect((await source.meeting())?.scope?.kind).toBe('members')
    })

    it('claims one decision and publishes exactly one snapshot for concurrent approvals', async () => {
      const { invoke, rows, snapshots, source, approve } = await fixture()
      const responses = await Promise.all([
        invoke(owner, approve),
        invoke(admin, approve),
      ])
      expect(responses.map((response) => response.status).sort()).toEqual([
        200, 409,
      ])
      for (const response of responses)
        expect(await response.json()).toMatchObject({ status: 'approved' })
      const decisions = await rows()
      expect(decisions).toHaveLength(1)
      expect(decisions[0]).toMatchObject({
        status: 'approved',
        decidedAt: expect.any(Date),
        publishedAt: expect.any(Date),
      })
      expect([owner.userId, admin.userId]).toContain(decisions[0]?.decidedBy)
      expect(await snapshots()).toBe(1)
      expect((await source.meeting())?.scope?.kind).toBe('org')
      expect((await invoke(admin)).status).toBe(409)
    })

    it('shares only the Meetings a review showed while another is still syncing', async () => {
      const { source, invoke, row, rows, approve, syncingEvent } =
        await fixture({ syncing: true })
      const syncingKey = `gcal:${syncingEvent.iCalUID}`
      expect([...row.meetingKeys].sort()).toEqual(
        [source.key, syncingKey].sort(),
      )
      const review = await invoke(admin)
      expect(review.status).toBe(200)
      expect(await review.json()).toMatchObject({
        syncing: 0,
        meetings: [{ key: source.key, title: 'Notes integration meeting' }],
      })
      const response = await invoke(admin, {
        ...approve,
        meetingKeys: [source.key],
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ status: 'approved' })
      expect(await rows()).toMatchObject([
        {
          status: 'approved',
          meetingKeys: [source.key],
          publishedAt: expect.any(Date),
        },
      ])
      expect((await source.meeting())?.scope?.kind).toBe('org')

      await source.write(source.ada.id, syncingEvent)
      expect((await source.meeting(syncingKey))?.scope?.kind).toBe('members')
      const pending = (await rows()).filter(
        (request) => request.status === 'pending',
      )
      expect(pending.map((request) => [...request.meetingKeys].sort())).toEqual(
        [[source.key, syncingKey].sort()],
      )
    })

    it('refuses a decision that leaves out a Meeting which landed after the review', async () => {
      const { source, invoke, rows, request, syncingEvent } = await fixture({
        syncing: true,
        requestSharing: false,
      })
      expect(await (await invoke(organizer)).json()).toMatchObject({
        syncing: 1,
      })
      await source.write(source.ada.id, syncingEvent)
      const response = await invoke(organizer, {
        ...request,
        meetingKeys: [source.key],
      })
      expect(response.status).toBe(409)
      expect(await rows()).toMatchObject([
        { status: 'pending', decidedBy: null },
      ])
      expect(await (await invoke(organizer)).json()).toMatchObject({
        syncing: 0,
      })
    })

    it('leaves the review pending when Brain cannot verify the content', async () => {
      const { source, invoke, rows, snapshots, approve } = await fixture()
      const response = await invoke(owner, approve, source.workspaceId, {
        ...env,
        HELIX_URL: undefined,
      })
      expect(response.status).toBe(503)
      expect(await rows()).toMatchObject([
        { status: 'pending', decidedBy: null, publishedAt: null },
      ])
      expect(await snapshots()).toBe(0)
      expect((await invoke(admin)).status).toBe(200)
    })
  },
)
