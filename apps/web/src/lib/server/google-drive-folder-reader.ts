import { Effect, Result, Schema } from 'effect'
import type { ConnectionName, Tool, ToolError } from '@executor-js/sdk/core'
import { z } from 'zod'
import {
  callPersonalGoogleDriveTool,
  googleDriveUnavailable,
  isGoogleDriveNotFoundError,
  isGoogleDriveQuotaError,
  isGoogleDriveUnavailableError,
  listPersonalGoogleDriveTools,
  personalGoogleDriveConnections,
  type GoogleDriveExecutor,
} from './google-drive-openapi'

const listTool = 'drive.files.list'
const metadataTool = 'drive.files.get'
const folderMimeType = 'application/vnd.google-apps.folder'
const googleDocMimeType = 'application/vnd.google-apps.document'
const wordDocxMimeType =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const folderIdPattern = /^[A-Za-z0-9_-]+$/
const maxParentWalk = 50

/** Google Docs and Word `.docx` files are the Drive copies C6 can turn into text. */
export const isCopyableDriveMimeType = (mimeType: string) =>
  mimeType === googleDocMimeType || mimeType === wordDocxMimeType

/** Drive folder ids are unquoted tokens, plus the My Drive alias `root`. */
export const isDriveFolderId = (value: string) =>
  value === 'root' || folderIdPattern.test(value)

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
  driveId: z.string().min(1).optional(),
  parents: z.array(z.string().regex(folderIdPattern)).optional(),
})

const googleDriveMissing = { kind: 'missing' } as const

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

const mapProviderError = (error: ToolError) => {
  if (isGoogleDriveQuotaError(error)) {
    return failed('Google Drive quota exceeded.')
  }
  if (isGoogleDriveNotFoundError(error)) {
    return Effect.succeed(googleDriveMissing)
  }
  if (isGoogleDriveUnavailableError(error)) {
    return Effect.succeed(googleDriveUnavailable)
  }
  return failed('Google Drive request failed.')
}

const callDriveTool = (
  executor: Pick<GoogleDriveExecutor, 'execute'>,
  tools: readonly Tool[],
  connection: ConnectionName,
  toolName: typeof listTool | typeof metadataTool,
  args: unknown,
) =>
  callPersonalGoogleDriveTool(
    executor,
    tools,
    connection,
    toolName,
    args,
    failed,
    mapProviderError,
  )

const listPage = Effect.fn('GoogleDrive.listConnectionPage')(function* <
  T extends { files: readonly unknown[]; nextPageToken?: string },
>(
  executor: GoogleDriveExecutor,
  tools: readonly Tool[],
  connection: ConnectionName,
  query: string,
  schema: z.ZodType<T>,
  pageToken?: string,
) {
  const listed = yield* callDriveTool(executor, tools, connection, listTool, {
    q: query,
    fields: 'nextPageToken, files(id, name, mimeType, trashed)',
    pageSize: 100,
    spaces: 'drive',
    corpora: 'user',
    includeItemsFromAllDrives: false,
    ...(pageToken === undefined ? {} : { pageToken }),
  })
  if (listed.kind !== 'ok') return listed
  const parsed = schema.safeParse(listed.value)
  if (!parsed.success) return yield* unexpectedResponse()
  return { kind: 'page' as const, page: parsed.data }
})

const firstReady = Effect.fn('GoogleDrive.firstReady')(function* <
  A extends { readonly kind: string },
>(
  executor: GoogleDriveExecutor,
  toolName: typeof listTool | typeof metadataTool,
  attempt: (
    tools: readonly Tool[],
    connection: ConnectionName,
  ) => Effect.Effect<
    A | typeof googleDriveUnavailable | typeof googleDriveMissing,
    GoogleDriveFolderListError
  >,
) {
  const tools = yield* listPersonalGoogleDriveTools(
    executor,
    (message) => new GoogleDriveFolderListError({ message }),
  )
  let failure: GoogleDriveFolderListError | undefined
  for (const connection of personalGoogleDriveConnections(tools, toolName)) {
    const result = yield* Effect.result(attempt(tools, connection))
    if (Result.isFailure(result)) {
      failure ??= result.failure
    } else if (result.success.kind !== 'unavailable') {
      return result.success
    }
  }
  return failure ? yield* failure : googleDriveUnavailable
})

