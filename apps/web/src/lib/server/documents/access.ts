import { Result, TaggedError } from 'better-result'
import { createGardenLogger, errorFields } from '@garden/observability/logger'
import type { AppRequestContext } from '@/lib/server/context'
import {
  forbidden,
  notFound,
  requireSession,
  serviceUnavailable,
  unauthorized,
} from '@/lib/server/control-plane'
import {
  getDocumentAccessRow,
  isDocumentWorkspaceMember,
} from '@/lib/server/queries/documents'

const logger = createGardenLogger({
  service: 'garden-staging',
  component: 'document-access',
})

class DocumentAccessLookupError extends TaggedError(
  'DocumentAccessLookupError',
)<{
  cause?: unknown
}>() {}

/**
 * Session + chat-owner + workspace membership gate for chat-thread document
 * routes. Returns a Response on auth/access failure; otherwise the row needed
 * to call the agent host for bytes/versions.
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
    catch: (cause) => new DocumentAccessLookupError({ cause }),
  })
  if (rowResult.isErr()) {
    logger.error('document.access_lookup_failed', errorFields(rowResult.error))
    return serviceUnavailable('The database is unavailable. Try again shortly.')
  }
  const accessRow = rowResult.value
  if (!accessRow) return notFound('Document not found')
  // A chat document belongs to its chat. Like getThreadAccess, someone who
  // does not own the chat gets a 404, and an owner who left the workspace
  // gets a 403. Both checks must pass.
  if (accessRow.threadOwnerUserId !== session.user.id) {
    return notFound('Document not found')
  }

  const memberResult = await Result.tryPromise({
    try: () =>
      isDocumentWorkspaceMember(db, {
        workspaceId: accessRow.workspaceId,
        userId: session.user.id,
      }),
    catch: (cause) => new DocumentAccessLookupError({ cause }),
  })
  if (memberResult.isErr()) {
    logger.error(
      'document.access_membership_failed',
      errorFields(memberResult.error),
    )
    return serviceUnavailable('The database is unavailable. Try again shortly.')
  }
  if (!memberResult.value) return forbidden('Document access denied')

  if (!accessRow.threadId || !accessRow.hostName) {
    return notFound('Document agent workspace not found')
  }

  return {
    db,
    row: {
      ...accessRow,
      hostName: accessRow.hostName,
      threadId: accessRow.threadId,
    },
    session,
  }
}
