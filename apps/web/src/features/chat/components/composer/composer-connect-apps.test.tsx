import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Option } from 'effect'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from 'sonner'
import { WorkspaceIdProvider } from '@garden/app-state/hooks'
import { connectIntegration } from '@/lib/api/executor'
import { workspaceKeys } from '@/lib/workspace/queries'
import { executorRegistryKeys } from '@/features/connections/queries'
import { ComposerConnectApps } from './composer-connect-apps'

const WS_ID = 'ws-1'
const mockNavigate = vi.fn()
const mobile = vi.hoisted(() => ({ value: false }))

vi.mock('@garden/ui/hooks/use-mobile', () => ({
  useIsMobile: () => mobile.value,
}))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mockNavigate,
}))
vi.mock('@/lib/api/executor', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  connectIntegration: vi.fn(),
}))
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}))

const entry = (providerId: string, name: string) => ({
  providerId,
  name,
  description: '',
  icon: Option.none<string>(),
  domain: providerId,
  categories: [],
  sources: ['mcp'],
})

const integration = (
  providerId: string,
  status: 'connected' | 'setup_required',
) => ({
  providerId,
  slug: `${providerId}-slug`,
  label: providerId,
  status,
  connections: [],
})

/** `null` leaves the connection snapshot loading (it never resolves). */
function renderTray(
  integrations: unknown[] | null,
  entries = [
    entry('notion.so', 'Notion'),
    entry('slack.com', 'Slack'),
    entry('linear.app', 'Linear'),
  ],
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  })
  queryClient.setQueryData(executorRegistryKeys.featured(), {
    entries,
    total: entries.length,
  })
  if (integrations === null) {
    queryClient.setQueryDefaults(workspaceKeys.connections(WS_ID), {
      queryFn: () => new Promise(() => {}),
    })
  } else {
    queryClient.setQueryData(workspaceKeys.connections(WS_ID), { integrations })
  }
  return render(
    <QueryClientProvider client={queryClient}>
      <WorkspaceIdProvider wsId={WS_ID}>
        <ComposerConnectApps />
      </WorkspaceIdProvider>
    </QueryClientProvider>,
  )
}

function openPopover() {
  fireEvent.click(screen.getByRole('button', { name: /connect your apps/i }))
}

