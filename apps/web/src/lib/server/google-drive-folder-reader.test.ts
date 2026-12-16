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
import { listGoogleDriveFolders } from './google-drive-folder-reader'

const integration = IntegrationSlug.make('google_drive')
const connection = ConnectionName.make('personal')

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

function driveExecutor(
  list: Effect.Effect<unknown> = Effect.succeed(
    ToolResult.ok({
      files: [
        {
          id: 'folder-1',
          name: 'Plans',
          mimeType: 'application/vnd.google-apps.folder',
        },
      ],
    }),
  ),
  tools: readonly Tool[] = [listTool],
) {
  return {
    tools: { list: vi.fn(() => Effect.succeed(tools)) },
    execute: vi.fn(() => list),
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

  it('refuses workspace Drive tools', async () => {
    const executor = driveExecutor(undefined, [tool('drive.files.list', 'org')])
    await expect(
      Effect.runPromise(listGoogleDriveFolders(executor, { parentId: 'root' })),
    ).resolves.toEqual({ kind: 'unavailable' })
    expect(executor.execute).not.toHaveBeenCalled()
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
