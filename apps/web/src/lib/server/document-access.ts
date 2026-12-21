import { and, eq } from 'drizzle-orm'
import { Result, TaggedError } from 'better-result'
import { schema } from '@/lib/server/db'
import type { AppRequestContext } from '@/lib/server/context'
import {
  forbidden,
  notFound,
  requireSession,
  unauthorized,
} from '@/lib/server/control-plane'

class DocumentAccessError extends TaggedError('DocumentAccessError')<{
  message: string
}>() {}

export async function getChatDocumentAccess(
  appContext: AppRequestContext,
  documentId: string,
) {
  const session = await requireSession(appContext)
  if (!session) return unauthorized()

  const db = await appContext.db()
  const rowResult = await Result.tryPromise({
    try: async () => {
      const [row] = await db
        .select({
          filename: schema.document.filename,
          fileType: schema.document.fileType,
          hostName: schema.agent.hostName,
          threadId: schema.document.threadId,
          threadOwnerUserId: schema.chatThread.ownerUserId,
          workspaceId: schema.document.workspaceId,
        })
        .from(schema.document)
        // Match the workspace on every join, as the live document API does, so
        // a document recorded under another workspace never passes the
        // membership check below.
        .innerJoin(
          schema.chatThread,
          and(
            eq(schema.document.threadId, schema.chatThread.id),
            eq(schema.document.workspaceId, schema.chatThread.workspaceId),
          ),
        )
        .innerJoin(
          schema.agent,
          and(
            eq(schema.chatThread.agentId, schema.agent.id),
            eq(schema.chatThread.workspaceId, schema.agent.workspaceId),
          ),
        )
        .where(eq(schema.document.id, documentId))
        .limit(1)
      return row ?? null
    },
    catch: (error) =>
      new DocumentAccessError({
        message: error instanceof Error ? error.message : String(error),
      }),
  })
  if (rowResult.isErr()) {
    return Response.json({ error: rowResult.error.message }, { status: 500 })
  }
  if (!rowResult.value) return notFound('Document not found')
  // A chat document belongs to its chat. Like getThreadAccess, someone who
  // does not own the chat gets a 404, and an owner who left the workspace
  // gets a 403. Both checks must pass.
  if (rowResult.value.threadOwnerUserId !== session.user.id) {
    return notFound('Document not found')
  }

  const membership = await db
    .select({ id: schema.member.id })
    .from(schema.member)
    .where(
      and(
        eq(schema.member.organizationId, rowResult.value.workspaceId),
        eq(schema.member.userId, session.user.id),
      ),
    )
    .limit(1)
  if (!membership[0]) return forbidden('Document access denied')

  if (!rowResult.value.threadId || !rowResult.value.hostName) {
    return notFound('Document agent workspace not found')
  }
  const row = {
    ...rowResult.value,
    hostName: rowResult.value.hostName,
    threadId: rowResult.value.threadId,
  }

  return {
    db,
    row,
    session,
  }
}
