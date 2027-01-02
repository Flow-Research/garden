import { getAgentByName } from 'agents'
import { Result } from 'better-result'
import { createFileRoute } from '@tanstack/react-router'
import { requireAppRequestContext } from '@/lib/server/context'
import { appEnv } from '@/lib/server/env'
import { badRequest, notFound } from '@/lib/server/control-plane'
import { requireRunAccess } from '@/lib/server/issue-access'
import { serviceErrorResponse } from '@/lib/server/service-error-response'
import { disposeRpcResult } from '@garden/app-state/platform/rpc'

const AGENT_ROUTING_RETRY = { maxAttempts: 3 }

type IssueRunPlan = Array<{
  content: string
  status: 'pending' | 'in_progress' | 'completed'
  activeForm: string
}>

type IssueRunPlanAgentStub = {
  getRunPlan(input: {
    runId: string
    issueId: string
  }): Promise<IssueRunPlan | null>
}

/**
 * Narrows the generated Agent namespace to the internal RPC used by this
 * development-only route. Project-reference declarations intentionally keep
 * the Worker binding generic so server modules do not depend on the concrete
 * Agent runtime implementation.
 */
async function getIssueRunPlanAgent(hostName: string) {
  return (await getAgentByName(appEnv.AgentDO, hostName, {
    routingRetry: AGENT_ROUTING_RETRY,
  })) as unknown as IssueRunPlanAgentStub
}

export const Route = createFileRoute('/api/dev/issue-run-plan')({
  server: {
    handlers: {
      GET: async ({ context, request }) => {
        const appContext = requireAppRequestContext(context)
        if (appEnv.ENVIRONMENT === 'production') {
          return notFound('Not found')
        }

        const url = new URL(request.url)
        const runId = url.searchParams.get('runId')?.trim()
        if (!runId) return badRequest('Missing runId')

        const access = await requireRunAccess(appContext, runId)
        if (access instanceof Response) return access
        const { run } = access

        const planResult = await Result.tryPromise({
          try: async () => {
            const stub = await getIssueRunPlanAgent(run.hostName)
            return disposeRpcResult(
              await stub.getRunPlan({
                runId: run.id,
                issueId: run.issueId,
              }),
            )
          },
          catch: (cause) => ({
            code: 'runtime_error',
            message: `Failed to read plan for issue run ${run.id}: ${
              cause instanceof Error ? cause.message : String(cause)
            }`,
          }),
        })
        if (planResult.isErr()) return serviceErrorResponse(planResult.error)

        return Response.json({
          run_id: run.id,
          issue_id: run.issueId,
          plan: planResult.value,
        })
      },
    },
  },
})
