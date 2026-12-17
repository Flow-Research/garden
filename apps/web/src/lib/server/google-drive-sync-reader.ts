import { extractText, FileFormat } from '@garden/brain/services/extractor'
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
import {
  isCopyableDriveMimeType,
  isDriveFolderId,
  listGoogleDriveFolders,
} from './google-drive-folder-reader'
import { removeEmails } from './meeting-source/plan'

const integration = IntegrationSlug.make('google_drive')
const listTool = 'drive.files.list'
const metadataTool = 'drive.files.get'
const exportTool = 'drive.files.export'
const googleDocMimeType = 'application/vnd.google-apps.document'
const textMimeType = 'text/plain'
const unavailable = { kind: 'unavailable' } as const

const fileSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  mimeType: z.string(),
  modifiedTime: z.iso.datetime({ offset: true }).optional(),
  trashed: z.boolean().optional(),
})

const pageSchema = z.object({
  files: z.array(fileSchema).default([]),
  nextPageToken: z.string().min(1).optional(),
})

const metadataSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  mimeType: z.string(),
  modifiedTime: z.iso.datetime({ offset: true }),
  trashed: z.boolean(),
})

const versionSchema = metadataSchema.pick({ id: true, modifiedTime: true })

const toolFileSchema = z.object({
  _tag: z.literal('ToolFile'),
  mimeType: z.string().min(1),
  encoding: z.literal('base64'),
  data: z.string(),
  byteLength: z.number().int().nonnegative(),
})

