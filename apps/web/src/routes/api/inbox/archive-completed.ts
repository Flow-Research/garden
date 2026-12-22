import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import { archiveAllVisible } from '@/lib/server/inbox-dismissal'
import { requireWorkspaceContext } from '@/lib/server/control-plane'

export const Route = createFileRoute('/api/inbox/archive-completed')({
  server: {
    handlers: {
      POST: async ({ context }) => {
        const appContext = requireAppRequestContext(context)
        const workspaceContext = await requireWorkspaceContext(appContext, {
          missingWorkspaceResponse: () => Response.json({ count: 0 }),
        })
        if (workspaceContext instanceof Response) return workspaceContext
        const { session, workspaceId } = workspaceContext
        const count = await archiveAllVisible({
          workspaceId,
          userId: session.user.id,
          predicate: (item) =>
            item.issueStatus === 'done' || item.issueStatus === 'cancelled',
        })
        return Response.json({ count })
      },
    },
  },
})
