import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import {
  TEST_DB_HOOK_TIMEOUT_MS,
  handlerFor,
  invocation,
  jsonRequest,
  makeContext,
  seedTeamRow,
  seedWorkspace,
} from '../../../teams/-fixtures'
import { Route as ResolveRoute } from '../../../permission-requests/$id/resolve'
import { Route as ToolApprovalRoute } from './tool-approval'

describe('Chat approval of a call held by two Teams (integration)', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
  }, TEST_DB_HOOK_TIMEOUT_MS)

  afterAll(async () => {
    await testDb?.cleanup()
  })

  /** One chat call with a pending request for each of two Teams. */
  async function seed() {
    const fixture = await seedWorkspace(testDb)
    const {
      workspaceId,
      memberId: chatOwnerId,
      otherId: otherOwnerId,
    } = fixture
    await testDb.db
      .update(schema.agent)
      .set({ hostName: `host-${workspaceId}` })
      .where(eq(schema.agent.id, fixture.activeAgentId))
    const threadId = randomUUID()
    await testDb.db.insert(schema.chatThread).values({
      id: threadId,
      workspaceId,
      ownerUserId: chatOwnerId,
      agentId: fixture.activeAgentId,
      runtimeKey: threadId,
      title: 'Approval chat',
    })
    const toolCallId = `call-${randomUUID()}`
    const requestFor = async (name: string, ownerUserId: string) => {
      const teamId = await seedTeamRow(testDb, {
        workspaceId,
        name,
        ownerUserId,
      })
      const capabilityId = randomUUID()
      await testDb.db.insert(schema.capability).values({
        id: capabilityId,
        connectorType: 'github',
        name: `chat_probe_${capabilityId}`,
        riskClass: 'write',
      })
      const requestId = randomUUID()
      await testDb.db.insert(schema.permissionRequest).values({
        id: requestId,
        agentId: fixture.activeAgentId,
        kind: 'connector_write',
        capabilityId,
        teamId,
        argsJson: { code: 'mixed call' },
        toolCallId,
        status: 'pending',
      })
      return requestId
    }
    await requestFor('Technical', chatOwnerId)
    const otherRequestId = await requestFor('Finance', otherOwnerId)

    const post = (
      route: unknown,
      url: string,
      id: string,
      userId: string,
      body: unknown,
    ) => {
      const request = jsonRequest(url, workspaceId, 'POST', body)
      return handlerFor(
        route,
        'POST',
      )(
        invocation(
          makeContext({ testDb, userId, role: 'member', request }),
          request,
          { id },
          url,
        ),
      )
    }
    return {
      chatOwnerId,
      otherOwnerId,
      toolCallId,
      approveInChat: (userId: string) =>
        post(
          ToolApprovalRoute,
          `https://garden.test/api/chat/threads/${threadId}/tool-approval`,
          threadId,
          userId,
          { approved: true, toolCallId },
        ),
      approveInInbox: () =>
        post(
          ResolveRoute,
          `https://garden.test/api/permission-requests/${otherRequestId}/resolve`,
          otherRequestId,
          otherOwnerId,
          { approved: true },
        ),
    }
  }

  it('returns the stored decision after another Team settled the call', async () => {
    const seeded = await seed()

    const first = await seeded.approveInChat(seeded.chatOwnerId)
    expect(await first.json()).toMatchObject({
      toolCallIds: [],
      pendingToolCallIds: [seeded.toolCallId],
    })
    // Their own request is decided, so they cannot decide the other Team's.
    expect((await seeded.approveInChat(seeded.chatOwnerId)).status).toBe(403)

    expect((await seeded.approveInInbox()).status).toBe(200)
    const retry = await seeded.approveInChat(seeded.chatOwnerId)
    expect(retry.status).toBe(200)
    expect(await retry.json()).toMatchObject({
      settledToolCalls: [{ approved: true, toolCallId: seeded.toolCallId }],
      expiredToolCallIds: [],
    })
  })

  it('hides the decision from anyone who does not own the chat', async () => {
    const seeded = await seed()
    await seeded.approveInChat(seeded.chatOwnerId)
    await seeded.approveInInbox()
    expect((await seeded.approveInChat(seeded.otherOwnerId)).status).toBe(404)
  })
})
