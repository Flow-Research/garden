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
import { getChatDocumentAccess } from './documents/access'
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

/**
 * One private chat owned by `chatOwnerId`, holding one document. By default the
 * document row names the chat owner and the chat's workspace; `document`
 * overrides let a test seed rows where those disagree.
 */
async function seedChatDocument(
  testDb: TestDb,
  document: {
    ownerUserId?: (ids: { chatOwnerId: string; coworkerId: string }) => string
    workspaceId?: string
  } = {},
) {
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
    workspaceId: document.workspaceId ?? fixture.workspaceId,
    ownerUserId:
      document.ownerUserId?.({ chatOwnerId, coworkerId }) ?? chatOwnerId,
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

  it('decides by the chat owner, not by the owner recorded on the document', async () => {
    const fixture = await seedChatDocument(testDb, {
      ownerUserId: ({ coworkerId }) => coworkerId,
    })
    const { chatOwnerId, coworkerId, documentId } = fixture

    const recordedOwner = {
      fileRoutes: await fileRouteStatus(testDb, coworkerId, documentId),
      liveDocument: await liveDocumentOutcome(testDb, coworkerId, documentId),
    }
    const chatOwner = {
      fileRoutes: await fileRouteStatus(testDb, chatOwnerId, documentId),
      liveDocument: await liveDocumentOutcome(testDb, chatOwnerId, documentId),
    }

    expect({ recordedOwner, chatOwner }).toEqual({
      recordedOwner: {
        fileRoutes: 404,
        liveDocument: 'DocumentArtifactNotFoundError',
      },
      chatOwner: { fileRoutes: 200, liveDocument: 'ok' },
    })
  })

  it('refuses a document recorded under a workspace other than its chat', async () => {
    const otherWorkspace = await seedWorkspace(testDb)
    const fixture = await seedChatDocument(testDb, {
      workspaceId: otherWorkspace.workspaceId,
    })
    // The chat owner belongs to the document's workspace but has left the
    // chat's workspace, so only the document's workspace_id would let them in.
    await testDb.db.insert(schema.member).values({
      organizationId: otherWorkspace.workspaceId,
      userId: fixture.chatOwnerId,
      role: 'member',
    })
    await testDb.db
      .delete(schema.member)
      .where(
        and(
          eq(schema.member.organizationId, fixture.workspaceId),
          eq(schema.member.userId, fixture.chatOwnerId),
        ),
      )

    expect({
      fileRoutes: await fileRouteStatus(
        testDb,
        fixture.chatOwnerId,
        fixture.documentId,
      ),
      liveDocument: await liveDocumentOutcome(
        testDb,
        fixture.chatOwnerId,
        fixture.documentId,
      ),
    }).toEqual({
      fileRoutes: 404,
      liveDocument: 'DocumentArtifactNotFoundError',
    })
  })
})
