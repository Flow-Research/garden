import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from 'react'
import { Option } from 'effect'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useWorkspaceId } from '@garden/app-state/hooks'
import { toast } from 'sonner'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@garden/ui/components/ui/popover'
import { Spinner } from '@garden/ui/components/ui/spinner'
import {
  Drawer,
  DrawerContent,
  DrawerTitle,
  DrawerTrigger,
} from '@garden/ui/components/ui/drawer'
import { useIsMobile } from '@garden/ui/hooks/use-mobile'
import { cn } from '@garden/ui/lib/utils'
import {
  connectIntegration,
  executorOAuthStartUrl,
  searchRegistry,
  type RegistryEntry,
} from '@/lib/api/executor'
import { type ExecutorIntegrationItem } from '@/lib/executor-contract'
import { connectionListOptions, workspaceKeys } from '@/lib/workspace/queries'
import { executorRegistryKeys } from '@/features/connections/queries'
import {
  ProviderIcon,
  ProviderLogoBitmap,
  loadProviderLogo,
} from '@/features/connections/components/provider-icon'

const TRAY_ICON_LIMIT = 4
const CONNECT_APP_ORDER = new Map([
  ['executor:google_gmail', 0],
  ['executor:google_calendar', 1],
  ['executor:slack', 2],
  ['executor:google_drive', 3],
  ['discord.com', 4],
  ['executor:figma_api', 5],
  ['github.com', 6],
  ['executor:gitlab', 7],
])

/** A featured app the person has no live connection to yet. */
interface UnconnectedApp {
  entry: RegistryEntry
  /** Installed but not connected (setup was started and never finished). */
  pending: ExecutorIntegrationItem | null
}

/**
 * Starts logo downloads when the catalog arrives, well before the list opens.
 * The logos come from third-party hosts (integrations.sh, svgl.app, gstatic)
 * that can take seconds.
 */
function warmIcons(entries: readonly RegistryEntry[]) {
  for (const entry of entries) {
    if (Option.isSome(entry.icon)) loadProviderLogo(entry.icon.value)
  }
}

function isLive(integration: ExecutorIntegrationItem): boolean {
  return integration.status === 'connected' || integration.status === 'degraded'
}

/**
 * Tray under the chat composer pill: "Connect your apps" plus the icons of
 * featured integrations that are not connected yet. Clicking opens a popover
 * that connects an app without leaving chat. It renders nothing once every
 * featured app is connected, or until both lists are in the query cache.
 *
 * Connects as a Personal connection from the catalog's default source, the
 * same defaults the Connections page install drawer starts on. Anything that
 * needs more than one click (credentials, a half-finished setup) hands off to
 * that page's drawer through `?connector_id=`.
 */
