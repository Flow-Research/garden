import { createFileRoute } from '@tanstack/react-router'
import { RUN_TOKEN_BUDGET } from '@garden/agent-runtime/src/run-token-budget'
import { automationRunDetailResponseSchema } from '@/lib/api/automations-contract'
import { appEnv } from '@/lib/server/env'
import {
  automationErr,
  automationOk,
  requireAutomation,
  toAutomationRun,
} from '@/lib/server/automations'
import {
  buildRunSteps,
  cachedInputShare,
  loadAutomationRun,
} from '@/lib/server/automation-run-detail'
import { notFound, requireWorkspaceAccess } from '@/lib/server/control-plane'

export const Route = createFileRoute('/api/automations/$id/runs/$runId')({
  server: {
    handlers: {
      // Same check as the workflow itself: whoever cannot open the workflow
      // cannot open its runs.
      GET: async ({ request, params }) => {
        const automationResult = await requireAutomation(appEnv, params.id)
        if (automationResult.isErr())
          return automationErr(automationResult.error)
        const automation = automationResult.value
        if (!automation) return notFound('Automation not found')

        const access = await requireWorkspaceAccess(
          request,
          automation.workspaceId,
        )
        if (access instanceof Response) return access

        const runResult = await loadAutomationRun({
          env: appEnv,
          automationId: automation.id,
          runId: params.runId,
        })
        if (runResult.isErr()) return automationErr(runResult.error)
        const run = runResult.value
        if (!run) return notFound('Automation run not found')

        const apiRun = toAutomationRun(run)
        const trace = apiRun.result_json?.observability
        return automationOk(automationRunDetailResponseSchema, {
          automation: { id: automation.id, title: automation.title },
          run: apiRun,
          steps: buildRunSteps(traceOf(trace)),
          run_token_budget: RUN_TOKEN_BUDGET,
          cached_input_share: cachedInputShare(run.usageJson),
        })
      },
    },
  },
})

function traceOf(observability: unknown) {
  if (!observability || typeof observability !== 'object') return []
  const trace = (observability as { trace?: unknown }).trace
  return Array.isArray(trace)
    ? trace.filter(
        (event): event is Record<string, unknown> =>
          !!event && typeof event === 'object' && !Array.isArray(event),
      )
    : []
}
