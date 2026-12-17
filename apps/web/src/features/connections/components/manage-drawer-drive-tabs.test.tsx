import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { Schema } from 'effect'
import { describe, expect, it, vi } from 'vitest'
import { WorkspaceIdProvider } from '@garden/app-state/hooks'
import {
  ExecutorIntegrationItem,
  ExecutorRegistryEntry,
} from '@/lib/executor-contract'
import { ManageDrawerBody } from './manage-drawer-body'

const getDriveSyncSelection = vi.hoisted(() => vi.fn())
const listDriveFolders = vi.hoisted(() => vi.fn())

vi.mock('@/lib/api/drive-sync', () => ({
  getDriveSyncSelection,
  listDriveFolders,
  saveDriveSyncSelection: vi.fn(),
}))
vi.mock('@garden/ui/components/ui/drawer', () => ({
  DrawerHeader: 'header',
  DrawerDescription: 'p',
  DrawerTitle: 'h2',
}))

const entry = Schema.decodeUnknownSync(ExecutorRegistryEntry)({
  providerId: 'executor:google_drive',
  name: 'Google Drive',
  description: 'Drive files',
  domain: 'drive.google.com',
  categories: [],
  sources: ['openapi'],
})

const connectedDrive = Schema.decodeUnknownSync(ExecutorIntegrationItem)({
  providerId: entry.providerId,
  slug: 'google_drive',
  label: 'Google Drive',
  description: entry.description,
  protocol: 'google-api',
  status: 'connected',
  canRemove: true,
  canRefresh: true,
  authMethods: [],
  connections: [
    {
      owner: 'user',
      name: 'default',
      address: 'tools.google_drive.user.default',
    },
  ],
  tools: [
    {
      address: 'tools.google_drive.user.default.drive.files.list',
      name: 'drive.files.list',
      description: 'Lists files',
    },
  ],
})

function renderDriveDrawer(
  owner: 'user' | 'org' = 'user',
  integration = connectedDrive,
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <WorkspaceIdProvider wsId="ws">
        <ManageDrawerBody
          entry={entry}
          integration={integration}
          providerIntegrations={[integration]}
          owner={owner}
          pending={false}
          onConnect={vi.fn()}
          onOAuth={vi.fn()}
          onConnected={async () => {}}
          onManageSource={vi.fn()}
          onInstall={vi.fn()}
          onAction={vi.fn(async () => {})}
          onClose={vi.fn()}
        />
      </WorkspaceIdProvider>
    </QueryClientProvider>,
  )
}

describe('Drive manage tabs', () => {
  it('puts My Drive next to OpenAPI and opens the folder picker from that tab', async () => {
    getDriveSyncSelection.mockResolvedValue({ folders: [] })
    listDriveFolders.mockResolvedValue({
      folders: [{ id: 'folder-1', name: 'Plans' }],
      files: [],
    })

    renderDriveDrawer()

    expect(screen.getByRole('tab', { name: /OpenAPI/ })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'My Drive' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Tools' })).toBeTruthy()
    expect(
      screen.queryByRole('heading', { name: 'What Garden knows from it' }),
    ).toBeNull()

    fireEvent.click(screen.getByRole('tab', { name: 'My Drive' }))

    expect(
      await screen.findByRole('heading', { name: 'What Garden knows from it' }),
    ).toBeTruthy()
    expect(await screen.findByRole('checkbox', { name: 'Plans' })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Tools' })).toBeNull()
  })

  it('hides the My Drive tab for a workspace Drive connection', () => {
    const workspaceDrive = Schema.decodeUnknownSync(ExecutorIntegrationItem)({
      providerId: entry.providerId,
      slug: 'google_drive',
      label: 'Google Drive',
      description: entry.description,
      protocol: 'google-api',
      status: 'connected',
      canRemove: true,
      canRefresh: true,
      authMethods: [],
      connections: [
        {
          owner: 'org',
          name: 'default',
          address: 'tools.google_drive.org.default',
        },
      ],
      tools: [],
    })

    renderDriveDrawer('org', workspaceDrive)

    expect(screen.queryByRole('tab', { name: 'My Drive' })).toBeNull()
    expect(screen.getByRole('heading', { name: 'Tools' })).toBeTruthy()
  })
})