describe('ComposerConnectApps', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mobile.value = false
  })

  // In the order the server's Featured catalog serves it.
  const catalog = [
    entry('executor:google_gmail', 'Gmail'),
    entry('executor:google_calendar', 'Google Calendar'),
    entry('executor:slack', 'Slack'),
    entry('executor:google_drive', 'Google Drive'),
    entry('discord.com', 'Discord'),
    entry('executor:axiom', 'Axiom'),
  ].map((app) => ({
    ...app,
    icon: Option.some(`https://example.com/${app.name}.svg`),
  }))

  function trayIconUrls() {
    return Array.from(
      screen
        .getByRole('button', { name: /connect your apps/i })
        .querySelectorAll('img'),
      (icon) => icon.getAttribute('src'),
    )
  }

  it('shows the first four featured apps as tray icons, in catalog order', () => {
    renderTray([], catalog)
    expect(trayIconUrls()).toEqual(
      ['Gmail', 'Google Calendar', 'Slack', 'Google Drive'].map(
        (name) => `https://example.com/${name}.svg`,
      ),
    )
  })

  it.each([false, true])(
    'lists apps in catalog order on mobile=%s',
    (isMobile) => {
      mobile.value = isMobile
      renderTray([], catalog)
      openPopover()
      const list = screen.getByRole('list', { name: 'Apps to connect' })
      expect(
        Array.from(
          list.querySelectorAll('button'),
          (button) => button.textContent,
        ),
      ).toEqual(catalog.map((app) => `${app.name}Connect`))
    },
  )

  it('fills connected app icon slots with remaining featured apps', () => {
    renderTray([integration('executor:google_gmail', 'connected')], catalog)
    expect(trayIconUrls()).toEqual(
      ['Google Calendar', 'Slack', 'Google Drive', 'Discord'].map(
        (name) => `https://example.com/${name}.svg`,
      ),
    )
  })

  it('opens the list in a bottom sheet on phones', () => {
    mobile.value = true
    renderTray([])
    openPopover()
    expect(
      screen.getByRole('heading', { name: 'Connect your apps' }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Connect Notion' }),
    ).toBeInTheDocument()
  })

  it('lists only featured apps without a live connection', () => {
    renderTray([integration('slack.com', 'connected')])
    openPopover()
    expect(
      screen.getByRole('button', { name: 'Connect Notion' }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Connect Linear' }),
    ).toBeInTheDocument()
    expect(screen.queryByText('Slack')).not.toBeInTheDocument()
  })

  it('renders nothing while the connection snapshot is loading', () => {
    const { container } = renderTray(null)
    expect(container).toBeEmptyDOMElement()
  })

  it('lists every featured app when the snapshot has no integrations', () => {
    renderTray([])
    openPopover()
    for (const name of ['Notion', 'Slack', 'Linear']) {
      expect(
        screen.getByRole('button', { name: `Connect ${name}` }),
      ).toBeInTheDocument()
    }
  })

  it('renders nothing once every featured app is connected', () => {
    const { container } = renderTray([
      integration('notion.so', 'connected'),
      integration('slack.com', 'connected'),
      integration('linear.app', 'connected'),
    ])
    expect(container).toBeEmptyDOMElement()
  })

  it('connects a one-click app as a personal connection from its default source', async () => {
    vi.mocked(connectIntegration).mockResolvedValue({
      kind: 'connected',
      slug: 'notion' as never,
    })
    renderTray([])
    openPopover()
    fireEvent.click(screen.getByRole('button', { name: 'Connect Notion' }))
    await waitFor(() =>
      expect(connectIntegration).toHaveBeenCalledWith(
        expect.objectContaining({ source: 'mcp', owner: 'user' }),
      ),
    )
  })

  it('opens OAuth in a popup without leaving chat', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue({} as Window)
    vi.mocked(connectIntegration).mockResolvedValue({
      kind: 'oauth_ready',
      slug: 'linear' as never,
      connectUrl: '/unused',
    })
    renderTray([])
    openPopover()
    fireEvent.click(screen.getByRole('button', { name: 'Connect Linear' }))
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith(
        '/api/executor/oauth/start?integration=linear&owner=user&workspace_id=ws-1',
        'executor-oauth',
        expect.any(String),
      ),
    )
    expect(mockNavigate).not.toHaveBeenCalled()
  })

  function replyFromPopup(ok: boolean, warning?: string) {
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: window.location.origin,
        data: { type: 'executor-oauth', ok, warning },
      }),
    )
  }

  async function startOAuth(name: string, slug: string) {
    vi.mocked(connectIntegration).mockResolvedValueOnce({
      kind: 'oauth_ready',
      slug: slug as never,
      connectUrl: '/unused',
    })
    fireEvent.click(screen.getByRole('button', { name: `Connect ${name}` }))
    await waitFor(() =>
      expect(window.open).toHaveBeenLastCalledWith(
        `/api/executor/oauth/start?integration=${slug}&owner=user&workspace_id=ws-1`,
        'executor-oauth',
        expect.any(String),
      ),
    )
  }

  it('credits a reply only to the latest OAuth attempt', async () => {
    vi.spyOn(window, 'open').mockReturnValue({ closed: false } as Window)
    renderTray([])
    openPopover()
    await startOAuth('Notion', 'notion')
    // Notion's popup is abandoned; Linear's reply must not be read as Notion's.
    await startOAuth('Linear', 'linear')
    replyFromPopup(true)
    expect(toast.success).toHaveBeenCalledTimes(1)
    expect(toast.success).toHaveBeenCalledWith('Linear connected')
    replyFromPopup(true)
    expect(toast.success).toHaveBeenCalledTimes(1)
  })

  it('shows a warning in place of success when the connection needs attention', async () => {
    vi.spyOn(window, 'open').mockReturnValue({ closed: false } as Window)
    renderTray([])
    openPopover()
    await startOAuth('Linear', 'linear')
    replyFromPopup(true, 'The first sync could not start.')
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
      'The first sync could not start.',
    )
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('stops listening for OAuth replies once the tray unmounts', async () => {
    vi.spyOn(window, 'open').mockReturnValue({ closed: false } as Window)
    const { unmount } = renderTray([])
    openPopover()
    await startOAuth('Linear', 'linear')
    unmount()
    replyFromPopup(true)
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('stops listening once the OAuth popup is closed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const popup = { closed: false }
    vi.spyOn(window, 'open').mockReturnValue(popup as Window)
    renderTray([])
    openPopover()
    await startOAuth('Linear', 'linear')
    popup.closed = true
    vi.advanceTimersByTime(1000)
    vi.useRealTimers()
    replyFromPopup(true)
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('hands credential setup to the Connections page drawer', async () => {
    vi.mocked(connectIntegration).mockResolvedValue({
      kind: 'credentials_required',
      slug: 'linear' as never,
      methods: [] as never,
    })
    renderTray([])
    openPopover()
    fireEvent.click(screen.getByRole('button', { name: 'Connect Linear' }))
    await waitFor(() =>
      expect(mockNavigate).toHaveBeenCalledWith({
        to: '/connectors',
        search: { connector_id: 'linear' },
      }),
    )
  })

  it('sends a half-finished setup straight to the drawer', () => {
    renderTray([integration('notion.so', 'setup_required')])
    openPopover()
    fireEvent.click(
      screen.getByRole('button', { name: 'Finish setting up Notion' }),
    )
    expect(connectIntegration).not.toHaveBeenCalled()
    expect(mockNavigate).toHaveBeenCalledWith({
      to: '/connectors',
      search: { connector_id: 'notion.so-slug' },
    })
  })
})
