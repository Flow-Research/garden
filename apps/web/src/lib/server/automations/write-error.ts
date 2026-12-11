import { AutomationApiError } from '@/lib/server/automations'
import { isProjectReferenceError } from '@/lib/server/workspace-refs'

/** Maps thrown write failures to AutomationApiError, including project FK misses. */
export function mapAutomationWriteCause(cause: unknown): AutomationApiError {
  if (isProjectReferenceError(cause)) {
    return new AutomationApiError({
      code: 'invalid_config',
      message: 'Project not found in this workspace',
      cause,
    })
  }
  return new AutomationApiError({
    code: 'db_error',
    message: 'Automation write failed',
    cause,
  })
}
