import { Buffer } from 'node:buffer'
import {
  ConnectionName,
  ConnectionNotFoundError,
  CredentialResolutionError,
  IntegrationSlug,
  ToolAddress,
  ToolBlockedError,
  ToolInvocationError,
  ToolName,
  ToolNotFoundError,
  ToolResult,
  type ExecuteError,
  type Tool,
} from '@executor-js/sdk/core'
import { Effect } from 'effect'
import { describe, expect, it, vi } from 'vitest'
import {
  GoogleDriveReadError,
  readGoogleDriveNotes,
} from './google-drive-reader'

const integration = IntegrationSlug.make('google_drive')
const connection = ConnectionName.make('personal')
const fileId = 'drive-file'
const modifiedTime = '2026-12-07T12:00:00Z'
const metadata = {
  id: fileId,
  name: 'Planning - Notes by Gemini',
  mimeType: 'application/vnd.google-apps.document',
  modifiedTime,
  trashed: false,
}
const text = 'Décisions 📝\n次の手順\n'

function tool(
  name: string,
  owner: Tool['owner'] = 'user',
  toolIntegration = integration,
): Tool {
  return {
    address: ToolAddress.make(
      `tools.${toolIntegration}.${owner}.${connection}.${name}`,
    ),
    connection,
    description: '',
    integration: toolIntegration,
    name: ToolName.make(name),
    owner,
    pluginId: 'openapi',
  }
}

const getTool = tool('drive.files.get')
const exportTool = tool('drive.files.export')
const exported = ToolResult.ok({
  _tag: 'ToolFile',
  mimeType: 'text/plain; charset=utf-8',
  encoding: 'base64',
  data: Buffer.from(text).toString('base64'),
  byteLength: Buffer.byteLength(text),
})

function driveExecutor(
  get: Effect.Effect<unknown, ExecuteError> = Effect.succeed(
    ToolResult.ok(metadata),
  ),
  exportFile: Effect.Effect<unknown, ExecuteError> = Effect.succeed(exported),
  tools: readonly Tool[] = [getTool, exportTool],
) {
  return {
    tools: { list: vi.fn(() => Effect.succeed(tools)) },
    execute: vi.fn((address: ToolAddress) =>
      address === getTool.address ? get : exportFile,
    ),
  }
}

