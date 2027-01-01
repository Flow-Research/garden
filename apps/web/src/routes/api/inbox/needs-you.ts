import { createFileRoute } from '@tanstack/react-router'
import { emptyNeedsYouGroups } from '@/lib/inbox/sections'
import {
  requireAppRequestContext,
  type AppRequestContext,
} from '@/lib/server/context'
import { requireWorkspaceContext } from '@/lib/server/control-plane'
import { computeNeedsYouCounts } from '@/lib/server/inbox-compute'

/** Needs you counts across the whole Inbox, for the tab, badge and Home. */
export async function getNeedsYouCounts({
  context,
}: {
  context: AppRequestContext
}): Promise<Response> {
  const app = requireAppRequestContext(context)
  const workspace = await requireWorkspaceContext(app, {
    missingWorkspaceResponse: () =>
      Response.json({ total: 0, groups: emptyNeedsYouGroups() }),
  })
  if (workspace instanceof Response) return workspace
  const counts = await computeNeedsYouCounts({
    db: await app.db(),
    workspaceId: workspace.workspaceId,
    userId: workspace.session.user.id,
  })
  return Response.json(counts, {
    headers: { 'Cache-Control': 'private, no-store' },
  })
}

export const Route = createFileRoute('/api/inbox/needs-you')({
  server: { handlers: { GET: getNeedsYouCounts } },
})
