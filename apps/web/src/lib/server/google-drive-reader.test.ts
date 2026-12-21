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
const organizerEmail = 'organizer@example.test'
const modifiedTime = '2026-12-07T12:00:00Z'
const metadata = {
  id: fileId,
  name: 'Planning - Notes by Gemini',
  mimeType: 'application/vnd.google-apps.document',
  modifiedTime,
  trashed: false,
  owners: [{ emailAddress: organizerEmail }],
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
        Effect.runPromise(
          readGoogleDriveNotes(executor, { fileId, organizerEmail }),
        ),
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
      Effect.runPromise(
        readGoogleDriveNotes(executor, { fileId, organizerEmail }),
      ),
    ).resolves.toEqual({ kind: 'unavailable' })
    expect(executor.execute).not.toHaveBeenCalled()
  })

  it('rejects a Drive file with only the short Calendar label', async () => {
    const executor = driveExecutor(
      Effect.succeed(ToolResult.ok({ ...metadata, name: 'Notes by Gemini' })),
    )

    await expect(
      Effect.runPromise(
        readGoogleDriveNotes(executor, { fileId, organizerEmail }),
      ),
    ).resolves.toEqual({ kind: 'unavailable' })
    expect(executor.execute).toHaveBeenCalledTimes(1)
  })

  it.each([null, '2026-12-06T12:00:00Z'])(
    'exports UTF-8 text and returns the pre-export timestamp for known time %s',
    async (lastModifiedTime) => {
      const executor = driveExecutor()

      await expect(
        Effect.runPromise(
          readGoogleDriveNotes(executor, {
            fileId,
            organizerEmail,
            lastModifiedTime,
          }),
        ),
      ).resolves.toEqual({
        kind: 'notes',
        text,
        name: metadata.name,
        modifiedTime,
      })
      expect(executor.execute).toHaveBeenNthCalledWith(1, getTool.address, {
        fileId,
        fields: 'id,name,mimeType,modifiedTime,trashed,owners(emailAddress)',
        supportsAllDrives: true,
      })
      expect(executor.execute).toHaveBeenNthCalledWith(2, exportTool.address, {
        fileId,
        mimeType: 'text/plain',
      })
      expect(executor.execute).toHaveBeenNthCalledWith(3, getTool.address, {
        fileId,
        fields: 'id,modifiedTime',
        supportsAllDrives: true,
      })
      expect(executor.execute).toHaveBeenCalledTimes(3)
    },
  )

  it('fails for a retry when the file changes during export', async () => {
    const executor = driveExecutor()
    executor.execute.mockImplementation((address: ToolAddress) =>
      address === exportTool.address
        ? Effect.succeed(exported)
        : Effect.succeed(
            ToolResult.ok({
              ...metadata,
              modifiedTime:
                executor.execute.mock.calls.length === 1
                  ? modifiedTime
                  : '2026-12-07T12:00:01Z',
            }),
          ),
    )

    await expect(
      Effect.runPromise(
        readGoogleDriveNotes(executor, { fileId, organizerEmail }),
      ),
    ).rejects.toThrow('Google Drive notes changed during export.')
    expect(executor.execute).toHaveBeenCalledTimes(3)
  })

  it('skips export when the modification time has not changed', async () => {
    const executor = driveExecutor()

    await expect(
      Effect.runPromise(
        readGoogleDriveNotes(executor, {
          fileId,
          organizerEmail,
          lastModifiedTime: modifiedTime,
        }),
      ),
    ).resolves.toEqual({ kind: 'unchanged' })
    expect(executor.execute).toHaveBeenCalledExactlyOnceWith(
      getTool.address,
      expect.objectContaining({ fileId }),
    )
  })

  it('matches any visible owner to the organizer ignoring case', async () => {
    const executor = driveExecutor(
      Effect.succeed(
        ToolResult.ok({
          ...metadata,
          owners: [
            { emailAddress: 'other@example.test' },
            { emailAddress: 'ORGANIZER@EXAMPLE.TEST' },
          ],
        }),
      ),
    )

    await expect(
      Effect.runPromise(
        readGoogleDriveNotes(executor, {
          fileId,
          organizerEmail: 'Organizer@Example.Test',
        }),
      ),
    ).resolves.toEqual({
      kind: 'notes',
      text,
      name: metadata.name,
      modifiedTime,
    })
    expect(executor.execute).toHaveBeenCalledTimes(3)
  })

  it.each([
    ['no owners field', undefined],
    ['no owners', []],
    ['no visible owner email', [{}]],
    ['empty owner email', [{ emailAddress: '' }]],
    ['different owner', [{ emailAddress: 'another-organizer@example.test' }]],
  ])(
    'returns unavailable with %s even at the saved modification time',
    async (_label, owners) => {
      const executor = driveExecutor(
        Effect.succeed(ToolResult.ok({ ...metadata, owners })),
      )

      await expect(
        Effect.runPromise(
          readGoogleDriveNotes(executor, {
            fileId,
            organizerEmail,
            lastModifiedTime: modifiedTime,
          }),
        ),
      ).resolves.toEqual({ kind: 'unavailable' })
      expect(executor.execute).toHaveBeenCalledTimes(1)
    },
  )

  it('cannot match an empty organizer email to an empty owner email', async () => {
    const executor = driveExecutor(
      Effect.succeed(
        ToolResult.ok({ ...metadata, owners: [{ emailAddress: '' }] }),
      ),
    )

    await expect(
      Effect.runPromise(
        readGoogleDriveNotes(executor, { fileId, organizerEmail: '' }),
      ),
    ).resolves.toEqual({ kind: 'unavailable' })
    expect(executor.execute).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['wrong name', { name: 'Private document' }],
    ['Gemini prefix only', { name: 'Notes by Gemini - Planning' }],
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
          organizerEmail,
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
      Effect.runPromise(
        readGoogleDriveNotes(executor, { fileId, organizerEmail }),
      ),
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
      Effect.runPromise(
        readGoogleDriveNotes(executor, { fileId, organizerEmail }),
      ),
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
      Effect.runPromise(
        readGoogleDriveNotes(executor, { fileId, organizerEmail }),
      ),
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
      Effect.runPromise(
        readGoogleDriveNotes(executor, { fileId, organizerEmail }),
      ),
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
        Effect.runPromise(
          readGoogleDriveNotes(executor, { fileId, organizerEmail }),
        ),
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
      readGoogleDriveNotes(executor, { fileId, organizerEmail }),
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
      Effect.runPromise(
        readGoogleDriveNotes(executor, { fileId, organizerEmail }),
      ),
    ).rejects.toBeInstanceOf(GoogleDriveReadError)
  })
})
