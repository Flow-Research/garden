import { Result, type Result as ResultValue } from 'better-result'
import { AutomationApiError } from '@/lib/server/automations'
import type { Db } from '@/lib/server/db'
import { schema } from '@/lib/server/db'
import { getAutomationById } from '@/lib/server/queries/automations'

export type AutomationRecord = typeof schema.automation.$inferSelect

/**
 * Loads one automation row for route auth gating. Missing rows are `null`
 * (callers map to HTTP 404); DB failures are `AutomationApiError`.
 */
export async function loadAutomation(
  db: Db,
  automationId: string,
): Promise<ResultValue<AutomationRecord | null, AutomationApiError>> {
  return Result.tryPromise({
    try: async () => await getAutomationById(db, automationId),
    catch: (cause) =>
      new AutomationApiError({
        code: 'db_error',
        message: `load automation failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        cause,
      }),
  })
}
