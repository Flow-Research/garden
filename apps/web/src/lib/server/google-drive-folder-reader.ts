import { Effect, Result, Schema } from 'effect'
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

const integration = IntegrationSlug.make('google_drive')
const listTool = 'drive.files.list'
const folderMimeType = 'application/vnd.google-apps.folder'
const unavailable = { kind: 'unavailable' } as const
const folderIdPattern = /^[A-Za-z0-9_-]+$/

const folderSchema = z.object({
  id: z.string().regex(folderIdPattern),
  name: z.string(),
  mimeType: z.literal(folderMimeType),
  trashed: z.boolean().optional(),
})

const pageSchema = z.object({
  files: z.array(folderSchema).default([]),
  nextPageToken: z.string().min(1).optional(),
})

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

type DriveExecutor = Pick<GardenExecutor, 'execute'> & {
  readonly tools: Pick<GardenExecutor['tools'], 'list'>
}

type DriveListOutcome =
  | { readonly kind: 'ok'; readonly value: unknown }
  | typeof unavailable

/** A failed Drive folder list that the caller may retry. */
export class GoogleDriveFolderListError extends Schema.TaggedError<GoogleDriveFolderListError>()(
  'GoogleDriveFolderListError',
  { message: Schema.String },
) {}

export type DriveFolder = {
  readonly id: string
  readonly name: string
}

export type DriveFolderPage = {
  readonly folders: readonly DriveFolder[]
  readonly nextPageToken?: string
}

export type DriveFolderListResult =
  | { readonly kind: 'page'; readonly page: DriveFolderPage }
  | typeof unavailable

const failed = (message: string) =>
  Effect.fail(new GoogleDriveFolderListError({ message }))

const unexpectedResponse = () =>
  failed('Google Drive returned an unexpected response.')

/** Drive folder ids are unquoted tokens, plus the My Drive alias `root`. */
export const isDriveFolderId = (value: string) =>
  value === 'root' || folderIdPattern.test(value)

const isPersonalDriveListTool = (tool: Tool) =>
  tool.integration === integration &&
  tool.owner === 'user' &&
  tool.pluginId === 'openapi' &&
  !tool.static &&
  tool.name === listTool

const mapExecuteError = (error: unknown) =>
  error instanceof ConnectionNotFoundError ||
  error instanceof ElicitationDeclinedError ||
  error instanceof ToolBlockedError ||
  error instanceof ToolNotFoundError ||
  (error instanceof CredentialResolutionError && error.reauthRequired)
    ? Effect.succeed(unavailable)
    : failed('Google Drive request failed.')

const mapProviderError = (error: ToolError) => {
  const direct = googleErrorSchema.safeParse(error.details)
  const auth = authDetailsSchema.safeParse(error.details)
  const googleError = direct.data?.error ?? auth.data?.upstream.details.error
  const reasons = [
    ...(googleError?.errors ?? []),
    ...(googleError?.details ?? []),
  ].map(({ reason }) => reason ?? '')

  if (
    error.status === 403 &&
    (googleError?.status === 'RESOURCE_EXHAUSTED' ||
      reasons.some((reason) => /(?:limit|quota)_?exceeded$/i.test(reason)))
  ) {
    return failed('Google Drive quota exceeded.')
  }
  if (
    error.status === 401 ||
    error.status === 403 ||
    error.status === 404 ||
    error.code === 'oauth_connection_missing' ||
    error.code === 'oauth_reauth_required' ||
    error.code === 'oauth_scope_insufficient'
  ) {
    return Effect.succeed(unavailable)
  }
  return failed('Google Drive request failed.')
}

const callDriveList = Effect.fn('GoogleDrive.listFolders')(function* (
  executor: Pick<DriveExecutor, 'execute'>,
  tools: readonly Tool[],
  connection: ConnectionName,
  args: unknown,
) {
  const tool = tools.find(
    (candidate) =>
      candidate.name === listTool &&
      candidate.connection === connection &&
      isPersonalDriveListTool(candidate),
  )
  if (!tool) return unavailable

  return yield* executor.execute(tool.address, args).pipe(
    Effect.matchEffect({
      onFailure: mapExecuteError,
      onSuccess: (
        result,
      ): Effect.Effect<DriveListOutcome, GoogleDriveFolderListError> => {
        if (!isToolResult(result)) return unexpectedResponse()
        return result.ok
          ? Effect.succeed({ kind: 'ok', value: result.data } as const)
          : mapProviderError(result.error)
      },
    }),
  )
})

const listConnectionFolders = Effect.fn('GoogleDrive.listConnectionFolders')(
  function* (
    executor: DriveExecutor,
    tools: readonly Tool[],
    connection: ConnectionName,
    parentId: string,
    pageToken?: string,
  ) {
    const listed = yield* callDriveList(executor, tools, connection, {
      q: `'${parentId}' in parents and mimeType = '${folderMimeType}' and trashed = false`,
      fields: 'nextPageToken, files(id, name, mimeType, trashed)',
      pageSize: 100,
      spaces: 'drive',
      corpora: 'user',
      ...(pageToken === undefined ? {} : { pageToken }),
    })
    if (listed.kind === 'unavailable') return listed

    const parsed = pageSchema.safeParse(listed.value)
    if (!parsed.success) return yield* unexpectedResponse()

    return {
      kind: 'page' as const,
      page: {
        folders: parsed.data.files
          .filter((file) => file.trashed !== true)
          .map((file) => ({ id: file.id, name: file.name })),
        ...(parsed.data.nextPageToken === undefined
          ? {}
          : { nextPageToken: parsed.data.nextPageToken }),
      },
    }
  },
)

/**
 * Lists child folders of one My Drive folder through the member's personal
 * Drive connection. `root` is the My Drive alias.
 */
export const listGoogleDriveFolders = Effect.fn('GoogleDrive.listFolderPage')(
  function* (
    executor: DriveExecutor,
    input: { readonly parentId: string; readonly pageToken?: string },
  ) {
    if (!isDriveFolderId(input.parentId)) {
      return yield* failed('Drive folder id is invalid.')
    }

    const tools = yield* executor.tools
      .list({ integration, owner: 'user', includeBlocked: true })
      .pipe(
        Effect.map((tools) => tools.filter(isPersonalDriveListTool)),
        Effect.mapError(
          () =>
            new GoogleDriveFolderListError({
              message: 'Google Drive tools could not be listed.',
            }),
        ),
      )
    const connections = new Set(tools.map((tool) => tool.connection))
    let failure: GoogleDriveFolderListError | undefined
    for (const connection of connections) {
      const result = yield* Effect.result(
        listConnectionFolders(
          executor,
          tools,
          connection,
          input.parentId,
          input.pageToken,
        ),
      )
      if (Result.isFailure(result)) {
        failure ??= result.failure
      } else if (result.success.kind !== 'unavailable') {
        return result.success
      }
    }
    return failure ? yield* failure : unavailable
  },
)
