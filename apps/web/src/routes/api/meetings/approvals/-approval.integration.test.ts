import { randomUUID } from 'node:crypto'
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
const approve = { action: 'approve', modifiedTime }
const reject = { action: 'reject', modifiedTime }

describe.skipIf(process.env.GARDEN_ITEST_HELIX !== '1')(
  'Meeting review endpoints with signed sessions, Postgres and Helix',
  () => {
    let db: TestDb
    let env: AppEnv
    let owner: Actor
    let admin: Actor
    let guest: Actor

    beforeAll(async () => {
      db = await startTestDb()
      env = { ...workspaceTestEnv(db.databaseUrl), HELIX_URL: helixUrl }
      owner = await seedWorkspaceActor(db.db, env, 'owner')
      admin = await seedWorkspaceActor(db.db, env, 'admin')
      guest = await seedWorkspaceActor(db.db, env, 'member')
    })

    afterAll(async () => db?.cleanup())

    async function fixture({ sharedFile = false } = {}) {
      const source = await setup(db.db)
      const { workspaceId, ada, fileId } = source
      await db.db.insert(member).values([
        { organizationId: workspaceId, userId: owner.userId, role: 'owner' },
        { organizationId: workspaceId, userId: admin.userId, role: 'admin' },
        { organizationId: workspaceId, userId: guest.userId, role: 'member' },
      ])
      await source.write(ada.id)
      if (sharedFile) {
        await source.write(
          ada.id,
          source.event(ada.id, {
            iCalUID: randomUUID(),
            summary: 'Second meeting',
          }),
        )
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
      expect(row).toMatchObject({ status: 'pending', modifiedTime })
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
      return { source, row, rows, invoke, snapshots }
    }

    it('exposes Brain content only for a pending request in a workspace the reviewer administers', async () => {
      const { source, invoke } = await fixture({ sharedFile: true })
      const live = await source.document()
      if (!live) throw new Error('Expected live notes')
      for (const reviewer of [owner, admin]) {
        expect(await source.read(live.id, reviewer.userId)).toBeNull()
        const response = await invoke(reviewer)
        expect(response.status).toBe(200)
        expect(response.headers.get('cache-control')).toContain('no-store')
        const review = await response.json()
        expect(review).toEqual({
          body: live.body,
          modifiedTime,
          meetings: expect.arrayContaining(
            ['Notes integration meeting', 'Second meeting'].map((title) => ({
              title,
              occurredAt: '2026-12-01T14:00:00.000Z',
            })),
          ),
        })
      }
      for (const request of [undefined, approve]) {
        expect((await invoke(null, request)).status).toBe(401)
        expect((await invoke(guest, request)).status).toBe(404)
        expect((await invoke(owner, request, owner.workspaceId)).status).toBe(
          404,
        )
      }
      expect((await invoke(admin, { action: 'approve' })).status).toBe(400)
      expect(
        (await invoke(admin, { ...approve, modifiedTime: editedModifiedTime }))
          .status,
      ).toBe(409)
      await source.save({ modifiedTime: editedModifiedTime })
      expect((await invoke(owner)).status).toBe(409)
      expect((await invoke(admin, approve)).status).toBe(409)
    })

    it('rejects access when the live Document moved ahead of its pending checkpoint', async () => {
      const { invoke, source, rows, snapshots } = await fixture()
      const live = await source.document()
      if (!live) throw new Error('Expected live notes')
      await Effect.runPromise(
        source.brain.addItem(
          {
            ...live,
            body: 'Edited',
            occurredAt: DateTime.makeUnsafe(editedModifiedTime),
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
    })

    it('rejects once, archives all recipients, and leaves unchanged notes private', async () => {
      const { row, source, invoke, rows, snapshots } = await fixture()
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
      const { invoke, rows, snapshots, source } = await fixture()
      const responses = await Promise.all([
        invoke(owner, approve),
        invoke(admin, approve),
      ])
      expect(responses.some((response) => response.ok)).toBe(true)
      for (const response of responses) {
        expect([200, 409]).toContain(response.status)
        expect(await response.json()).toMatchObject({ status: 'approved' })
      }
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

    it('reports an accepted decision as retryable when Brain is unavailable', async () => {
      const { source, invoke, rows, snapshots } = await fixture()
      const response = await invoke(owner, approve, source.workspaceId, {
        ...env,
        HELIX_URL: undefined,
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        status: 'approved',
        deferred: true,
      })
      expect(await rows()).toMatchObject([
        { status: 'approved', decidedBy: owner.userId, publishedAt: null },
      ])
      expect(await snapshots()).toBe(0)
      expect((await invoke(admin)).status).toBe(409)
    })
  },
)
