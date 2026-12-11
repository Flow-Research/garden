import { Result, type Result as ResultValue } from 'better-result'
import {
  AutomationApiError,
  toAutomationListItem,
} from '@/lib/server/automations'
import type { Db } from '@/lib/server/db'
import {
  listWorkspaceAutomations,
  type ListWorkspaceAutomationsInput,
} from '@/lib/server/queries/automations'

export type ListAutomationsResult = {
  automations: Array<ReturnType<typeof toAutomationListItem>>
}

/** Lists workspace automations for `GET /api/automations`. */
export async function listAutomations(
  db: Db,
  input: ListWorkspaceAutomationsInput,
): Promise<ResultValue<ListAutomationsResult, AutomationApiError>> {
  return Result.tryPromise({
    try: async () => {
      const rows = await listWorkspaceAutomations(db, input)
      return {
        automations: rows.map(toAutomationListItem),
      }
    },
    catch: (cause) =>
      new AutomationApiError({
        code: 'db_error',
        message: `list automations failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        cause,
      }),
  })
}
