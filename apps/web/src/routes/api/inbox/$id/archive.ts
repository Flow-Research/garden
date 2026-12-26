import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import { archiveInboxThread } from '@/lib/server/inbox-dismissal'
import {
  requireSession,
  resolveWorkspaceId,
  unauthorized,
  forbidden,
} from '@/lib/server/control-plane'

export const Route = createFileRoute('/api/inbox/$id/archive')({
  server: {
    handlers: {
      POST: async ({ context, params, request }) => {
        const appContext = requireAppRequestContext(context)
        const session = await requireSession(appContext)
        if (!session) return unauthorized()
        const workspaceId = await resolveWorkspaceId(
          appContext,
          session.user.id,
        )
        if (!workspaceId) {
          const explicitWorkspace =
            request.headers.get('X-Workspace-ID') ??
            new URL(request.url).searchParams.get('workspace_id')
          return explicitWorkspace
            ? forbidden('Workspace access denied')
            : unauthorized()
        }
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