describe('Google Drive notes reader', () => {
  it.each(['drive.files.update', 'drive.files.delete', 'drive.files.list'])(
    'refuses %s even when the member has the tool',
    async (name) => {
      const executor = driveExecutor(undefined, undefined, [tool(name)])
      await expect(
        Effect.runPromise(readGoogleDriveNotes(executor, { fileId })),
      ).resolves.toEqual({ kind: 'unavailable' })
      expect(executor.execute).not.toHaveBeenCalled()
    },
  )

  it('ignores workspace-owned tools and tools from other integrations', async () => {
    const executor = driveExecutor(undefined, undefined, [
      tool(getTool.name, 'org'),
      tool(exportTool.name, 'org'),
      tool(getTool.name, 'user', IntegrationSlug.make('google_gmail')),
      tool(exportTool.name, 'user', IntegrationSlug.make('google_gmail')),
    ])

    await expect(
      Effect.runPromise(readGoogleDriveNotes(executor, { fileId })),
    ).resolves.toEqual({ kind: 'unavailable' })
    expect(executor.execute).not.toHaveBeenCalled()
  })

  it.each([null, '2026-12-06T12:00:00Z'])(
    'exports UTF-8 text and returns the pre-export timestamp for known time %s',
    async (lastModifiedTime) => {
      const executor = driveExecutor()

      await expect(
        Effect.runPromise(
          readGoogleDriveNotes(executor, { fileId, lastModifiedTime }),
        ),
      ).resolves.toEqual({
        kind: 'notes',
        text,
        name: metadata.name,
        modifiedTime,
      })
      expect(executor.execute).toHaveBeenNthCalledWith(1, getTool.address, {
        fileId,
        fields: 'id,name,mimeType,modifiedTime,trashed',
        supportsAllDrives: true,
      })
      expect(executor.execute).toHaveBeenNthCalledWith(2, exportTool.address, {
        fileId,
        mimeType: 'text/plain',
      })
      expect(executor.execute).toHaveBeenCalledTimes(2)
    },
  )

  it('skips export when the modification time has not changed', async () => {
    const executor = driveExecutor()

    await expect(
      Effect.runPromise(
        readGoogleDriveNotes(executor, {
          fileId,
          lastModifiedTime: modifiedTime,
        }),
      ),
    ).resolves.toEqual({ kind: 'unchanged' })
    expect(executor.execute).toHaveBeenCalledExactlyOnceWith(
      getTool.address,
      expect.objectContaining({ fileId }),
    )
  })

  it.each([
    ['wrong name', { name: 'Private document' }],
    [
      'Gemini suffix in the middle of the name',
      { name: 'Planning - Notes by Gemini - Archive' },
    ],
    ['wrong MIME type', { mimeType: 'application/pdf' }],
    ['in the trash', { trashed: true }],
  ])('skips export when metadata shows %s', async (_label, changes) => {
    const executor = driveExecutor(
      Effect.succeed(ToolResult.ok({ ...metadata, ...changes })),
    )

    await expect(
      Effect.runPromise(
        readGoogleDriveNotes(executor, {
          fileId,
          lastModifiedTime: modifiedTime,
        }),
      ),
    ).resolves.toEqual({ kind: 'unavailable' })
    expect(executor.execute).toHaveBeenCalledExactlyOnceWith(
      getTool.address,
      expect.objectContaining({ fileId }),
    )
  })

  it.each([401, 403, 404])('treats HTTP %i as unavailable', async (status) => {
    const executor = driveExecutor(
      Effect.succeed(
        ToolResult.fail({
          code: 'upstream_http_error',
          status,
          message: 'The document is inaccessible',
        }),
      ),
    )

    await expect(
      Effect.runPromise(readGoogleDriveNotes(executor, { fileId })),
    ).resolves.toEqual({ kind: 'unavailable' })
    expect(executor.execute).toHaveBeenCalledTimes(1)
  })

  it.each([
    new ConnectionNotFoundError({
      owner: 'user',
      integration,
      name: connection,
    }),
    new CredentialResolutionError({
      owner: 'user',
      integration,
      name: connection,
      message: 'Reconnect private@example.test',
      reauthRequired: true,
    }),
    new ToolBlockedError({ address: getTool.address, pattern: '**' }),
    new ToolNotFoundError({ address: getTool.address }),
  ])('treats $_tag as unavailable', async (error) => {
    const executor = driveExecutor(Effect.fail(error))

    await expect(
      Effect.runPromise(readGoogleDriveNotes(executor, { fileId })),
    ).resolves.toEqual({ kind: 'unavailable' })
  })

  it('returns unavailable when Drive refuses an oversized export', async () => {
    const executor = driveExecutor(
      undefined,
      Effect.succeed(
        ToolResult.fail({
          code: 'connection_rejected',
          status: 403,
          message: 'The document is too large to export',
          details: {
            upstream: {
              details: {
                error: { errors: [{ reason: 'exportSizeLimitExceeded' }] },
              },
            },
          },
        }),
      ),
    )

    await expect(
      Effect.runPromise(readGoogleDriveNotes(executor, { fileId })),
    ).resolves.toEqual({ kind: 'unavailable' })
    expect(executor.execute).toHaveBeenCalledTimes(2)
  })

  it('does not use an export tool from another connection', async () => {
    const otherConnection = ConnectionName.make('other')
    const executor = driveExecutor(undefined, undefined, [
      getTool,
      {
        ...exportTool,
        connection: otherConnection,
        address: ToolAddress.make(
          `tools.${integration}.user.${otherConnection}.${exportTool.name}`,
        ),
      },
    ])

    await expect(
      Effect.runPromise(readGoogleDriveNotes(executor, { fileId })),
    ).resolves.toEqual({ kind: 'unavailable' })
    expect(executor.execute).toHaveBeenCalledExactlyOnceWith(
      getTool.address,
      expect.objectContaining({ fileId }),
    )
  })

  it.each([429, 502])(
    'preserves HTTP %i as a typed failure',
    async (status) => {
      const executor = driveExecutor(
        Effect.succeed(
          ToolResult.fail({
            code: 'upstream_http_error',
            status,
            message: 'Provider request failed',
          }),
        ),
      )

      await expect(
        Effect.runPromise(readGoogleDriveNotes(executor, { fileId })),
      ).rejects.toBeInstanceOf(GoogleDriveReadError)
    },
  )

  it('keeps provider details out of network error messages', async () => {
    const privateMessage = 'Notes by Gemini for private@example.test'
    const executor = driveExecutor(
      Effect.fail(
        new ToolInvocationError({
          address: getTool.address,
          message: privateMessage,
          cause: new Error(privateMessage),
        }),
      ),
    )
    const outcome = Effect.runPromise(
      readGoogleDriveNotes(executor, { fileId }),
    )

    await expect(outcome).rejects.toBeInstanceOf(GoogleDriveReadError)
    await expect(outcome).rejects.not.toThrow(/Notes by Gemini|private@example/)
  })

  it('treats an invalid export response as a typed failure', async () => {
    const executor = driveExecutor(
      undefined,
      Effect.succeed(ToolResult.ok({ unexpected: text })),
    )

    await expect(
      Effect.runPromise(readGoogleDriveNotes(executor, { fileId })),
    ).rejects.toBeInstanceOf(GoogleDriveReadError)
  })
})
