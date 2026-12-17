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
const metadataTool = 'drive.files.get'
const folderMimeType = 'application/vnd.google-apps.folder'
const googleDocMimeType = 'application/vnd.google-apps.document'
const wordDocxMimeType =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

/** Google Docs and Word `.docx` files are the Drive copies C6 can turn into text. */
export const isCopyableDriveMimeType = (mimeType: string) =>
  mimeType === googleDocMimeType || mimeType === wordDocxMimeType

const unavailable = { kind: 'unavailable' } as const
const folderIdPattern = /^[A-Za-z0-9_-]+$/
const maxParentWalk = 50

const folderSchema = z.object({
  id: z.string().regex(folderIdPattern),
  name: z.string(),
  mimeType: z.literal(folderMimeType),
  trashed: z.boolean().optional(),
})

const childSchema = z.object({
  id: z.string().regex(folderIdPattern),
  name: z.string(),
  mimeType: z.string().min(1),
  trashed: z.boolean().optional(),
})

const folderPageSchema = z.object({
  files: z.array(folderSchema).default([]),
  nextPageToken: z.string().min(1).optional(),
})

const contentsPageSchema = z.object({
  files: z.array(childSchema).default([]),
  nextPageToken: z.string().min(1).optional(),
})

const metadataSchema = z.object({
  id: z.string().regex(folderIdPattern),
  mimeType: z.string().min(1),
  trashed: z.boolean().optional(),
  parents: z.array(z.string().regex(folderIdPattern)).optional(),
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

type DriveToolName = typeof listTool | typeof metadataTool

type DriveToolOutcome =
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

export type DriveFolderFile = {
  readonly id: string
  readonly name: string
  readonly copyable: boolean
}

export type DriveFolderPage = {
  readonly folders: readonly DriveFolder[]
  readonly nextPageToken?: string
}

export type DriveFolderContentsPage = {
  readonly folders: readonly DriveFolder[]
  readonly files: readonly DriveFolderFile[]
  readonly nextPageToken?: string
}

export type DriveTopLevelFolder = {
  readonly folderId: string
  readonly topLevelFolderId: string
}

const failed = (message: string) =>
  Effect.fail(new GoogleDriveFolderListError({ message }))

const unexpectedResponse = () =>
  failed('Google Drive returned an unexpected response.')

/** Drive folder ids are unquoted tokens, plus the My Drive alias `root`. */
export const isDriveFolderId = (value: string) =>
  value === 'root' || folderIdPattern.test(value)

const isPersonalDriveTool = (tool: Tool, name: DriveToolName) =>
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

const callDriveTool = Effect.fn('GoogleDrive.call')(function* (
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
      isPersonalDriveTool(candidate, toolName),
  )
  if (!tool) return unavailable

  return yield* executor.execute(tool.address, args).pipe(
    Effect.matchEffect({
      onFailure: mapExecuteError,
      onSuccess: (
        result,
      ): Effect.Effect<DriveToolOutcome, GoogleDriveFolderListError> => {
        if (!isToolResult(result)) return unexpectedResponse()
        return result.ok
          ? Effect.succeed({ kind: 'ok', value: result.data } as const)
          : mapProviderError(result.error)
      },
    }),
  )
})

const listPersonalDriveTools = (executor: DriveExecutor) =>
  executor.tools
    .list({ integration, owner: 'user', includeBlocked: true })
    .pipe(
      Effect.mapError(
        () =>
          new GoogleDriveFolderListError({
            message: 'Google Drive tools could not be listed.',
          }),
      ),
    )

const listConnections = (tools: readonly Tool[], toolName: DriveToolName) => [
  ...new Set(
    tools
      .filter((tool) => isPersonalDriveTool(tool, toolName))
      .map((tool) => tool.connection),
  ),
]

const listConnectionFolders = Effect.fn('GoogleDrive.listConnectionFolders')(
  function* (
    executor: DriveExecutor,
    tools: readonly Tool[],
    connection: ConnectionName,
    parentId: string,
    pageToken?: string,
  ) {
    const listed = yield* callDriveTool(executor, tools, connection, listTool, {
      q: `'${parentId}' in parents and mimeType = '${folderMimeType}' and trashed = false`,
      fields: 'nextPageToken, files(id, name, mimeType, trashed)',
      pageSize: 100,
      spaces: 'drive',
      corpora: 'user',
      ...(pageToken === undefined ? {} : { pageToken }),
    })
    if (listed.kind === 'unavailable') return listed

    const parsed = folderPageSchema.safeParse(listed.value)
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

const listConnectionContents = Effect.fn('GoogleDrive.listConnectionContents')(
  function* (
    executor: DriveExecutor,
    tools: readonly Tool[],
    connection: ConnectionName,
    parentId: string,
    pageToken?: string,
  ) {
    const listed = yield* callDriveTool(executor, tools, connection, listTool, {
      q: `'${parentId}' in parents and trashed = false`,
      fields: 'nextPageToken, files(id, name, mimeType, trashed)',
      pageSize: 100,
      spaces: 'drive',
      corpora: 'user',
      ...(pageToken === undefined ? {} : { pageToken }),
    })
    if (listed.kind === 'unavailable') return listed

    const parsed = contentsPageSchema.safeParse(listed.value)
    if (!parsed.success) return yield* unexpectedResponse()

    const folders: DriveFolder[] = []
    const files: DriveFolderFile[] = []
    for (const child of parsed.data.files) {
      if (child.trashed === true) continue
      if (child.mimeType === folderMimeType) {
        folders.push({ id: child.id, name: child.name })
        continue
      }
      files.push({
        id: child.id,
        name: child.name,
        copyable: isCopyableDriveMimeType(child.mimeType),
      })
    }

    return {
      kind: 'page' as const,
      page: {
        folders,
        files,
        ...(parsed.data.nextPageToken === undefined
          ? {}
          : { nextPageToken: parsed.data.nextPageToken }),
      },
    }
  },
)

const readMetadata = Effect.fn('GoogleDrive.readMetadata')(function* (
  executor: DriveExecutor,
  tools: readonly Tool[],
  connection: ConnectionName,
  fileId: string,
) {
  const read = yield* callDriveTool(executor, tools, connection, metadataTool, {
    fileId,
    fields: 'id,mimeType,parents,trashed',
    supportsAllDrives: true,
  })
  if (read.kind === 'unavailable') return read
  const parsed = metadataSchema.safeParse(read.value)
  if (!parsed.success || (fileId !== 'root' && parsed.data.id !== fileId)) {
    return yield* unexpectedResponse()
  }
  return { kind: 'metadata' as const, metadata: parsed.data }
})

const resolveTopLevelFolder = Effect.fn('GoogleDrive.resolveTopLevel')(
  function* (
    executor: DriveExecutor,
    tools: readonly Tool[],
    connection: ConnectionName,
    folderId: string,
    myDriveId: string,
  ) {
    let currentId = folderId
    const seen = new Set<string>()
    for (let depth = 0; depth < maxParentWalk; depth += 1) {
      if (seen.has(currentId)) {
        return yield* failed('Drive folder parent cycle.')
      }
      seen.add(currentId)
      const read = yield* readMetadata(executor, tools, connection, currentId)
      if (read.kind === 'unavailable') return read
      const parents = read.metadata.parents ?? []
      if (parents.includes('root') || parents.includes(myDriveId)) {
        return { kind: 'resolved' as const, topLevelFolderId: currentId }
      }
      const parentId = parents[0]
      if (parentId === undefined) {
        return { kind: 'resolved' as const, topLevelFolderId: currentId }
      }
      currentId = parentId
    }
    return yield* failed('Drive folder parent walk exceeded its bound.')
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

    const tools = yield* listPersonalDriveTools(executor)
    const connections = listConnections(tools, listTool)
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

/**
 * Lists child folders and files of one personal Drive folder for the picker.
 * Files stay display-only. Garden copies Google Docs and Word `.docx` files.
 */
export const listGoogleDriveFolderContents = Effect.fn(
  'GoogleDrive.listFolderContents',
)(function* (
  executor: DriveExecutor,
  input: { readonly parentId: string; readonly pageToken?: string },
) {
  if (!isDriveFolderId(input.parentId)) {
    return yield* failed('Drive folder id is invalid.')
  }

  const tools = yield* listPersonalDriveTools(executor)
  const connections = listConnections(tools, listTool)
  let failure: GoogleDriveFolderListError | undefined
  for (const connection of connections) {
    const result = yield* Effect.result(
      listConnectionContents(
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
})

/**
 * Maps chosen folders to the My Drive child that contains them, so the picker
 * can mark a collapsed top-level folder that has a nested choice.
 */
export const resolveGoogleDriveTopLevelFolders = Effect.fn(
  'GoogleDrive.resolveTopLevelFolders',
)(function* (executor: DriveExecutor, folderIds: readonly string[]) {
  const uniqueIds = [...new Set(folderIds.filter((id) => id !== 'root'))]
  if (uniqueIds.length === 0) {
    return { kind: 'resolved' as const, folders: [] }
  }
  if (uniqueIds.some((id) => !isDriveFolderId(id))) {
    return yield* failed('Drive folder id is invalid.')
  }

  const tools = yield* listPersonalDriveTools(executor)
  const connections = listConnections(tools, metadataTool)
  let failure: GoogleDriveFolderListError | undefined
  for (const connection of connections) {
    const resolved = yield* Effect.result(
      Effect.gen(function* () {
        const myDrive = yield* readMetadata(executor, tools, connection, 'root')
        if (myDrive.kind === 'unavailable') return myDrive

        const folders: DriveTopLevelFolder[] = []
        for (const folderId of uniqueIds) {
          const topLevel = yield* resolveTopLevelFolder(
            executor,
            tools,
            connection,
            folderId,
            myDrive.metadata.id,
          )
          if (topLevel.kind === 'unavailable') return topLevel
          folders.push({
            folderId,
            topLevelFolderId: topLevel.topLevelFolderId,
          })
        }
        return { kind: 'resolved' as const, folders }
      }),
    )
    if (Result.isFailure(resolved)) {
      failure ??= resolved.failure
    } else if (resolved.success.kind !== 'unavailable') {
      return resolved.success
    }
  }
  return failure ? yield* failure : unavailable
})
