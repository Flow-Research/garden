import { Effect, Encoding, Result, Schema } from 'effect'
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
const metadataTool = 'drive.files.get'
const exportTool = 'drive.files.export'
type DriveReadToolName = typeof metadataTool | typeof exportTool
const textMimeType = 'text/plain'
const unavailable = { kind: 'unavailable' } as const

const metadataSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  mimeType: z.string(),
  modifiedTime: z.iso.datetime({ offset: true }),
  trashed: z.boolean(),
  owners: z.array(z.object({ emailAddress: z.string().optional() })).optional(),
})

const versionSchema = metadataSchema.pick({ id: true, modifiedTime: true })

const exportedFileSchema = z.object({
  _tag: z.literal('ToolFile'),
  mimeType: z.string().regex(/^text\/plain(?:\s*;|$)/i),
  encoding: z.literal('base64'),
  data: z.string(),
  byteLength: z.number().int().nonnegative(),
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

/** Gemini names its notes `<meeting> - <date time> - Notes by Gemini`. */
export function isGeminiDriveNotesTitle(title: string): boolean {
  return title.endsWith(' - Notes by Gemini')
}

/** A failed Drive read that the caller may retry. */
export class GoogleDriveReadError extends Schema.TaggedError<GoogleDriveReadError>()(
  'GoogleDriveReadError',
  { message: Schema.String },
) {}

type DriveExecutor = Pick<GardenExecutor, 'execute'> & {
  readonly tools: Pick<GardenExecutor['tools'], 'list'>
}

type DriveNotesInput = {
  readonly fileId: string
  readonly organizerEmail: string
  readonly lastModifiedTime?: string | null
}

type DriveToolOutcome =
  | { readonly kind: 'ok'; readonly value: unknown }
  | typeof unavailable

const failed = (message: string) =>
  Effect.fail(new GoogleDriveReadError({ message }))

const unexpectedResponse = () =>
  failed('Google Drive returned an unexpected response.')

const isReadToolName = (name: string) =>
  name === metadataTool || name === exportTool

const isPersonalDriveReadTool = (tool: Tool) =>
  tool.integration === integration &&
  tool.owner === 'user' &&
  tool.pluginId === 'openapi' &&
  !tool.static &&
  isReadToolName(tool.name)

const mapExecuteError = (error: unknown) =>
  error instanceof ConnectionNotFoundError ||
  error instanceof ElicitationDeclinedError ||
  error instanceof ToolBlockedError ||
  error instanceof ToolNotFoundError ||
  (error instanceof CredentialResolutionError && error.reauthRequired)
    ? Effect.succeed(unavailable)
    : failed('Google Drive request failed.')

const mapProviderError = (toolName: DriveReadToolName, error: ToolError) => {
  const direct = googleErrorSchema.safeParse(error.details)
  const auth = authDetailsSchema.safeParse(error.details)
  // Executor nests the original Google error for HTTP 401 and 403.
  const googleError = direct.data?.error ?? auth.data?.upstream.details.error
  const reasons = [
    ...(googleError?.errors ?? []),
    ...(googleError?.details ?? []),
  ].map(({ reason }) => reason ?? '')

  if (toolName === exportTool && reasons.includes('exportSizeLimitExceeded')) {
    return Effect.succeed(unavailable)
  }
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

const callGoogleDriveReadTool = Effect.fn('GoogleDrive.read')(function* (
  executor: Pick<DriveExecutor, 'execute'>,
  tools: readonly Tool[],
  connection: ConnectionName,
  toolName: DriveReadToolName,
  args: unknown,
) {
  const tool = tools.find(
    (candidate) =>
      candidate.name === toolName &&
      candidate.connection === connection &&
      isPersonalDriveReadTool(candidate),
  )
  if (!tool) return unavailable

  return yield* executor.execute(tool.address, args).pipe(
    Effect.matchEffect({
      onFailure: mapExecuteError,
      onSuccess: (
        result,
      ): Effect.Effect<DriveToolOutcome, GoogleDriveReadError> => {
        if (!isToolResult(result)) return unexpectedResponse()
        return result.ok
          ? Effect.succeed({ kind: 'ok', value: result.data } as const)
          : mapProviderError(toolName, result.error)
      },
    }),
  )
})

const readConnection = Effect.fn('GoogleDrive.readConnection')(function* (
  executor: DriveExecutor,
  tools: readonly Tool[],
  connection: ConnectionName,
  { fileId, organizerEmail, lastModifiedTime }: DriveNotesInput,
) {
  const metadata = yield* callGoogleDriveReadTool(
    executor,
    tools,
    connection,
    metadataTool,
    {
      fileId,
      fields: 'id,name,mimeType,modifiedTime,trashed,owners(emailAddress)',
      supportsAllDrives: true,
    },
  )
  if (metadata.kind === 'unavailable') return metadata

  const parsed = metadataSchema.safeParse(metadata.value)
  if (!parsed.success || parsed.data.id !== fileId) {
    return yield* unexpectedResponse()
  }
  const { name, mimeType, modifiedTime, trashed, owners } = parsed.data
  if (
    trashed ||
    mimeType !== 'application/vnd.google-apps.document' ||
    !isGeminiDriveNotesTitle(name) ||
    !owners?.some(
      (owner) =>
        owner.emailAddress &&
        owner.emailAddress.toLowerCase() === organizerEmail.toLowerCase(),
    )
  ) {
    return unavailable
  }
  if (modifiedTime === lastModifiedTime) return { kind: 'unchanged' } as const

  const exported = yield* callGoogleDriveReadTool(
    executor,
    tools,
    connection,
    exportTool,
    { fileId, mimeType: textMimeType },
  )
  if (exported.kind === 'unavailable') return exported

  const file = exportedFileSchema.safeParse(exported.value)
  if (!file.success) return yield* unexpectedResponse()
  const bytes = Encoding.decodeBase64(file.data.data)
  if (
    Result.isFailure(bytes) ||
    bytes.success.byteLength !== file.data.byteLength
  ) {
    return yield* unexpectedResponse()
  }
  const text = yield* Effect.try({
    try: () => new TextDecoder('utf-8', { fatal: true }).decode(bytes.success),
    catch: () =>
      new GoogleDriveReadError({
        message: 'Google Drive returned invalid plain text.',
      }),
  })
  // Drive exports the current revision, so text from an export that overlapped
  // an edit has no known version. The caller retries the read.
  const after = yield* callGoogleDriveReadTool(
    executor,
    tools,
    connection,
    metadataTool,
    { fileId, fields: 'id,modifiedTime', supportsAllDrives: true },
  )
  if (after.kind === 'unavailable') return after
  const version = versionSchema.safeParse(after.value)
  if (!version.success || version.data.id !== fileId) {
    return yield* unexpectedResponse()
  }
  if (version.data.modifiedTime !== modifiedTime) {
    return yield* failed('Google Drive notes changed during export.')
  }
  return { kind: 'notes', text, name, modifiedTime } as const
})

/** Checks a member's personal Drive connections until one can read the document. */
export const readGoogleDriveNotes = Effect.fn('GoogleDrive.readNotes')(
  function* (executor: DriveExecutor, input: DriveNotesInput) {
    const tools = yield* executor.tools
      .list({ integration, owner: 'user', includeBlocked: true })
      .pipe(
        Effect.map((tools) => tools.filter(isPersonalDriveReadTool)),
        Effect.mapError(
          () =>
            new GoogleDriveReadError({
              message: 'Google Drive tools could not be listed.',
            }),
        ),
      )
    const connections = new Set(tools.map((tool) => tool.connection))
    let failure: GoogleDriveReadError | undefined
    for (const connection of connections) {
      const result = yield* Effect.result(
        readConnection(executor, tools, connection, input),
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
