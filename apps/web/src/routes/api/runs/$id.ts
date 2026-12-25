import { eq } from 'drizzle-orm'
import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import { schema } from '@/lib/server/db'
import { appEnv } from '@/lib/server/env'
import { notFound } from '@/lib/server/control-plane'
import { requireIssueAccess } from '@/lib/server/issue-access'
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
        const db = await appContext.db()
        const [run] = await db
          .select()
          .from(schema.issueRun)
          .where(eq(schema.issueRun.id, params.id))
          .limit(1)
        if (!run) return notFound('Run not found')

        const access = await requireIssueAccess(appContext, run.issueId)
        if (access instanceof Response) return access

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