type DriveMetadataCache = Map<string, z.infer<typeof metadataSchema>>

const readMetadata = Effect.fn('GoogleDrive.readMetadata')(function* (
  executor: GoogleDriveExecutor,
  tools: readonly Tool[],
  connection: ConnectionName,
  fileId: string,
  cache?: DriveMetadataCache,
) {
  const cached = cache?.get(fileId)
  if (cached !== undefined) {
    return { kind: 'metadata' as const, metadata: cached }
  }
  const read = yield* callDriveTool(executor, tools, connection, metadataTool, {
    fileId,
    fields: 'id,mimeType,parents,trashed,driveId',
    supportsAllDrives: true,
  })
  if (read.kind !== 'ok') return read
  const parsed = metadataSchema.safeParse(read.value)
  if (!parsed.success || (fileId !== 'root' && parsed.data.id !== fileId)) {
    return yield* unexpectedResponse()
  }
  cache?.set(fileId, parsed.data)
  cache?.set(parsed.data.id, parsed.data)
  return { kind: 'metadata' as const, metadata: parsed.data }
})

const resolveTopLevelFolder = Effect.fn('GoogleDrive.resolveTopLevel')(
  function* (
    executor: GoogleDriveExecutor,
    tools: readonly Tool[],
    connection: ConnectionName,
    folderId: string,
    myDriveId: string,
    cache: DriveMetadataCache,
  ) {
    let currentId = folderId
    const seen = new Set<string>()
    for (let depth = 0; depth < maxParentWalk; depth += 1) {
      if (seen.has(currentId)) {
        return yield* failed('Drive folder parent cycle.')
      }
      seen.add(currentId)
      const read = yield* readMetadata(
        executor,
        tools,
        connection,
        currentId,
        cache,
      )
      if (read.kind !== 'metadata') return read
      if (read.metadata.driveId !== undefined) {
        return { kind: 'outside' as const }
      }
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
    executor: GoogleDriveExecutor,
    input: { readonly parentId: string; readonly pageToken?: string },
  ) {
    if (!isDriveFolderId(input.parentId)) {
      return yield* failed('Drive folder id is invalid.')
    }
    return yield* firstReady(executor, listTool, (tools, connection) =>
      listPage(
        executor,
        tools,
        connection,
        `'${input.parentId}' in parents and mimeType = '${folderMimeType}' and trashed = false`,
        folderPageSchema,
        input.pageToken,
      ).pipe(
        Effect.map((listed) =>
          listed.kind !== 'page'
            ? listed
            : {
                kind: 'page' as const,
                page: {
                  folders: listed.page.files
                    .filter((file) => file.trashed !== true)
                    .map((file) => ({ id: file.id, name: file.name })),
                  ...(listed.page.nextPageToken === undefined
                    ? {}
                    : { nextPageToken: listed.page.nextPageToken }),
                },
              },
        ),
      ),
    )
  },
)

/**
 * Lists child folders and files of one personal Drive folder for the picker.
 * Files stay display-only. Garden copies Google Docs and Word `.docx` files.
 */
export const listGoogleDriveFolderContents = Effect.fn(
  'GoogleDrive.listFolderContents',
)(function* (
  executor: GoogleDriveExecutor,
  input: { readonly parentId: string; readonly pageToken?: string },
) {
  if (!isDriveFolderId(input.parentId)) {
    return yield* failed('Drive folder id is invalid.')
  }
  return yield* firstReady(executor, listTool, (tools, connection) =>
    listPage(
      executor,
      tools,
      connection,
      `'${input.parentId}' in parents and trashed = false`,
      contentsPageSchema,
      input.pageToken,
    ).pipe(
      Effect.map((listed) => {
        if (listed.kind !== 'page') return listed
        const folders: DriveFolder[] = []
        const files: DriveFolderFile[] = []
        for (const child of listed.page.files) {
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
            ...(listed.page.nextPageToken === undefined
              ? {}
              : { nextPageToken: listed.page.nextPageToken }),
          },
        }
      }),
    ),
  )
})

