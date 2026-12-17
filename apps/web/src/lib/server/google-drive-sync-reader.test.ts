import { Buffer } from 'node:buffer'
import { crc32 } from 'node:zlib'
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
const wordDocxMimeType =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const folderMimeType = 'application/vnd.google-apps.folder'
const text = 'Plan notes\n'
const docxText = 'Owner: Ada'

function storedDocx(body: string): Uint8Array {
  const documentXml = `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${body}</w:t></w:r></w:p></w:body></w:document>`
  const parts: ReadonlyArray<readonly [string, string]> = [
    [
      '[Content_Types].xml',
      '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    ],
    [
      '_rels/.rels',
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    ],
    ['word/document.xml', documentXml],
  ]
  const entries = parts.map(
    ([name, value]) => [Buffer.from(name), Buffer.from(value)] as const,
  )
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const [name, data] of entries) {
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt32LE(crc32(data), 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    local.copy(central, 16, 14, 28)
    central.writeUInt32LE(offset, 42)
    locals.push(local, name, data)
    centrals.push(central, name)
    offset += local.length + name.length + data.length
  }
  const directory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return new Uint8Array(Buffer.concat([...locals, directory, end]))
}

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
const docxBytes = storedDocx(docxText)
const downloaded = ToolResult.ok({
  _tag: 'ToolFile',
  mimeType: wordDocxMimeType,
  encoding: 'base64',
  data: Buffer.from(docxBytes).toString('base64'),
  byteLength: docxBytes.byteLength,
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
  download?: Effect.Effect<unknown>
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
        if ((args as { alt?: string }).alt === 'media') {
          return input?.download ?? Effect.succeed(downloaded)
        }
        return input?.get ?? Effect.succeed(ToolResult.ok(metadata))
      }
      return input?.exportFile ?? Effect.succeed(exported)
    }),
  }
}

describe('Google Drive sync reader', () => {
  it('lists Google Docs and Word .docx files in chosen folders, including nested folders', async () => {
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
          {
            id: 'pdf-1',
            name: 'deck.pdf',
            mimeType: 'application/pdf',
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
          {
            id: 'docx-1',
            name: 'brief.docx',
            mimeType: wordDocxMimeType,
            modifiedTime,
          },
          {
            id: 'legacy-1',
            name: 'old.doc',
            mimeType: 'application/msword',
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
        { itemId: 'docx-1', version: modifiedTime },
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

  it('downloads a Word .docx and extracts its text', async () => {
    const executor = driveExecutor({
      get: Effect.succeed(
        ToolResult.ok({
          ...metadata,
          name: 'brief.docx',
          mimeType: wordDocxMimeType,
        }),
      ),
    })

    await expect(
      Effect.runPromise(readGoogleDriveSyncItem(executor, { fileId })),
    ).resolves.toEqual({
      kind: 'document',
      label: 'brief.docx',
      body: `${docxText}\n\n`,
      version: modifiedTime,
    })
    expect(executor.execute).toHaveBeenNthCalledWith(2, getTool.address, {
      fileId,
      alt: 'media',
      supportsAllDrives: true,
    })
  })

  it('skips a PDF without downloading it', async () => {
    const executor = driveExecutor({
      get: Effect.succeed(
        ToolResult.ok({
          ...metadata,
          name: 'deck.pdf',
          mimeType: 'application/pdf',
        }),
      ),
    })

    await expect(
      Effect.runPromise(readGoogleDriveSyncItem(executor, { fileId })),
    ).resolves.toEqual({ kind: 'skip' })
    expect(executor.execute).toHaveBeenCalledOnce()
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
