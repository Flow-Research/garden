import { randomUUID } from 'node:crypto'
import * as schema from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { and, eq } from 'drizzle-orm'
import { Effect, Layer } from 'effect'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  TEST_DB_HOOK_TIMEOUT_MS,
  makeContext,
  seedWorkspace,
} from '@/routes/api/teams/-fixtures'
import { getChatDocumentAccess } from './document-access'
import {
  DocumentArtifacts,
  documentArtifactsLayer,
} from './document-artifacts-service'
import { appRequestContext } from './effect-context'

vi.mock('./chat-agents', () => ({
  applyChatThreadDocumentArtifactOperation: vi.fn(),
  readChatThreadDocumentArtifact: vi.fn(async () => ({
    ok: true,
    snapshot: { revision: 1, title: 'Plan', blocks: [], lastModified: 1 },
  })),
  subscribeChatThreadDocumentArtifact: vi.fn(),
}))

/** One private chat owned by `chatOwnerId`, holding one document. */
async function seedChatDocument(testDb: TestDb) {
  const fixture = await seedWorkspace(testDb)
  const chatOwnerId = fixture.memberId
  const coworkerId = fixture.otherId
  const threadId = randomUUID()
  const documentId = randomUUID()

  await testDb.db
    .update(schema.agent)
    .set({ hostName: `host-${fixture.activeAgentId}` })
    .where(eq(schema.agent.id, fixture.activeAgentId))
  await testDb.db.insert(schema.chatThread).values({
    id: threadId,
    workspaceId: fixture.workspaceId,
    ownerUserId: chatOwnerId,
    agentId: fixture.activeAgentId,
    runtimeKey: threadId,
    title: 'Private chat',
  })
  await testDb.db.insert(schema.document).values({
    id: documentId,
    workspaceId: fixture.workspaceId,
    ownerUserId: chatOwnerId,
    threadId,
    filename: 'plan.docx',
    fileType: 'docx',
  })

  return { ...fixture, chatOwnerId, coworkerId, documentId }
}

function contextFor(testDb: TestDb, userId: string, documentId: string) {
  return makeContext({
    testDb,
    userId,
    role: 'member',
    request: new Request(`https://garden.test/api/documents/${documentId}`),
  })
}

/** HTTP status the file routes return, or 200 when access is granted. */
async function fileRouteStatus(
  testDb: TestDb,
  userId: string,
  documentId: string,
) {
  const access = await getChatDocumentAccess(
    contextFor(testDb, userId, documentId),
    documentId,
  )
  return access instanceof Response ? access.status : 200
}

/** Error tag the live document routes fail with, or 'ok' when read succeeds. */
async function liveDocumentOutcome(
  testDb: TestDb,
  userId: string,
  documentId: string,
) {
  const layer = Layer.provide(
    documentArtifactsLayer,
    Layer.succeedContext(
      appRequestContext(contextFor(testDb, userId, documentId)),
    ),
  )
  return Effect.runPromise(
    Effect.gen(function* () {
      const artifacts = yield* DocumentArtifacts
      return yield* artifacts.get(documentId)
    }).pipe(
      Effect.provide(layer),
      Effect.match({
        onFailure: (error) => error._tag,
        onSuccess: () => 'ok',
      }),
    ),
  )
}

describe('chat document access (integration)', () => {
  let testDb: TestDb

  beforeAll(async () => {
    testDb = await startTestDb()
  }, TEST_DB_HOOK_TIMEOUT_MS)

  afterAll(async () => {
    await testDb?.cleanup()
  }, TEST_DB_HOOK_TIMEOUT_MS)

  it('lets only the chat owner open its documents, and only while still a member', async () => {
    const fixture = await seedChatDocument(testDb)
    const { chatOwnerId, coworkerId, documentId } = fixture

    const ownerWhileMember = {
      fileRoutes: await fileRouteStatus(testDb, chatOwnerId, documentId),
      liveDocument: await liveDocumentOutcome(testDb, chatOwnerId, documentId),
    }
    const coworker = {
      fileRoutes: await fileRouteStatus(testDb, coworkerId, documentId),
      liveDocument: await liveDocumentOutcome(testDb, coworkerId, documentId),
    }

    await testDb.db
      .delete(schema.member)
      .where(
        and(
          eq(schema.member.organizationId, fixture.workspaceId),
          eq(schema.member.userId, chatOwnerId),
        ),
      )
    const ownerAfterRemoval = {
      fileRoutes: await fileRouteStatus(testDb, chatOwnerId, documentId),
      liveDocument: await liveDocumentOutcome(testDb, chatOwnerId, documentId),
    }

    expect({ ownerWhileMember, coworker, ownerAfterRemoval }).toEqual({
      ownerWhileMember: { fileRoutes: 200, liveDocument: 'ok' },
      coworker: {
        fileRoutes: 404,
        liveDocument: 'DocumentArtifactNotFoundError',
      },
      ownerAfterRemoval: {
        fileRoutes: 403,
        liveDocument: 'DocumentArtifactForbiddenError',
      },
    })
  })
})
