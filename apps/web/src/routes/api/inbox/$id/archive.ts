import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import { archiveInboxThread } from '@/lib/server/inbox-dismissal'
import {
  forbidden,
  requireWorkspaceContext,
  unauthorized,
} from '@/lib/server/control-plane'

export const Route = createFileRoute('/api/inbox/$id/archive')({
  server: {
    handlers: {
      POST: async ({ context, params }) => {
        const appContext = requireAppRequestContext(context)
        const workspaceContext = await requireWorkspaceContext(appContext, {
          missingWorkspaceResponse: () => unauthorized(),
        })
        if (workspaceContext instanceof Response) return workspaceContext
        const { session, workspaceId } = workspaceContext
        const outcome = await archiveInboxThread({
          workspaceId,
          userId: session.user.id,
          itemKey: decodeURIComponent(params.id),
        })
        if (outcome === 'decision_required')
          return forbidden(
            'Meeting requests and active decisions require review before archiving.',
          )
        return Response.json({ ok: true })
      },
    },
  },
})
