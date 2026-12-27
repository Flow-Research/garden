import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import { appEnv } from '@/lib/server/env'
import { requireRunAccess } from '@/lib/server/issue-access'
import { serviceErrorResponse } from '@/lib/server/service-error-response'
import {
  listIssueRunEvents,
  listIssueWorkProducts,
  toIssueRun,
} from '@garden/server/issues/run-service'

export const Route = createFileRoute('/api/runs/$id')({
  server: {
    handlers: {
      GET: async ({ context, params }) => {
        const appContext = requireAppRequestContext(context)
        const access = await requireRunAccess(appContext, params.id)
        if (access instanceof Response) return access
        const { run } = access

        const eventsResult = await listIssueRunEvents({
          env: appEnv,
          workspaceId: run.workspaceId,
          runId: run.id,
          limit: 200,
        })
        if (eventsResult.isErr())
          return serviceErrorResponse(eventsResult.error)

        const workProductsResult = await listIssueWorkProducts({
          env: appEnv,
          workspaceId: run.workspaceId,
          issueId: run.issueId,
        })
        if (workProductsResult.isErr())
          return serviceErrorResponse(workProductsResult.error)

        return Response.json({
          run: toIssueRun(run),
          events: eventsResult.value,
          work_products: workProductsResult.value.filter(
            (workProduct) => workProduct.run_id === run.id,
          ),
        })
      },
    },
  },
})