export function ComposerConnectApps(): ReactElement | null {
  const wsId = useWorkspaceId()
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const isMobile = useIsMobile()

  const connectionsQuery = useQuery(connectionListOptions(wsId))
  const featuredQuery = useQuery({
    queryKey: executorRegistryKeys.featured(),
    queryFn: async () => {
      const response = await searchRegistry({ featured: true })
      warmIcons(response.entries)
      return response
    },
    staleTime: 60 * 60_000,
  })

  // A missing snapshot (loading or failed) is not an empty one: treating it
  // as empty would list apps the person already connected until it arrives.
  const apps = useMemo<UnconnectedApp[]>(() => {
    const integrations = connectionsQuery.data?.integrations
    const featured = featuredQuery.data?.entries
    if (integrations === undefined || featured === undefined) return []
    return featured
      .flatMap((entry) => {
        const forProvider = integrations.filter(
          (integration) => integration.providerId === entry.providerId,
        )
        if (forProvider.some(isLive)) return []
        return [{ entry, pending: forProvider[0] ?? null }]
      })
      .sort(
        (a, b) =>
          (CONNECT_APP_ORDER.get(a.entry.providerId) ??
            CONNECT_APP_ORDER.size) -
          (CONNECT_APP_ORDER.get(b.entry.providerId) ?? CONNECT_APP_ORDER.size),
      )
  }, [connectionsQuery.data?.integrations, featuredQuery.data?.entries])

  const refreshConnections = () =>
    queryClient.invalidateQueries({
      queryKey: workspaceKeys.connections(wsId),
    })

  const finishOnConnectionsPage = (slug: string) => {
    setOpen(false)
    void navigate({ to: '/connectors', search: { connector_id: slug } })
  }

  // `/api/oauth/callback` posts `executor-oauth` to `window.opener` and
  // closes the popup. Only one attempt listens at a time: the reply carries
  // no integration id, so a listener left over from an abandoned popup would
  // claim the next attempt's reply under the wrong app name.
  const disposeOAuthAttempt = useRef<(() => void) | null>(null)
  const endOAuthAttempt = useCallback(() => {
    disposeOAuthAttempt.current?.()
  }, [])
  // Unmounting ends the attempt too, so a reply to a popup started elsewhere
  // (the Connections page uses the same message) is not handled here.
  const trayRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (node === null) return
      return endOAuthAttempt
    },
    [endOAuthAttempt],
  )

  const authorizeInPopup = (slug: string, name: string) => {
    endOAuthAttempt()
    const popup = window.open(
      executorOAuthStartUrl(slug, 'user'),
      'executor-oauth',
      'popup=yes,width=620,height=760',
    )
    if (!popup) {
      toast.error('Allow popups to finish connecting.')
      return
    }
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return
      if (
        typeof event.data !== 'object' ||
        event.data === null ||
        event.data.type !== 'executor-oauth'
      ) {
        return
      }
      dispose()
      if (event.data.ok === true) {
        toast.success(`${name} connected`)
      } else {
        toast.error(
          typeof event.data.error === 'string'
            ? event.data.error
            : `${name} authorization failed`,
        )
      }
      void refreshConnections()
    }
    // A window has no close event, so `closed` is polled. The callback posts
    // its reply and then closes, so one more tick after `closed` is seen lets
    // a reply still in the queue arrive first.
    let closedSeen = false
    const closedPoll = window.setInterval(() => {
      if (closedSeen) dispose()
      else closedSeen = popup.closed
    }, 500)
    const dispose = () => {
      window.removeEventListener('message', onMessage)
      window.clearInterval(closedPoll)
      if (disposeOAuthAttempt.current === dispose) {
        disposeOAuthAttempt.current = null
      }
    }
    window.addEventListener('message', onMessage)
    disposeOAuthAttempt.current = dispose
  }

  const connectMutation = useMutation({
    mutationFn: (entry: RegistryEntry) =>
      connectIntegration({ entry, source: entry.sources[0], owner: 'user' }),
    onSuccess: async (result, entry) => {
      switch (result.kind) {
        case 'connected':
          toast.success(`${entry.name} connected`)
          break
        case 'oauth_ready':
          authorizeInPopup(String(result.slug), entry.name)
          break
        // GitHub and Discord install as apps on their own sites; their
        // callbacks land on the Connections page.
        case 'authorization_redirect':
          window.location.assign(result.connectUrl)
          return
        case 'credentials_required':
          finishOnConnectionsPage(String(result.slug))
          break
      }
      await refreshConnections()
    },
    onError: (error, entry) =>
      toast.error(
        error instanceof Error
          ? error.message
          : `Could not connect ${entry.name}`,
      ),
  })

  if (apps.length === 0) return null

  const connect = (app: UnconnectedApp) => {
    if (app.pending) {
      finishOnConnectionsPage(app.pending.slug)
      return
    }
    connectMutation.mutate(app.entry)
  }

  const triggerClassName =
    'flex items-center gap-3 rounded-md px-1.5 py-1 text-sm text-text-secondary transition-colors hover:text-text-default'
  const triggerContent = (
    <>
      Connect your apps
      <span className="flex items-center gap-1.5" aria-hidden="true">
        {apps.slice(0, TRAY_ICON_LIMIT).map((app) => (
          <ProviderIcon
            key={app.entry.providerId}
            icon={app.entry.icon}
            className="size-4 object-contain"
          />
        ))}
      </span>
    </>
  )
  const list = (
    <AppList
      apps={apps}
      comfortable={isMobile}
      busyProviderId={
        connectMutation.isPending
          ? (connectMutation.variables?.providerId ?? null)
          : null
      }
      onConnect={connect}
      onBrowseAll={() => {
        setOpen(false)
        void navigate({ to: '/connectors' })
      }}
    />
  )

  /*
    The tray is the pill extended downward, the mirror of the queued-message
    slab above it: `-mt-8` slides it up behind the pill far enough that its
    square top corners never show, and `pt-10` pushes the row back below the
    pill's edge. It shares the pill's horizontal margins so their sides line
    up, and depends on the pill's `z-10` to paint above it.

    Phones get a bottom sheet instead of the popover: a popover anchored to
    the tray covers the composer and leaves too little room for the list.
  */
  return (
    <div
      ref={trayRef}
      data-tour="chat-connect-apps"
      className="mx-3 -mt-8 flex justify-end rounded-b-2xl bg-background-main-secondary px-4 pt-10 pb-2.5 md:mx-10 lg:mx-3"
    >
      {isMobile ? (
        <Drawer open={open} onOpenChange={setOpen} showSwipeHandle>
          <DrawerTrigger
            render={<button type="button" className={triggerClassName} />}
          >
            {triggerContent}
          </DrawerTrigger>
          <DrawerContent className="max-h-[70dvh] pb-[env(safe-area-inset-bottom)]">
            <DrawerTitle className="px-5 pt-2 pb-1 text-base font-medium text-text-default">
              Connect your apps
            </DrawerTitle>
            {list}
          </DrawerContent>
        </Drawer>
      ) : (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger
            render={<button type="button" className={triggerClassName} />}
          >
            {triggerContent}
          </PopoverTrigger>
          {/*
            Capped by Base UI's `--available-height` so it never runs off a
            short viewport; the list scrolls inside while the footer stays put.
          */}
          <PopoverContent
            side="top"
            align="end"
            className="max-h-[min(22rem,var(--available-height))] w-72 gap-0 overflow-hidden p-0"
          >
            {list}
          </PopoverContent>
        </Popover>
      )}
    </div>
  )
}

