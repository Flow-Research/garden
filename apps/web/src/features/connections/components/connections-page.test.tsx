import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Option, Schema } from 'effect'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkspaceIdProvider } from '@garden/app-state/hooks'
import {
  ExecutorIntegrationItem,
  ExecutorRegistryEntry,
} from '@/lib/executor-contract'
import { connectIntegration, searchRegistry } from '@/lib/api/executor'
import { listConnections, mutateConnection } from '@/lib/api'
import { workspaceKeys } from '@/lib/workspace/queries'
import { ConnectionsPage } from './connections-page'

const WS_ID = 'ws-1'
const PROMPT = 'Connect Google Drive to bring in meeting notes'

const driveEntry = Schema.decodeUnknownSync(ExecutorRegistryEntry)({
  providerId: 'executor:google_drive',
  name: 'Google Drive',
  description: 'Drive files',
  domain: 'drive.google.com',
  sources: ['openapi'],
  categories: [],
})
const githubEntry = Schema.decodeUnknownSync(ExecutorRegistryEntry)({
  providerId: 'github',
  name: 'GitHub',
  description: 'Code',
  domain: 'github.com',
  sources: ['native'],
  categories: [],
})

vi.mock('@/lib/api/executor', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  searchRegistry: vi.fn(async () => ({
    entries: [githubEntry, driveEntry],
    total: 2,
    nextOffset: Option.none(),
  })),
  connectIntegration: vi.fn(async () => ({
    kind: 'connected',
    slug: 'google_drive',
  })),
}))
vi.mock('@/lib/api', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  mutateConnection: vi.fn(async () => ({})),
  listConnections: vi.fn(() => new Promise(() => {})),
}))
vi.mock('@garden/ui/components/ui/drawer', () => ({
  Drawer: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div data-testid="drawer">{children}</div> : null,
  DrawerContent: ({ children }: { children: ReactNode }) => <>{children}</>,
}))
vi.mock('./manage-drawer-body', () => ({
  ManageDrawerBody: ({ onClose }: { onClose: () => void }) => (
    <button type="button" onClick={onClose}>
      Close manage drawer
    </button>
  ),
}))

function integration(
  slug: string,
  owner: 'user' | 'org' = 'user',
  connected = true,
  providerId = `executor:${slug}`,
  health?: { status: string; checkedAt: number },
) {
  return Schema.decodeUnknownSync(ExecutorIntegrationItem)({
    slug,
    providerId,
    label: slug,
    description: '',
    protocol: 'google-api',
    status: connected ? 'connected' : 'setup_required',
    canRemove: true,
    canRefresh: true,
    authMethods: [],
    connections: connected
      ? [
          {
            owner,
            name: 'default',
            address: `tools.${slug}.${owner}.default`,
            ...(health && { health }),
          },
        ]
      : [],
    tools: [],
  })
}

function renderPage(
  integrations?: readonly ExecutorIntegrationItem[],
  focusedConnectorId?: string,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  })
  if (integrations) {
    queryClient.setQueryData(workspaceKeys.connections(WS_ID), {
      integrations,
    })
  }
  const ui = (
    <QueryClientProvider client={queryClient}>
      <WorkspaceIdProvider wsId={WS_ID}>
        <ConnectionsPage focusedConnectorId={focusedConnectorId} />
      </WorkspaceIdProvider>
    </QueryClientProvider>
  )
  const result = render(ui)
  return { queryClient, rerender: () => result.rerender(ui) }
}

describe('ConnectionsPage focused connector', () => {
  it('opens the drawer from connector_id once and lets it be closed', async () => {
    const page = renderPage(
      [integration('github', 'user', false, 'github')],
      'github',
    )

    fireEvent.click(
      await screen.findByRole('button', { name: 'Close manage drawer' }),
    )
    page.rerender()

    expect(screen.queryByTestId('drawer')).toBeNull()
  })
})

describe('meeting notes Drive prompt', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('starts personal Drive installation beside a connected Calendar', async () => {
    renderPage([integration('google_calendar')])
    const prompt = await screen.findByRole('button', { name: PROMPT })
    expect(prompt.closest('li')).toHaveTextContent('google_calendar')
    fireEvent.click(prompt)
    await waitFor(() =>
      expect(connectIntegration).toHaveBeenCalledWith(
        {
          entry: driveEntry,
          source: 'openapi',
          owner: 'user',
        },
        expect.anything(),
      ),
    )
  })

  it.each([
    {
      name: 'no connection',
      items: [integration('google_drive', 'user', false)],
    },
    {
      name: 'an expired personal connection',
      items: [
        integration('google_drive', 'user', true, undefined, {
          status: 'expired',
          checkedAt: 0,
        }),
      ],
    },
    {
      name: 'a workspace connection',
      items: [integration('google_drive', 'org')],
    },
  ])(
    'opens the installed Drive for personal authorization with $name',
    async ({ items }) => {
      renderPage([integration('google_calendar'), ...items])
      fireEvent.click(await screen.findByRole('button', { name: PROMPT }))
      expect(
        await screen.findByRole('button', { name: 'Close manage drawer' }),
      ).toBeVisible()
      expect(mutateConnection).not.toHaveBeenCalled()
    },
  )

  it('retries the catalog when Drive could not be loaded', async () => {
    vi.mocked(searchRegistry).mockRejectedValueOnce(new Error('offline'))
    renderPage([integration('google_calendar')])
    const prompt = await screen.findByRole('button', { name: PROMPT })
    expect(prompt).toBeEnabled()
    fireEvent.click(prompt)
    await waitFor(() =>
      expect(connectIntegration).toHaveBeenCalledWith(
        { entry: driveEntry, source: 'openapi', owner: 'user' },
        expect.anything(),
      ),
    )
  })

  it.each([
    { name: 'connected', health: undefined },
    { name: 'degraded', health: { status: 'degraded', checkedAt: 0 } },
  ])(
    'hides when the personal Drive integration notes read is $name',
    async ({ health }) => {
      renderPage([
        integration('google_calendar'),
        integration('google_drive', 'user', true, undefined, health),
      ])
      await screen.findByRole('heading', { name: 'Personal connections' })
      expect(screen.queryByRole('button', { name: PROMPT })).toBeNull()
    },
  )

  it('shows when only another Drive integration is connected', async () => {
    renderPage([
      integration('google_calendar'),
      integration('drive_mirror', 'user', true, 'google-drive'),
    ])
    expect(await screen.findByRole('button', { name: PROMPT })).toBeVisible()
  })

  it('workspace Drive does not hide the personal prompt', async () => {
    renderPage([
      integration('google_calendar'),
      integration('google_drive', 'org'),
    ])
    expect(await screen.findByRole('button', { name: PROMPT })).toBeVisible()
    fireEvent.click(screen.getByRole('tab', { name: 'Workspace' }))
    expect(screen.queryByRole('button', { name: PROMPT })).toBeNull()
  })

  it.each([
    {
      name: 'workspace Calendar',
      items: [integration('google_calendar', 'org')],
    },
    {
      name: 'disconnected Calendar',
      items: [integration('google_calendar', 'user', false)],
    },
    { name: 'no Calendar', items: [] },
  ])(
    'hides without a connected personal Calendar: $name',
    async ({ items }) => {
      renderPage(items)
      await screen.findByRole('heading', { name: 'Featured' })
      expect(screen.queryByRole('button', { name: PROMPT })).toBeNull()
    },
  )

  it('does not flash while the connection snapshot loads', async () => {
    renderPage()
    await waitFor(() => expect(listConnections).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: PROMPT })).toBeNull()
  })
})
