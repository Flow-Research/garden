import {
  AutomationApiError,
  automationErr,
  automationOk,
} from '@/lib/server/automations'
import { notFound } from '@/lib/server/control-plane'
import type { Result as ResultValue } from 'better-result'

/**
 * Maps an automations service Result to the `{ ok, value|error }` HTTP envelope.
 * `automation_not_found` stays on the control-plane 404 shape used by these routes.
 */
export function automationServiceResponse<T>(
  result: ResultValue<T, AutomationApiError>,
  okStatus = 200,
): Response {
  return result.match({
    ok: (value) => automationOk(value, okStatus),
    err: (error) => {
      if (error.code === 'automation_not_found') return notFound(error.message)
      return automationErr(
        error,
        error.code === 'db_error' || error.code === 'runtime_error'
          ? 500
          : 400,
      )
    },
  })
}