/**
 * Maps chosen folders to the My Drive child that contains them, so the picker
 * can mark a collapsed top-level folder that has a nested choice.
 */
export const resolveGoogleDriveTopLevelFolders = Effect.fn(
  'GoogleDrive.resolveTopLevelFolders',
)(function* (executor: GoogleDriveExecutor, folderIds: readonly string[]) {
  const uniqueIds = [...new Set(folderIds.filter((id) => id !== 'root'))]
  if (uniqueIds.length === 0) {
    return { kind: 'resolved' as const, folders: [] }
  }
  if (uniqueIds.some((id) => !isDriveFolderId(id))) {
    return yield* failed('Drive folder id is invalid.')
  }

  return yield* firstReady(executor, metadataTool, (tools, connection) =>
    Effect.gen(function* () {
      const cache: DriveMetadataCache = new Map()
      const myDrive = yield* readMetadata(
        executor,
        tools,
        connection,
        'root',
        cache,
      )
      if (myDrive.kind !== 'metadata') return myDrive
      const folders: DriveTopLevelFolder[] = []
      for (const folderId of uniqueIds) {
        const topLevel = yield* resolveTopLevelFolder(
          executor,
          tools,
          connection,
          folderId,
          myDrive.metadata.id,
          cache,
        )
        if (topLevel.kind === 'unavailable') return topLevel
        if (topLevel.kind !== 'resolved') continue
        folders.push({
          folderId,
          topLevelFolderId: topLevel.topLevelFolderId,
        })
      }
      return { kind: 'resolved' as const, folders }
    }),
  )
})

/**
 * Keeps folder ids that sit under My Drive. Shared-drive folders and missing
 * ids are dropped so a save cannot copy outside the picker scope.
 */
export const confirmGoogleDriveMyDriveFolders = Effect.fn(
  'GoogleDrive.confirmMyDriveFolders',
)(function* (executor: GoogleDriveExecutor, folderIds: readonly string[]) {
  const uniqueIds = [...new Set(folderIds)]
  if (uniqueIds.some((id) => !isDriveFolderId(id))) {
    return yield* failed('Drive folder id is invalid.')
  }
  if (uniqueIds.length === 0) {
    return { kind: 'confirmed' as const, folderIds: [] as string[] }
  }

  return yield* firstReady(executor, metadataTool, (tools, connection) =>
    Effect.gen(function* () {
      const cache: DriveMetadataCache = new Map()
      const myDrive = yield* readMetadata(
        executor,
        tools,
        connection,
        'root',
        cache,
      )
      if (myDrive.kind !== 'metadata') return myDrive
      const confirmed: string[] = []
      for (const folderId of uniqueIds) {
        if (folderId === 'root') {
          confirmed.push(folderId)
          continue
        }
        const read = yield* readMetadata(
          executor,
          tools,
          connection,
          folderId,
          cache,
        )
        if (read.kind === 'unavailable') return read
        if (read.kind !== 'metadata') continue
        if (
          read.metadata.trashed === true ||
          read.metadata.driveId !== undefined ||
          read.metadata.mimeType !== folderMimeType
        ) {
          continue
        }
        const topLevel = yield* resolveTopLevelFolder(
          executor,
          tools,
          connection,
          folderId,
          myDrive.metadata.id,
          cache,
        )
        if (topLevel.kind === 'unavailable') return topLevel
        if (topLevel.kind === 'resolved') confirmed.push(folderId)
      }
      return { kind: 'confirmed' as const, folderIds: confirmed }
    }),
  )
})
