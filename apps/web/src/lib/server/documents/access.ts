import { Result, TaggedError } from 'better-result'
import type { AppRequestContext } from '@/lib/server/context'
import {
  forbidden,
  notFound,
  requireSession,
  unauthorized,
} from '@/lib/server/control-plane'
import {
  getDocumentAccessRow,
  isDocumentWorkspaceMember,
} from '@/lib/server/queries/documents'

class DocumentAccessLookupError extends TaggedError(
  'DocumentAccessLookupError',
)<{
  message: string
}>() {}

/**
 * Session + workspace membership gate for chat-thread document routes.
 * Returns a Response on auth/access failure; otherwise the row needed to
 * call the agent host for bytes/versions.
 */
export async function getChatDocumentAccess(
  appContext: AppRequestContext,
  documentId: string,
) {
  const session = await requireSession(appContext)
  if (!session) return unauthorized()

  const db = await appContext.db()
  const rowResult = await Result.tryPromise({
    try: () => getDocumentAccessRow(db, documentId),
    catch: (error) =>
      new DocumentAccessLookupError({
        message: error instanceof Error ? error.message : String(error),
      }),
  })
  if (rowResult.isErr()) {
    return Response.json({ error: rowResult.error.message }, { status: 500 })
  }
  if (!rowResult.value) return notFound('Document not found')

  const isMember = await isDocumentWorkspaceMember(db, {
    workspaceId: rowResult.value.workspaceId,
    userId: session.user.id,
  })
  if (!isMember && rowResult.value.ownerUserId !== session.user.id) {
    return forbidden('Document access denied')
  }

  if (!rowResult.value.threadId || !rowResult.value.hostName) {
    return notFound('Document agent workspace not found')
  }

  return {
    db,
    row: {
      ...rowResult.value,
      hostName: rowResult.value.hostName,
      threadId: rowResult.value.threadId,
    },
    session,
  }
}
