import { Buffer } from 'node:buffer'
import {
  ConnectionName,
  IntegrationSlug,
  ToolAddress,
  ToolName,
  ToolResult,
  type Tool,
} from '@executor-js/sdk/core'
import { Effect } from 'effect'
import { describe, expect, it, vi } from 'vitest'
import {
  listGoogleDriveSyncItems,
  readGoogleDriveSyncItem,
} from './google-drive-sync-reader'

const integration = IntegrationSlug.make('google_drive')
const connection = ConnectionName.make('personal')
const fileId = 'drive-file'
const modifiedTime = '2026-12-16T12:00:00Z'
const googleDocMimeType = 'application/vnd.google-apps.document'
const folderMimeType = 'application/vnd.google-apps.folder'
const text = 'Plan notes\n'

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

const listTool = tool('drive.files.list')
const getTool = tool('drive.files.get')
const exportTool = tool('drive.files.export')
const metadata = {
  id: fileId,
  name: 'Plan',
  mimeType: googleDocMimeType,
  modifiedTime,
  trashed: false,
}
const exported = ToolResult.ok({
  _tag: 'ToolFile',
  mimeType: 'text/plain; charset=utf-8',
  encoding: 'base64',
  data: Buffer.from(text).toString('base64'),
  byteLength: Buffer.byteLength(text),
})

type ListArgs = { q?: string }

function driveExecutor(input?: {
  tools?: readonly Tool[]
  folders?: Record<string, { id: string; name: string }[]>
  files?: Record<
    string,
    {
      id: string
      name: string
      mimeType: string
      modifiedTime?: string
      trashed?: boolean
    }[]
  >
  get?: Effect.Effect<unknown>
  exportFile?: Effect.Effect<unknown>
}) {
  const folders = input?.folders ?? {}
  const files = input?.files ?? {}
  return {
    tools: {
      list: vi.fn(() =>
        Effect.succeed(input?.tools ?? [listTool, getTool, exportTool]),
      ),
    },
    execute: vi.fn((address: ToolAddress, args: unknown) => {
      if (address === listTool.address) {
        const q = (args as ListArgs).q ?? ''
        const parent = q.match(/^'([^']+)' in parents/)?.[1] ?? ''
        if (q.includes(`mimeType = '${folderMimeType}'`)) {
          return Effect.succeed(
            ToolResult.ok({
              files: (folders[parent] ?? []).map((folder) => ({
                ...folder,
                mimeType: folderMimeType,
              })),
            }),
          )
        }
        return Effect.succeed(ToolResult.ok({ files: files[parent] ?? [] }))
      }
      if (address === getTool.address) {
        return input?.get ?? Effect.succeed(ToolResult.ok(metadata))
      }
      return input?.exportFile ?? Effect.succeed(exported)
    }),
  }
}

describe('Google Drive sync reader', () => {
  it('lists Google Docs in chosen folders, including nested folders', async () => {
    const executor = driveExecutor({
      folders: {
        'folder-1': [{ id: 'folder-2', name: 'Nested' }],
      },
      files: {
        'folder-1': [
          {
            id: fileId,
            name: 'Plan',
            mimeType: googleDocMimeType,
            modifiedTime,
          },
          {
            id: 'sheet-1',
            name: 'Budget',
            mimeType: 'application/vnd.google-apps.spreadsheet',
            modifiedTime,
          },
        ],
        'folder-2': [
          {
            id: 'doc-2',
            name: 'Notes',
            mimeType: googleDocMimeType,
            modifiedTime,
          },
        ],
      },
    })

    await expect(
      Effect.runPromise(listGoogleDriveSyncItems(executor, ['folder-1'])),
    ).resolves.toEqual({
      kind: 'items',
      items: [
        { itemId: fileId, version: modifiedTime },
        { itemId: 'doc-2', version: modifiedTime },
      ],
    })
  })

  it('refuses a folder id that could break the Drive query', async () => {
    const executor = driveExecutor()
    await expect(
      Effect.runPromise(
        listGoogleDriveSyncItems(executor, ["folder-1' or '1"]),
      ),
    ).rejects.toThrow('Drive folder id is invalid.')
    expect(executor.execute).not.toHaveBeenCalled()
  })

  it('exports a Google Doc as plain text', async () => {
    const executor = driveExecutor()

    await expect(
      Effect.runPromise(readGoogleDriveSyncItem(executor, { fileId })),
    ).resolves.toEqual({
      kind: 'document',
      label: 'Plan',
      body: text,
      version: modifiedTime,
    })
    expect(executor.execute).toHaveBeenNthCalledWith(2, exportTool.address, {
      fileId,
      mimeType: 'text/plain',
    })
  })

  it('skips export when the modification time has not changed', async () => {
    const executor = driveExecutor()

    await expect(
      Effect.runPromise(
        readGoogleDriveSyncItem(executor, {
          fileId,
          previousVersion: modifiedTime,
        }),
      ),
    ).resolves.toEqual({ kind: 'skip' })
    expect(executor.execute).toHaveBeenCalledOnce()
  })

  it('returns changed when the Doc moves during export', async () => {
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
                  : '2026-12-16T12:00:01Z',
            }),
          ),
    )

    await expect(
      Effect.runPromise(readGoogleDriveSyncItem(executor, { fileId })),
    ).resolves.toEqual({ kind: 'changed' })
  })

  it('ignores workspace Drive tools', async () => {
    const executor = driveExecutor({
      tools: [
        tool('drive.files.list', 'org'),
        tool('drive.files.get', 'org'),
        tool('drive.files.export', 'org'),
      ],
    })

    await expect(
      Effect.runPromise(listGoogleDriveSyncItems(executor, ['folder-1'])),
    ).resolves.toEqual({ kind: 'unavailable' })
    expect(executor.execute).not.toHaveBeenCalled()
  })
})
