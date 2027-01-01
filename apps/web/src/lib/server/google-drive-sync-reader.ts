import { extractText, FileFormat } from '@garden/brain/services/extractor'
import { Effect, Encoding, Result, Schema } from 'effect'
import type { ConnectionName, Tool, ToolError } from '@executor-js/sdk/core'
import { z } from 'zod'
import {
  callPersonalGoogleDriveTool,
  googleDriveUnavailable,
  googleDriveErrorReasons,
  isGoogleDriveAuthError,
  isGoogleDriveNotFoundError,
  isGoogleDriveQuotaError,
  listPersonalGoogleDriveTools,
  personalGoogleDriveConnections,
  type GoogleDriveExecutor,
} from './google-drive-openapi'
import {
  confirmGoogleDriveMyDriveFolders,
  isCopyableDriveMimeType,
  isDriveFolderId,
  listGoogleDriveFolders,
} from './google-drive-folder-reader'
import { removeEmails } from './meeting-source/plan'

const listTool = 'drive.files.list'
const metadataTool = 'drive.files.get'
const exportTool = 'drive.files.export'
const googleDocMimeType = 'application/vnd.google-apps.document'
const textMimeType = 'text/plain'

const fileSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  mimeType: z.string(),
  version: z.string().min(1).optional(),
  modifiedTime: z.iso.datetime({ offset: true }).optional(),
  size: z.string().regex(/^\d+$/).optional(),
  driveId: z.string().min(1).optional(),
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
  version: z.string().min(1).optional(),
  modifiedTime: z.iso.datetime({ offset: true }),
  size: z.string().regex(/^\d+$/).optional(),
  driveId: z.string().min(1).optional(),
  parents: z.array(z.string().min(1)).optional(),
  trashed: z.boolean(),
})

const versionSchema = metadataSchema.pick({ id: true, modifiedTime: true })

/** Matches the Brain meeting-notes request bound for one stored document. */
const maxDocxBytes = 16 * 1024 * 1024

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
  | { readonly kind: 'failed' }
  | typeof googleDriveUnavailable

const failed = (message: string) =>
  Effect.fail(new GoogleDriveSyncError({ message }))

const unexpectedResponse = () =>
  failed('Google Drive returned an unexpected response.')

const mapProviderError = (
  toolName: string,
  error: ToolError,
  previousVersion?: string,
) => {
  if (
    toolName === exportTool &&
    googleDriveErrorReasons(error).reasons.includes('exportSizeLimitExceeded')
  ) {
    return Effect.succeed(
      previousVersion === undefined
        ? ({ kind: 'skip' } as const)
        : ({ kind: 'failed' } as const),
    )
  }
  if (isGoogleDriveQuotaError(error)) {
    return failed('Google Drive quota exceeded.')
  }
  if (isGoogleDriveNotFoundError(error)) {
    return Effect.succeed({ kind: 'skip' } as const)
  }
  if (isGoogleDriveAuthError(error)) {
    return Effect.succeed(googleDriveUnavailable)
  }
  // A non-quota 403 on one file is a per-file miss. Listing still treats 403
  // as reconnect, because the whole folder walk cannot continue.
  if (error.status === 403) {
    return toolName === listTool
      ? Effect.succeed(googleDriveUnavailable)
      : Effect.succeed({ kind: 'failed' } as const)
  }
  // One unexpected file error must not stop the rest of the copy.
  if (toolName !== listTool) {
    return Effect.succeed({ kind: 'failed' } as const)
  }
  return failed('Google Drive request failed.')
}

const callDriveTool = (
  executor: Pick<GoogleDriveExecutor, 'execute'>,
  tools: readonly Tool[],
  connection: ConnectionName,
  toolName: typeof listTool | typeof metadataTool | typeof exportTool,
  args: unknown,
  previousVersion?: string,
) =>
  callPersonalGoogleDriveTool(
    executor,
    tools,
    connection,
    toolName,
    args,
    failed,
    (error) => mapProviderError(toolName, error, previousVersion),
  )

const listTools = (executor: GoogleDriveExecutor) =>
  listPersonalGoogleDriveTools(
    executor,
    (message) => new GoogleDriveSyncError({ message }),
  )

const listFilePage = Effect.fn('GoogleDriveSync.listPage')(function* (
  executor: GoogleDriveExecutor,
  tools: readonly Tool[],
  connection: ConnectionName,
  folderId: string,
  pageToken?: string,
) {
  const listed = yield* callDriveTool(executor, tools, connection, listTool, {
    q: `'${folderId}' in parents and trashed = false`,
    fields:
      'nextPageToken, files(id, name, mimeType, modifiedTime, size, trashed, driveId)',
    pageSize: 100,
    spaces: 'drive',
    corpora: 'user',
    includeItemsFromAllDrives: false,
    ...(pageToken === undefined ? {} : { pageToken }),
  })
  if (listed.kind !== 'ok') return listed
  const parsed = pageSchema.safeParse(listed.value)
  if (!parsed.success) return yield* unexpectedResponse()
  return { kind: 'page' as const, page: parsed.data }
})