const exportedFileSchema = toolFileSchema.extend({
  mimeType: z.string().regex(/^text\/plain(?:\s*;|$)/i),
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

type DriveToolName = typeof listTool | typeof metadataTool | typeof exportTool
type DriveToolOutcome =
  | { readonly kind: 'ok'; readonly value: unknown }
  | typeof unavailable

export class GoogleDriveSyncError extends Schema.TaggedError<GoogleDriveSyncError>()(
  'GoogleDriveSyncError',
  { message: Schema.String },
) {}

export type DriveSyncFile = {
  readonly itemId: string
  readonly version: string
}

export type DriveSyncRead =
  | { readonly kind: 'skip' }
  | {
      readonly kind: 'document'
      readonly label: string
      readonly body: string
      readonly version: string
    }
  | { readonly kind: 'changed' }
  | typeof unavailable

const failed = (message: string) =>
  Effect.fail(new GoogleDriveSyncError({ message }))

const unexpectedResponse = () =>
  failed('Google Drive returned an unexpected response.')

const isDriveSyncTool = (tool: Tool, name: DriveToolName) =>
  tool.integration === integration &&
  tool.owner === 'user' &&
  tool.pluginId === 'openapi' &&
  !tool.static &&
  tool.name === name

const mapExecuteError = (error: unknown) =>
  error instanceof ConnectionNotFoundError ||
  error instanceof ElicitationDeclinedError ||
  error instanceof ToolBlockedError ||
  error instanceof ToolNotFoundError ||
  (error instanceof CredentialResolutionError && error.reauthRequired)
    ? Effect.succeed(unavailable)
    : failed('Google Drive request failed.')

const mapProviderError = (toolName: DriveToolName, error: ToolError) => {
  const direct = googleErrorSchema.safeParse(error.details)
  const auth = authDetailsSchema.safeParse(error.details)
  const googleError = direct.data?.error ?? auth.data?.upstream.details.error
  const reasons = [
    ...(googleError?.errors ?? []),
    ...(googleError?.details ?? []),
  ].map(({ reason }) => reason ?? '')

  if (toolName === exportTool && reasons.includes('exportSizeLimitExceeded')) {
    return Effect.succeed({ kind: 'skip' } as const)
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

const callDriveTool = Effect.fn('GoogleDriveSync.call')(function* (
  executor: Pick<DriveExecutor, 'execute'>,
  tools: readonly Tool[],
  connection: ConnectionName,
  toolName: DriveToolName,
  args: unknown,
) {
  const tool = tools.find(
    (candidate) =>
      candidate.name === toolName &&
      candidate.connection === connection &&
      isDriveSyncTool(candidate, toolName),
  )
  if (!tool) return unavailable

  return yield* executor.execute(tool.address, args).pipe(
    Effect.matchEffect({
      onFailure: mapExecuteError,
      onSuccess: (
        result,
      ): Effect.Effect<
        DriveToolOutcome | { readonly kind: 'skip' },
        GoogleDriveSyncError
      > => {
        if (!isToolResult(result)) return unexpectedResponse()
        return result.ok
          ? Effect.succeed({ kind: 'ok', value: result.data } as const)
          : mapProviderError(toolName, result.error)
      },
    }),
  )
})

const listTools = (executor: DriveExecutor) =>
  executor.tools
    .list({ integration, owner: 'user', includeBlocked: true })
    .pipe(
      Effect.mapError(
        () =>
          new GoogleDriveSyncError({
            message: 'Google Drive tools could not be listed.',
          }),
      ),
    )

const firstConnection = (tools: readonly Tool[]) => {
  const match = tools.find((tool) => isDriveSyncTool(tool, listTool))
  return match?.connection
}

const listFilePage = Effect.fn('GoogleDriveSync.listPage')(function* (
  executor: DriveExecutor,
  tools: readonly Tool[],
  connection: ConnectionName,
  folderId: string,
  pageToken?: string,
) {
  const listed = yield* callDriveTool(executor, tools, connection, listTool, {
    q: `'${folderId}' in parents and trashed = false`,
    fields: 'nextPageToken, files(id, name, mimeType, modifiedTime, trashed)',
    pageSize: 100,
    spaces: 'drive',
    corpora: 'user',
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
    ...(pageToken === undefined ? {} : { pageToken }),
  })
  if (listed.kind !== 'ok') return listed
  const parsed = pageSchema.safeParse(listed.value)
  if (!parsed.success) return yield* unexpectedResponse()
  return { kind: 'page' as const, page: parsed.data }
})

const listAllFilesInFolder = Effect.fn('GoogleDriveSync.listFolder')(function* (
  executor: DriveExecutor,
  tools: readonly Tool[],
  connection: ConnectionName,
  folderId: string,
) {
  const files: z.infer<typeof fileSchema>[] = []
  let pageToken: string | undefined
  do {
    const page = yield* listFilePage(
      executor,
      tools,
      connection,
      folderId,
      pageToken,
    )
    if (page.kind !== 'page') return page
    files.push(...page.page.files)
    pageToken = page.page.nextPageToken
  } while (pageToken !== undefined)
  return { kind: 'files' as const, files }
})

const expandFolders = Effect.fn('GoogleDriveSync.expandFolders')(function* (
  executor: DriveExecutor,
  sourceIds: readonly string[],
) {
  const folders = new Set<string>()
  const queue = [...sourceIds]
  while (queue.length > 0) {
    const folderId = queue.shift()
    if (folderId === undefined || folders.has(folderId)) continue
    if (!isDriveFolderId(folderId)) {
      return yield* failed('Drive folder id is invalid.')
    }
    folders.add(folderId)
    let pageToken: string | undefined
    do {
      const listed = yield* listGoogleDriveFolders(executor, {
        parentId: folderId,
        ...(pageToken === undefined ? {} : { pageToken }),
      })
      if (listed.kind === 'unavailable') return listed
      for (const child of listed.page.folders) {
        if (!folders.has(child.id)) queue.push(child.id)
      }
      pageToken = listed.page.nextPageToken
    } while (pageToken !== undefined)
  }
  return { kind: 'folders' as const, folders: [...folders] }
})

const copyableFile = (file: z.infer<typeof fileSchema>) =>
  file.trashed !== true &&
  isCopyableDriveMimeType(file.mimeType) &&
  file.modifiedTime !== undefined

const decodeToolFileBytes = (
  value: unknown,
  schema: z.ZodType<{ data: string; byteLength: number }>,
) => {
  const file = schema.safeParse(value)
  if (!file.success) return undefined
  const bytes = Encoding.decodeBase64(file.data.data)
  if (
    Result.isFailure(bytes) ||
    bytes.success.byteLength !== file.data.byteLength
  ) {
    return undefined
  }
  return bytes.success
}

/** Lists Google Docs and Word `.docx` files in the chosen folders, including nested folders. */
export const listGoogleDriveSyncItems = Effect.fn('GoogleDriveSync.listItems')(
  function* (executor: DriveExecutor, sourceIds: readonly string[]) {
    if (sourceIds.length === 0) {
      return { kind: 'items' as const, items: [] as DriveSyncFile[] }
    }
    const expanded = yield* expandFolders(executor, sourceIds)
    if (expanded.kind === 'unavailable') return expanded

    const tools = yield* listTools(executor)
    const connection = firstConnection(tools)
    if (connection === undefined) return unavailable

    const items = new Map<string, DriveSyncFile>()
    for (const folderId of expanded.folders) {
      const listed = yield* listAllFilesInFolder(
        executor,
        tools,
        connection,
        folderId,
      )
      if (listed.kind !== 'files') return listed
      for (const file of listed.files) {
        if (!copyableFile(file) || file.modifiedTime === undefined) continue
        items.set(file.id, { itemId: file.id, version: file.modifiedTime })
      }
    }
    return { kind: 'items' as const, items: [...items.values()] }
  },
)

const readConnection = Effect.fn('GoogleDriveSync.readConnection')(function* (
  executor: DriveExecutor,
  tools: readonly Tool[],
  connection: ConnectionName,
  fileId: string,
  previousVersion?: string,
) {
  const metadata = yield* callDriveTool(
    executor,
    tools,
    connection,
    metadataTool,
    {
      fileId,
      fields: 'id,name,mimeType,modifiedTime,trashed',
      supportsAllDrives: true,
    },
  )
  if (metadata.kind !== 'ok') return metadata
  const parsed = metadataSchema.safeParse(metadata.value)
  if (!parsed.success || parsed.data.id !== fileId) {
    return yield* unexpectedResponse()
  }
  const { name, mimeType, modifiedTime, trashed } = parsed.data
  if (trashed || !isCopyableDriveMimeType(mimeType)) {
    return { kind: 'skip' } as const
  }
  if (previousVersion !== undefined && modifiedTime === previousVersion) {
    return { kind: 'skip' } as const
  }

  let text: string
  if (mimeType === googleDocMimeType) {
    const exported = yield* callDriveTool(
      executor,
      tools,
      connection,
      exportTool,
      { fileId, mimeType: textMimeType },
    )
    if (exported.kind !== 'ok') return exported
    const bytes = decodeToolFileBytes(exported.value, exportedFileSchema)
    if (bytes === undefined) return yield* unexpectedResponse()
    text = yield* Effect.try({
      try: () => new TextDecoder('utf-8', { fatal: true }).decode(bytes),
      catch: () =>
        new GoogleDriveSyncError({
          message: 'Google Drive returned invalid plain text.',
        }),
    })
  } else {
    const downloaded = yield* callDriveTool(
      executor,
      tools,
      connection,
      metadataTool,
      { fileId, alt: 'media', supportsAllDrives: true },
    )
    if (downloaded.kind !== 'ok') return downloaded
    const bytes = decodeToolFileBytes(downloaded.value, toolFileSchema)
    if (bytes === undefined) return yield* unexpectedResponse()
    text = yield* extractText(`${fileId}.docx`, bytes, FileFormat.Docx).pipe(
      Effect.mapError(
        () =>
          new GoogleDriveSyncError({
            message: 'Google Drive returned unreadable Word text.',
          }),
      ),
    )
  }
  const after = yield* callDriveTool(
    executor,
    tools,
    connection,
    metadataTool,
    {
      fileId,
      fields: 'id,modifiedTime',
      supportsAllDrives: true,
    },
  )
  if (after.kind !== 'ok') return after
  const version = versionSchema.safeParse(after.value)
  if (!version.success || version.data.id !== fileId) {
    return yield* unexpectedResponse()
  }
  if (version.data.modifiedTime !== modifiedTime) {
    return { kind: 'changed' } as const
  }
  return {
    kind: 'document' as const,
    label: removeEmails(name),
    body: removeEmails(text),
    version: modifiedTime,
  }
})

/** Reads one Google Doc or Word `.docx` as text through the member's personal Drive. */
export const readGoogleDriveSyncItem = Effect.fn('GoogleDriveSync.readItem')(
  function* (
    executor: DriveExecutor,
    input: { readonly fileId: string; readonly previousVersion?: string },
  ) {
    const tools = yield* listTools(executor)
    const connections = new Set(
      tools
        .filter((tool) => isDriveSyncTool(tool, metadataTool))
        .map((tool) => tool.connection),
    )
    let failure: GoogleDriveSyncError | undefined
    for (const connection of connections) {
      const result = yield* Effect.result(
        readConnection(
          executor,
          tools,
          connection,
          input.fileId,
          input.previousVersion,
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
