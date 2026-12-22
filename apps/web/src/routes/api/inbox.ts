import { createFileRoute } from '@tanstack/react-router'
import {
  requireAppRequestContext,
  type AppRequestContext,
} from '@/lib/server/context'
import {
  computeInboxPage,
  reconcileInboxItems,
} from '@/lib/server/inbox-compute'
import { decodeInboxCursor } from '@/lib/server/inbox-paging'
import { badRequest, requireWorkspaceContext } from '@/lib/server/control-plane'
import { parseSearchParams } from '@/lib/server/validation/common'
import { inboxQuerySchema } from '@/lib/server/validation/inbox'

export const getInbox = async ({
  context,
  request,
}: {
  context: AppRequestContext
  request: Request
}): Promise<Response> => {
  const appContext = requireAppRequestContext(context)
  const query = parseSearchParams(
    request,
    inboxQuerySchema,
    'Invalid inbox query',
  )
  if (query.isErr()) return badRequest(query.error.message)
  const cursor = decodeInboxCursor(query.value.cursor)
  if (cursor.isErr()) return badRequest('Invalid inbox cursor')

  const workspaceContext = await requireWorkspaceContext(appContext, {
    missingWorkspaceResponse: () =>
      Response.json({ items: [], nextCursor: null }),
  })
  if (workspaceContext instanceof Response) return workspaceContext
  const { session, workspaceId } = workspaceContext

  await reconcileInboxItems({
    workspaceId,
    userId: session.user.id,
  }).catch((error: unknown) => {
    console.error('[inbox] reconcile failed', error)
  })
  const page = await computeInboxPage({
    db: await appContext.db(),
    workspaceId,
    userId: session.user.id,
    cursor: cursor.value,
  })
  return Response.json(page)
}

export const Route = createFileRoute('/api/inbox')({
  server: {
    handlers: {
      GET: getInbox,
    },
  },
})
