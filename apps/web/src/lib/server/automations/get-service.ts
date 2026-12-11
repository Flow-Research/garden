import { Result, type Result as ResultValue } from 'better-result'
import {
  AutomationApiError,
  toAutomation,
  toAutomationRun,
  toAutomationTrigger,
} from '@/lib/server/automations'
import type { Db } from '@/lib/server/db'
import {
  listAutomationRunsByAutomationId,
  listAutomationTriggersByAutomationId,
  listDecideAnalysisRunIdsForAutomationRuns,
} from '@/lib/server/queries/automations'
import type { AutomationRecord } from './load-service'

export type AutomationDetail = {
  automation: ReturnType<typeof toAutomation>
  triggers: Array<ReturnType<typeof toAutomationTrigger>>
  runs: Array<ReturnType<typeof toAutomationRun>>
}

/** Loads automation detail with triggers and recent runs for `GET /api/automations/$id`. */
export async function getAutomationDetail(
  db: Db,
  automation: AutomationRecord,
): Promise<ResultValue<AutomationDetail, AutomationApiError>> {
  return Result.tryPromise({
    try: async () => {
      const [triggers, runs] = await Promise.all([
        listAutomationTriggersByAutomationId(db, automation.id),
        listAutomationRunsByAutomationId(db, {
          automationId: automation.id,
          limit: 25,
        }),
      ])
      const analyses = await listDecideAnalysisRunIdsForAutomationRuns(
        db,
        runs.map((run) => run.id),
      )
      return {
        automation: toAutomation(automation),
        triggers: triggers.map(toAutomationTrigger),
        runs: runs.map((run) =>
          toAutomationRun({
            ...run,
            decideAnalysisRunIds: analyses
              .filter((analysis) => analysis.automationRunId === run.id)
              .map((analysis) => analysis.id),
          }),
        ),
      }
    },
    catch: (cause) =>
      new AutomationApiError({
        code: 'db_error',
        message: `load automation detail failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        cause,
      }),
  })
}