function AppList(props: {
  apps: UnconnectedApp[]
  /** Taller rows and padding for touch, used in the phone sheet. */
  comfortable: boolean
  busyProviderId: string | null
  onConnect: (app: UnconnectedApp) => void
  onBrowseAll: () => void
}): ReactElement {
  const { apps, comfortable, busyProviderId, onConnect, onBrowseAll } = props
  return (
    <>
      <p
        className={cn(
          'shrink-0 text-xs text-text-secondary',
          comfortable ? 'px-5 pb-2' : 'px-3 pt-2.5 pb-1',
        )}
      >
        Give your agents access to your tools
      </p>
      <ul
        aria-label="Apps to connect"
        className={cn(
          // No `transform-gpu` / `will-change` here: inside the sheet's
          // `will-change-transform` popup, an extra layer made Chrome paint
          // the whole list blank mid-scroll.
          'flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain',
          comfortable ? 'px-2' : 'px-1',
        )}
      >
        {apps.map((app) => {
          const busy = busyProviderId === app.entry.providerId
          return (
            <li key={app.entry.providerId}>
              <button
                type="button"
                disabled={busyProviderId !== null}
                aria-label={`${app.pending ? 'Finish setting up' : 'Connect'} ${app.entry.name}`}
                onClick={() => onConnect(app)}
                className={cn(
                  'group/app flex w-full items-center rounded-md text-left transition-colors hover:bg-background-main-secondary focus-visible:bg-background-main-secondary focus-visible:outline-none disabled:opacity-60',
                  comfortable ? 'gap-3 px-3 py-3' : 'gap-2 px-2 py-1.5',
                )}
              >
                <ProviderLogoBitmap
                  icon={app.entry.icon}
                  size={comfortable ? 20 : 16}
                  className="shrink-0"
                />
                <span className="min-w-0 flex-1 truncate text-sm text-text-default">
                  {app.entry.name}
                </span>
                {busy ? (
                  <Spinner className="size-3 text-text-secondary" />
                ) : (
                  <span className="shrink-0 text-xs text-text-secondary group-hover/app:text-text-default">
                    {app.pending ? 'Finish setup' : 'Connect'}
                  </span>
                )}
              </button>
            </li>
          )
        })}
      </ul>
      <div
        className={cn(
          'shrink-0 border-t border-border-default',
          comfortable ? 'px-2 py-2' : 'p-1',
        )}
      >
        <button
          type="button"
          onClick={onBrowseAll}
          className={cn(
            'w-full rounded-md text-left text-xs text-text-secondary transition-colors hover:bg-background-main-secondary hover:text-text-default',
            comfortable ? 'px-3 py-3' : 'px-2 py-1.5',
          )}
        >
          Browse all apps
        </button>
      </div>
    </>
  )
}
