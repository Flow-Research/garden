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
  listGoogleDriveFolderContents,
  listGoogleDriveFolders,
  resolveGoogleDriveTopLevelFolders,
} from './google-drive-folder-reader'

const integration = IntegrationSlug.make('google_drive')
const connection = ConnectionName.make('personal')
const folderMimeType = 'application/vnd.google-apps.folder'
const googleDocMimeType = 'application/vnd.google-apps.document'
const wordDocxMimeType =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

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

function driveExecutor(input?: {
  list?: Effect.Effect<unknown>
  tools?: readonly Tool[]
  files?: Record<
    string,
    { id: string; name: string; mimeType: string; trashed?: boolean }[]
  >
  metadata?: Record<
    string,
    { id: string; mimeType: string; parents?: string[]; trashed?: boolean }
  >
}) {
  return {
    tools: {
      list: vi.fn(() => Effect.succeed(input?.tools ?? [listTool, getTool])),
    },
    execute: vi.fn((address: ToolAddress, args: unknown) => {
      if (input?.list !== undefined && address === listTool.address) {
        return input.list
      }
      if (address === listTool.address) {
        const q = String((args as { q?: string }).q ?? '')
        const parent = q.match(/^'([^']+)' in parents/)?.[1] ?? ''
        const files = input?.files?.[parent] ?? [
          {
            id: 'folder-1',
            name: 'Plans',
            mimeType: folderMimeType,
          },
        ]
        const foldersOnly = q.includes(`mimeType = '${folderMimeType}'`)
        return Effect.succeed(
          ToolResult.ok({
            files: foldersOnly
              ? files.filter((file) => file.mimeType === folderMimeType)
              : files,
          }),
        )
      }
      const fileId = String((args as { fileId?: string }).fileId ?? '')
      return Effect.succeed(
        ToolResult.ok(
          input?.metadata?.[fileId] ?? {
            id: fileId,
            mimeType: folderMimeType,
            parents: ['root'],
          },
        ),
      )
    }),
  }
}

describe('Google Drive folder reader', () => {
  it('lists personal Drive folders and ignores other tools', async () => {
    const executor = driveExecutor()
    await expect(
      Effect.runPromise(listGoogleDriveFolders(executor, { parentId: 'root' })),
    ).resolves.toEqual({
      kind: 'page',
      page: { folders: [{ id: 'folder-1', name: 'Plans' }] },
    })
    expect(executor.execute).toHaveBeenCalledOnce()
  })

  it('lists folder files and marks Google Docs and Word .docx as copyable', async () => {
    const executor = driveExecutor({
      files: {
        root: [
          { id: 'folder-1', name: 'Plans', mimeType: folderMimeType },
          { id: 'doc-1', name: 'Notes', mimeType: googleDocMimeType },
          {
            id: 'docx-1',
            name: 'brief.docx',
            mimeType: wordDocxMimeType,
          },
          { id: 'pdf-1', name: 'deck.pdf', mimeType: 'application/pdf' },
          { id: 'doc-legacy', name: 'old.doc', mimeType: 'application/msword' },
        ],
      },
    })
    await expect(
      Effect.runPromise(
        listGoogleDriveFolderContents(executor, { parentId: 'root' }),
      ),
    ).resolves.toEqual({
      kind: 'page',
      page: {
        folders: [{ id: 'folder-1', name: 'Plans' }],
        files: [
          { id: 'doc-1', name: 'Notes', copyable: true },
          { id: 'docx-1', name: 'brief.docx', copyable: true },
          { id: 'pdf-1', name: 'deck.pdf', copyable: false },
          { id: 'doc-legacy', name: 'old.doc', copyable: false },
        ],
      },
    })
  })

  it('reuses shared parent metadata while resolving sibling folders', async () => {
    const executor = driveExecutor({
      metadata: {
        root: { id: 'mydrive', mimeType: folderMimeType },
        'nested-1': {
          id: 'nested-1',
          mimeType: folderMimeType,
          parents: ['folder-1'],
        },
        'nested-2': {
          id: 'nested-2',
          mimeType: folderMimeType,
          parents: ['folder-1'],
        },
        'folder-1': {
          id: 'folder-1',
          mimeType: folderMimeType,
          parents: ['mydrive'],
        },
      },
    })
    await expect(
      Effect.runPromise(
        resolveGoogleDriveTopLevelFolders(executor, ['nested-1', 'nested-2']),
      ),
    ).resolves.toEqual({
      kind: 'resolved',
      folders: [
        { folderId: 'nested-1', topLevelFolderId: 'folder-1' },
        { folderId: 'nested-2', topLevelFolderId: 'folder-1' },
      ],
    })
    const metadataReads = executor.execute.mock.calls.filter(
      ([address]) => address === getTool.address,
    )
    expect(metadataReads).toHaveLength(4)
  })

  it('resolves a nested folder to its My Drive child', async () => {
    const executor = driveExecutor({
      metadata: {
        root: { id: 'mydrive', mimeType: folderMimeType },
        'nested-1': {
          id: 'nested-1',
          mimeType: folderMimeType,
          parents: ['folder-1'],
        },
        'folder-1': {
          id: 'folder-1',
          mimeType: folderMimeType,
          parents: ['mydrive'],
        },
      },
    })
    await expect(
      Effect.runPromise(
        resolveGoogleDriveTopLevelFolders(executor, ['nested-1']),
      ),
    ).resolves.toEqual({
      kind: 'resolved',
      folders: [{ folderId: 'nested-1', topLevelFolderId: 'folder-1' }],
    })
  })

  it('refuses workspace Drive tools', async () => {
    const executor = driveExecutor({
      tools: [tool('drive.files.list', 'org')],
    })
    await expect(
      Effect.runPromise(listGoogleDriveFolders(executor, { parentId: 'root' })),
    ).resolves.toEqual({ kind: 'unavailable' })
    expect(executor.execute).not.toHaveBeenCalled()
  })

  it('keeps other folder markers when one saved folder is gone', async () => {
    const executor = driveExecutor({
      metadata: {
        root: { id: 'mydrive', mimeType: folderMimeType },
        'folder-1': {
          id: 'folder-1',
          mimeType: folderMimeType,
          parents: ['mydrive'],
        },
      },
    })
    executor.execute.mockImplementation(
      (address: ToolAddress, args: unknown) => {
        if (address === getTool.address) {
          const fileId = String((args as { fileId?: string }).fileId ?? '')
          if (fileId === 'gone-1') {
            return Effect.succeed(
              ToolResult.fail({
                code: 'upstream_http_error',
                status: 404,
                message: 'missing',
              }),
            )
          }
          return Effect.succeed(
            ToolResult.ok(
              fileId === 'root'
                ? { id: 'mydrive', mimeType: folderMimeType }
                : {
                    id: fileId,
                    mimeType: folderMimeType,
                    parents: ['mydrive'],
                  },
            ),
          )
        }
        return Effect.succeed(ToolResult.ok({ files: [] }))
      },
    )

    await expect(
      Effect.runPromise(
        resolveGoogleDriveTopLevelFolders(executor, ['folder-1', 'gone-1']),
      ),
    ).resolves.toEqual({
      kind: 'resolved',
      folders: [{ folderId: 'folder-1', topLevelFolderId: 'folder-1' }],
    })
  })

  it('rejects a folder id that could break the Drive query', async () => {
    const executor = driveExecutor()
    await expect(
      Effect.runPromise(
        listGoogleDriveFolders(executor, { parentId: "root' or '1" }),
      ),
    ).rejects.toThrow('Drive folder id is invalid.')
    expect(executor.execute).not.toHaveBeenCalled()
  })
})