const listAllFilesInFolder = Effect.fn('GoogleDriveSync.listFolder')(function* (
  executor: GoogleDriveExecutor,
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
    if (page.kind === 'skip') return { kind: 'files' as const, files: [] }
    if (page.kind !== 'page') return page
    files.push(...page.page.files)
    pageToken = page.page.nextPageToken
  } while (pageToken !== undefined)
  return { kind: 'files' as const, files }
})

const expandFolders = Effect.fn('GoogleDriveSync.expandFolders')(function* (
  executor: GoogleDriveExecutor,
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
      if (listed.kind !== 'page') break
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
  file.driveId === undefined &&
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
  function* (executor: GoogleDriveExecutor, sourceIds: readonly string[]) {
    if (sourceIds.length === 0) {
      return { kind: 'items' as const, items: [] as DriveSyncFile[] }
    }
    const confirmed = yield* confirmGoogleDriveMyDriveFolders(
      executor,
      sourceIds,
    )
    if (confirmed.kind === 'unavailable') return confirmed
    if (confirmed.kind !== 'confirmed' || confirmed.folderIds.length === 0) {
      return { kind: 'items' as const, items: [] as DriveSyncFile[] }
    }
    const expanded = yield* expandFolders(executor, confirmed.folderIds)
    if (expanded.kind === 'unavailable') return expanded

    const tools = yield* listTools(executor)
    const connection = personalGoogleDriveConnections(tools, listTool)[0]
    if (connection === undefined) return googleDriveUnavailable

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
  executor: GoogleDriveExecutor,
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
      fields: 'id,name,mimeType,modifiedTime,size,driveId,parents,trashed',
    },
    previousVersion,
  )
  if (metadata.kind !== 'ok') return metadata
  const parsed = metadataSchema.safeParse(metadata.value)
  if (!parsed.success || parsed.data.id !== fileId) {
    return yield* unexpectedResponse()
  }
  const { name, mimeType, modifiedTime, size, driveId, trashed } = parsed.data
  if (trashed || driveId !== undefined || !isCopyableDriveMimeType(mimeType)) {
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
      previousVersion,
    )
    if (exported.kind !== 'ok') return exported
    const bytes = decodeToolFileBytes(exported.value, exportedFileSchema)
    if (bytes === undefined) return { kind: 'failed' } as const
    const decoded = yield* Effect.result(
      Effect.try({
        try: () => new TextDecoder('utf-8', { fatal: true }).decode(bytes),
        catch: () =>
          new GoogleDriveSyncError({
            message: 'Google Drive returned invalid plain text.',
          }),
      }),
    )
    if (Result.isFailure(decoded)) return { kind: 'failed' } as const
    text = decoded.success
  } else {
    const bytesLength = size === undefined ? undefined : Number(size)
    if (bytesLength === undefined || bytesLength > maxDocxBytes) {
      return { kind: 'failed' } as const
    }
    const downloaded = yield* callDriveTool(
      executor,
      tools,
      connection,
      metadataTool,
      { fileId, alt: 'media' },
      previousVersion,
    )
    if (downloaded.kind !== 'ok') return downloaded
    const bytes = decodeToolFileBytes(downloaded.value, toolFileSchema)
    if (bytes === undefined) return { kind: 'failed' } as const
    const extracted = yield* Effect.result(
      extractText(`${fileId}.docx`, bytes, FileFormat.Docx),
    )
    if (Result.isFailure(extracted)) return { kind: 'failed' } as const
    text = extracted.success
  }
  const after = yield* callDriveTool(
    executor,
    tools,
    connection,
    metadataTool,
    {
      fileId,
      fields: 'id,modifiedTime',
    },
    previousVersion,
  )
  if (after.kind !== 'ok') return after
  const next = versionSchema.safeParse(after.value)
  if (!next.success || next.data.id !== fileId) {
    return yield* unexpectedResponse()
  }
  if (next.data.modifiedTime !== modifiedTime) {
    return { kind: 'changed' } as const
  }
  return {
    kind: 'document' as const,
    label: name,
    body: removeEmails(text),
    version: modifiedTime,
  }
})

const maxParentWalk = 50

