import { Effect } from 'effect'
import {
  ConnectionNotFoundError,
  CredentialResolutionError,
  ElicitationDeclinedError,
  IntegrationSlug,
  isToolResult,
  ToolBlockedError,
  ToolNotFoundError,
  type ConnectionName,
  type Tool,
  type ToolError,
} from '@executor-js/sdk/core'
import { z } from 'zod'
import type { GardenExecutor } from './executor-runtime'

export const googleDriveIntegration = IntegrationSlug.make('google_drive')
export const googleDriveUnavailable = { kind: 'unavailable' } as const

export type GoogleDriveExecutor = Pick<GardenExecutor, 'execute'> & {
  readonly tools: Pick<GardenExecutor['tools'], 'list'>
}

const googleErrorSchema = z.object({
  error: z.object({
    errors: z.array(z.object({ reason: z.string() })).optional(),
    status: z.string().optional(),
    details: z.array(z.object({ reason: z.string().optional() })).optional(),
  }),
})

const authDetailsSchema = z.object({
  upstream: z.object({ details: googleErrorSchema }),
})

export function isPersonalGoogleDriveTool(tool: Tool, toolName: string) {
  return (
    tool.integration === googleDriveIntegration &&
    tool.owner === 'user' &&
    tool.pluginId === 'openapi' &&
    !tool.static &&
    tool.name === toolName
  )
}

export function googleDriveErrorReasons(error: ToolError) {
  const direct = googleErrorSchema.safeParse(error.details)
  const auth = authDetailsSchema.safeParse(error.details)
  const googleError = direct.data?.error ?? auth.data?.upstream.details.error
  return {
    status: googleError?.status,
    reasons: [
      ...(googleError?.errors ?? []),
      ...(googleError?.details ?? []),
    ].map(({ reason }) => reason ?? ''),
  }
}

export function isGoogleDriveQuotaError(error: ToolError) {
  const parsed = googleDriveErrorReasons(error)
  return (
    error.status === 403 &&
    (parsed.status === 'RESOURCE_EXHAUSTED' ||
      parsed.reasons.some((reason) =>
        /(?:limit|quota)_?exceeded$/i.test(reason),
      ))
  )
}

export function isGoogleDriveNotFoundError(error: ToolError) {
  return error.status === 404
}

/** Auth misses that need a new personal Drive login, not a per-file retry. */
export function isGoogleDriveAuthError(error: ToolError) {
  return (
    error.status === 401 ||
    error.code === 'oauth_connection_missing' ||
    error.code === 'oauth_reauth_required' ||
    error.code === 'oauth_scope_insufficient'
  )
}

/**
 * Connection-level failures for listing and folder walks. A bare 403 on one
 * file export or download is not enough; callers that read a single file must
 * treat non-quota 403 as a per-file failure instead.
 */
export function isGoogleDriveUnavailableError(error: ToolError) {
  return isGoogleDriveAuthError(error) || error.status === 403
}

function isGoogleDriveExecuteUnavailable(error: unknown) {
  return (
    error instanceof ConnectionNotFoundError ||
    error instanceof ElicitationDeclinedError ||
    error instanceof ToolBlockedError ||
    error instanceof ToolNotFoundError ||
    (error instanceof CredentialResolutionError && error.reauthRequired)
  )
}

export const listPersonalGoogleDriveTools = <E>(
  executor: GoogleDriveExecutor,
  toError: (message: string) => E,
) =>
  executor.tools
    .list({
      integration: googleDriveIntegration,
      owner: 'user',
      includeBlocked: true,
    })
    .pipe(
      Effect.mapError(() => toError('Google Drive tools could not be listed.')),
    )

export function personalGoogleDriveConnections(
  tools: readonly Tool[],
  toolName: string,
) {
  return [
    ...new Set(
      tools
        .filter((tool) => isPersonalGoogleDriveTool(tool, toolName))
        .map((tool) => tool.connection),
    ),
  ]
}

export type GoogleDriveCallOk = {
  readonly kind: 'ok'
  readonly value: unknown
}

export type GoogleDriveCallResult<Extra = never> =
  | GoogleDriveCallOk
  | typeof googleDriveUnavailable
  | Extra

/** Calls one personal Drive OpenAPI tool and maps auth misses to unavailable. */
export const callPersonalGoogleDriveTool = Effect.fn(
  'GoogleDrive.callPersonal',
)(function* <E, Extra = never>(
  executor: Pick<GoogleDriveExecutor, 'execute'>,
  tools: readonly Tool[],
  connection: ConnectionName,
  toolName: string,
  args: unknown,
  failed: (message: string) => Effect.Effect<never, E>,
  mapProviderError: (
    error: ToolError,
  ) => Effect.Effect<typeof googleDriveUnavailable | Extra, E>,
) {
  const tool = tools.find(
    (candidate) =>
      candidate.name === toolName &&
      candidate.connection === connection &&
      isPersonalGoogleDriveTool(candidate, toolName),
  )
  if (!tool) return googleDriveUnavailable

  return yield* executor.execute(tool.address, args).pipe(
    Effect.matchEffect({
      onFailure: (error) =>
        isGoogleDriveExecuteUnavailable(error)
          ? Effect.succeed(googleDriveUnavailable)
          : failed('Google Drive request failed.'),
      onSuccess: (result): Effect.Effect<GoogleDriveCallResult<Extra>, E> => {
        if (!isToolResult(result)) {
          return failed('Google Drive returned an unexpected response.')
        }
        return result.ok
          ? Effect.succeed({ kind: 'ok', value: result.data } as const)
          : mapProviderError(result.error)
      },
    }),
  )
})
