import { runBrainPublishDrain } from '@/lib/server/brain-publish/run'
import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import { forbidden, notFound } from '@/lib/server/control-plane'
import { requireWorkspaceMember } from '@/lib/server/workspace-permissions'
import { isWorkspaceManager } from '@/lib/server/team-access'
import {
  logBrainSyncDrainFailure,
  runBrainSyncDrain,
} from '@/lib/server/brain-sync/run'

/**
 * Drains one batch of this workspace's Brain sync notes, so each call does a
 * bounded amount of work. Exists only on the `eval`
 * target, which has no drain cron: the eval runner calls it after loading
 * its test company. Owners and admins only.
 */
export const Route = createFileRoute('/api/workspaces/$id/brain-sync/drain')({
  server: {
    handlers: {
      POST: async ({ context, params }) => {
        const appContext = requireAppRequestContext(context)
        if (appContext.env.DEPLOY_TARGET !== 'eval') return notFound()

        const access = await requireWorkspaceMember(appContext, params.id)
        if (access instanceof Response) return access
        if (!isWorkspaceManager(access.membership.role)) {
          return forbidden('Only workspace owners and admins can drain')
        }

        const result = await runBrainSyncDrain(appContext.env, {
          workspaceId: params.id,
          budgetMs: 0,
        })
        if (result.isOk()) {
          const publication = await runBrainPublishDrain(
            appContext.env,
            params.id,
          )
          if (publication.isErr())
            return Response.json(
              { error: 'Brain publication drain failed' },
              { status: 502 },
            )
        }
        return result.match({
          ok: (summary) => Response.json(summary),
          err: (error) => {
            logBrainSyncDrainFailure(error)
            return Response.json(
              { error: 'Brain sync drain failed' },
              { status: 502 },
            )
          },
        })
      },
    },
  },
})