const retainConnection = Effect.fn('GoogleDriveSync.retainConnection')(
  function* (
    executor: GoogleDriveExecutor,
    tools: readonly Tool[],
    connection: ConnectionName,
    fileId: string,
    sourceIds: readonly string[],
  ) {
    const metadata = yield* callDriveTool(
      executor,
      tools,
      connection,
      metadataTool,
      {
        fileId,
        fields: 'id,mimeType,modifiedTime,driveId,parents,trashed',
        supportsAllDrives: true,
      },
    )
    if (metadata.kind === 'skip') {
      return { kind: 'retention' as const, retention: 'drop' as const }
    }
    if (metadata.kind !== 'ok') return metadata
    const parsed = metadataSchema
      .pick({
        id: true,
        mimeType: true,
        modifiedTime: true,
        driveId: true,
        parents: true,
        trashed: true,
      })
      .safeParse(metadata.value)
    if (!parsed.success || parsed.data.id !== fileId) {
      return yield* unexpectedResponse()
    }
    if (
      parsed.data.trashed ||
      parsed.data.driveId !== undefined ||
      !isCopyableDriveMimeType(parsed.data.mimeType)
    ) {
      return { kind: 'retention' as const, retention: 'drop' as const }
    }

    const selected = new Set(sourceIds)
    let myDriveId: string | undefined
    if (selected.has('root')) {
      const myDrive = yield* callDriveTool(
        executor,
        tools,
        connection,
        metadataTool,
        {
          fileId: 'root',
          fields: 'id,mimeType,modifiedTime,driveId,parents,trashed',
        },
      )
      if (myDrive.kind !== 'ok') return myDrive
      const myDriveParsed = metadataSchema
        .pick({ id: true })
        .safeParse(myDrive.value)
      if (!myDriveParsed.success) return yield* unexpectedResponse()
      myDriveId = myDriveParsed.data.id
    }
    let parents = parsed.data.parents ?? []
    const seen = new Set<string>([fileId])
    for (let depth = 0; depth < maxParentWalk; depth += 1) {
      if (parents.some((parentId) => selected.has(parentId))) {
        return { kind: 'retention' as const, retention: 'keep' as const }
      }
      if (
        selected.has('root') &&
        (parents.includes('root') ||
          (myDriveId !== undefined && parents.includes(myDriveId)))
      ) {
        return { kind: 'retention' as const, retention: 'keep' as const }
      }
      const parentId = parents[0]
      if (parentId === undefined || seen.has(parentId)) {
        return { kind: 'retention' as const, retention: 'drop' as const }
      }
      seen.add(parentId)
      const parent = yield* callDriveTool(
        executor,
        tools,
        connection,
        metadataTool,
        {
          fileId: parentId,
          fields: 'id,mimeType,modifiedTime,driveId,parents,trashed',
          supportsAllDrives: true,
        },
      )
      if (parent.kind === 'skip') {
        return { kind: 'retention' as const, retention: 'drop' as const }
      }
      if (parent.kind !== 'ok') return parent
      const parentParsed = metadataSchema
        .pick({
          id: true,
          mimeType: true,
          modifiedTime: true,
          driveId: true,
          parents: true,
          trashed: true,
        })
        .safeParse(parent.value)
      if (!parentParsed.success || parentParsed.data.id !== parentId) {
        return yield* unexpectedResponse()
      }
      if (parentParsed.data.driveId !== undefined) {
        return { kind: 'retention' as const, retention: 'drop' as const }
      }
      parents = parentParsed.data.parents ?? []
    }
    return { kind: 'retention' as const, retention: 'unknown' as const }
  },
)

/** True when a previously copied file still sits under the chosen folders. */
export const retainsGoogleDriveSyncItem = Effect.fn(
  'GoogleDriveSync.retainsItem',
)(function* (
  executor: GoogleDriveExecutor,
  input: { readonly fileId: string; readonly sourceIds: readonly string[] },
) {
  const tools = yield* listTools(executor)
  let failure: GoogleDriveSyncError | undefined
  for (const connection of personalGoogleDriveConnections(
    tools,
    metadataTool,
  )) {
    const result = yield* Effect.result(
      retainConnection(
        executor,
        tools,
        connection,
        input.fileId,
        input.sourceIds,
      ),
    )
    if (Result.isFailure(result)) {
      failure ??= result.failure
    } else if (result.success.kind !== 'unavailable') {
      return result.success
    }
  }
  return failure ? yield* failure : googleDriveUnavailable
})

/** Reads one Google Doc or Word `.docx` as text through the member's personal Drive. */
export const readGoogleDriveSyncItem = Effect.fn('GoogleDriveSync.readItem')(
  function* (
    executor: GoogleDriveExecutor,
    input: { readonly fileId: string; readonly previousVersion?: string },
  ) {
    const tools = yield* listTools(executor)
    let failure: GoogleDriveSyncError | undefined
    for (const connection of personalGoogleDriveConnections(
      tools,
      metadataTool,
    )) {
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
    return failure ? yield* failure : googleDriveUnavailable
  },
)
