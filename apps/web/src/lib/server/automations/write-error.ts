import { AutomationApiError } from '@/lib/server/automations'
import { isProjectReferenceError } from '@/lib/server/workspace-refs'

/** Fixed client-facing db_error; keep `cause` for trusted server logs only. */
export function automationDbError(
  cause: unknown,
  message = 'Automation write failed',
) {
  return new AutomationApiError({
    code: 'db_error',
    message,
    cause,
  })
}

/** Maps thrown write failures to AutomationApiError, including project FK misses. */
export function mapAutomationWriteCause(cause: unknown): AutomationApiError {
  if (isProjectReferenceError(cause)) {
    return new AutomationApiError({
      code: 'invalid_config',
      message: 'Project not found in this workspace',
      cause,
    })
  }
  return automationDbError(cause)
}
