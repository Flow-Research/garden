import { randomUUID } from 'node:crypto'
import { HelixError } from '@garden/brain/errors'
import type { BrainShape } from '@garden/brain/services/brain'
import { inboxItem, meetingApproval, member } from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { and, eq } from 'drizzle-orm'
import { DateTime, Effect } from 'effect'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createAppRequestContext } from '@/lib/server/context'
import type { AppEnv } from '@/lib/server/env'
import {
  documentCount,
  editedModifiedTime,
  firstModifiedTime,
  helixUrl,
  setup,
} from '@/test/meeting-notes'
import type { MeetingApprovalReview } from '@/lib/server/validation/meeting-approval'
import { invokeRouteHandler } from '@/test/route-handler'
import {
  authTestOrigin,
  seedWorkspaceActor,
  workspaceTestEnv,
} from '../../-agent-recovery-fixture'
import { Route as ReviewRoute } from './$id'
import { Route as ResolveRoute } from './$id/resolve'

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
        status: 'awaiting_organizer',
        requestedAt: null,
        consentedMemberIds: [],
        modifiedTime,
      })
      const invoke = async (
        actor: Actor | null,
        body?: unknown,
        workspace: string = workspaceId,
        bindings = env,
      ) => {
        const method = body === undefined ? 'GET' : 'POST'
        const path = `/api/meetings/approvals/${row.id}${method === 'POST' ? '/resolve' : ''}`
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
            params: { id: row.id },
          },
        ).finally(() => context.close())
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
      }
    }

    it('keeps a guest-synced 1:1 private until the actual organizer requests sharing', async () => {
      const { invoke, request, approve, rows, source } = await fixture({
        requestSharing: false,
        guestLead: true,
      })
      expect(await source.row()).toMatchObject({
        leadUserId: second.userId,
        organizerUserId: organizer.userId,
      })
      for (const actor of [owner, admin, guest, second]) {
        for (const action of [undefined, request, approve])
          expect((await invoke(actor, action)).status).toBe(404)
      }
      expect(await (await invoke(organizer)).json()).toMatchObject({
        stage: 'organizer',
        organizerCount: 1,
      })
      expect((await invoke(organizer, approve)).status).toBe(409)
      expect(await (await invoke(organizer, request)).json()).toEqual({
        status: 'pending',
      })
      expect(await rows()).toMatchObject([
        { requestedAt: expect.any(Date), decidedAt: null, publishedAt: null },
      ])
      expect((await invoke(admin, request)).status).toBe(409)
      expect((await invoke(admin)).status).toBe(200)
    })

    it('invalidates consent on an organizer transfer even if the text is unchanged', async () => {
      const { invoke, approve, source, rows } = await fixture()
      await source.write(
        source.ada.id,
        source.event(source.ada.id, {
          organizer: { email: source.tunde.email },
        }),
      )
      expect((await source.row()).organizerUserId).toBe(second.userId)
      expect((await invoke(admin, approve)).status).toBe(404)
      const fresh = (await rows()).find(
        (row) => row.status === 'awaiting_organizer',
      )
      expect(fresh).toMatchObject({
        modifiedTime,
        requestedAt: null,
        consentedMemberIds: [],
      })
      expect(fresh?.organizerMemberIds).toHaveLength(1)
    })

    it('requires a separate approval when the organizer is also an admin', async () => {
      const { invoke, request, approve, source, snapshots } = await fixture({
        requestSharing: false,
      })
      await db.db
        .update(member)
        .set({ role: 'admin' })
        .where(
          and(
            eq(member.organizationId, source.workspaceId),
            eq(member.userId, organizer.userId),
          ),
        )
      expect((await invoke(organizer, approve)).status).toBe(409)
      expect(await (await invoke(organizer, request)).json()).toEqual({
        status: 'pending',
      })
      expect(await snapshots()).toBe(0)
      expect(await (await invoke(organizer)).json()).toMatchObject({
        stage: 'admin',
      })
      expect(await (await invoke(organizer, approve)).json()).toEqual({
        status: 'approved',
      })
    })

    it('requires every organizer once and lets any one keep the version private', async () => {
      const { invoke, request, rows, source, snapshots } = await fixture({
        requestSharing: false,
        twoOrganizers: true,
      })
      expect(await (await invoke(organizer)).json()).toMatchObject({
        organizerCount: 2,
      })
      expect(await (await invoke(organizer, request)).json()).toEqual({
        status: 'awaiting_organizer',
      })
      expect((await invoke(organizer, request)).status).toBe(404)
      expect((await invoke(admin)).status).toBe(404)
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
      expect(await snapshots()).toBe(0)
    })

    it('serializes simultaneous consents and requires new consent after an edit', async () => {
      const { invoke, request, rows, source } = await fixture({
        requestSharing: false,
        twoOrganizers: true,
      })
      const results = await Promise.all([
        invoke(organizer, request),
        invoke(second, request),
      ])
      const decisions = await Promise.all(
        results.map(
          (response) => response.json() as Promise<{ status: string }>,
        ),
      )
      expect(decisions.map(({ status }) => status).sort()).toEqual([
        'awaiting_organizer',
        'pending',
      ])
      expect(await (await invoke(owner)).json()).toMatchObject({
        stage: 'admin',
        organizerCount: 2,
      })
      await source.save({
        modifiedTime: editedModifiedTime,
        text: 'New private edit',
      })
      expect((await invoke(owner)).status).toBe(409)
      expect(
        (await rows()).find((row) => row.modifiedTime !== modifiedTime),
      ).toMatchObject({
        status: 'awaiting_organizer',
        consentedMemberIds: [],
        requestedAt: null,
      })
    })

    it.each([false, true])(
      'blocks an external organizer’s file even when an internal organizer also uses it (shared: %s)',
      async (twoOrganizers) => {
        const { invoke, request, row } = await fixture({
          twoOrganizers,
          external: true,
          requestSharing: false,
        })
        expect(row.organizerMemberIds).toEqual([])
        for (const actor of [owner, admin, organizer, second]) {
          expect((await invoke(actor)).status).toBe(404)
          expect((await invoke(actor, request)).status).toBe(404)
        }
      },
    )

    it('revokes a pending review when one organizer leaves, even if they rejoin', async () => {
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
          organizerCount: 1,
          label: live.label,
          body: live.body,
          modifiedTime,
          syncing: 0,
          meetings: expect.arrayContaining(
            ['Notes integration meeting', 'Second meeting'].map((title) => ({
              key: expect.any(String),
              title,
              occurredAt: '2026-12-01T14:00:00.000Z',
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
          title: 'Meeting notes ready to share',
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
        (request) => request.status === 'awaiting_organizer',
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
        { status: 'awaiting_organizer', decidedBy: null },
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
