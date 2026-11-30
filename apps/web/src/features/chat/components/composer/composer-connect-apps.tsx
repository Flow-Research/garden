import { useMemo, useState, type ReactElement } from 'react'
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
  connectIntegration,
  executorOAuthStartUrl,
  searchRegistry,
  type RegistryEntry,
} from '@/lib/api/executor'
import { type ExecutorIntegrationItem } from '@/lib/executor-contract'
import { connectionListOptions, workspaceKeys } from '@/lib/workspace/queries'
import { executorRegistryKeys } from '@/features/connections/queries'
import { ProviderIcon } from '@/features/connections/components/provider-icon'

const TRAY_ICON_LIMIT = 4

/** A featured app the person has no live connection to yet. */
interface UnconnectedApp {
  entry: RegistryEntry
  /** Installed but not connected (setup was started and never finished). */
  pending: ExecutorIntegrationItem | null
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

  const connectionsQuery = useQuery(connectionListOptions(wsId))
  const featuredQuery = useQuery({
    queryKey: executorRegistryKeys.featured(),
    queryFn: () => searchRegistry({ featured: true }),
    staleTime: 60 * 60_000,
  })

  const apps = useMemo<UnconnectedApp[]>(() => {
    const integrations = connectionsQuery.data?.integrations ?? []
    return (featuredQuery.data?.entries ?? []).flatMap((entry) => {
      const forProvider = integrations.filter(
        (integration) => integration.providerId === entry.providerId,
      )
      if (forProvider.some(isLive)) return []
      return [{ entry, pending: forProvider[0] ?? null }]
    })
  }, [connectionsQuery.data?.integrations, featuredQuery.data?.entries])

  const refreshConnections = () =>
    queryClient.invalidateQueries({ queryKey: workspaceKeys.connections(wsId) })

  const finishOnConnectionsPage = (slug: string) => {
    setOpen(false)
    void navigate({ to: '/connectors', search: { connector_id: slug } })
  }

  // `/api/oauth/callback` posts `executor-oauth` to `window.opener` and
  // closes the popup. The listener is attached per popup and drops itself on
  // that one reply.
  const authorizeInPopup = (slug: string, name: string) => {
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
      window.removeEventListener('message', onMessage)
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
    window.addEventListener('message', onMessage)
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

  /*
    The tray is the pill extended downward, the mirror of the queued-message
    slab above it: `-mt-8` slides it up behind the pill far enough that its
    square top corners never show, and `pt-10` pushes the row back below the
    pill's edge. It shares the pill's horizontal margins so their sides line
    up, and depends on the pill's `z-10` to paint above it.
  */
  return (
    <div className="mx-3 -mt-8 flex justify-end rounded-b-2xl bg-background-main-secondary px-4 pt-10 pb-2.5 md:mx-10 lg:mx-3">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <button
              type="button"
              className="flex items-center gap-3 rounded-md px-1.5 py-1 text-sm text-text-secondary transition-colors hover:text-text-default"
            />
          }
        >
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
        </PopoverTrigger>
        {/*
          Capped by Base UI's `--available-height` so it never runs off a
          short viewport; the list scrolls inside while the header and footer
          stay put.
        */}
        <PopoverContent
          side="top"
          align="end"
          className="max-h-[min(22rem,var(--available-height))] w-[min(18rem,calc(100vw-2rem))] gap-0 overflow-hidden p-1"
        >
          <p className="shrink-0 px-2 pt-1.5 pb-1 text-xs text-text-secondary">
            Give your agents access to your tools
          </p>
          <ul
            aria-label="Apps to connect"
            className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain"
          >
            {apps.map((app) => {
              const busy =
                connectMutation.isPending &&
                connectMutation.variables?.providerId === app.entry.providerId
              return (
                <li key={app.entry.providerId}>
                  <button
                    type="button"
                    disabled={connectMutation.isPending}
                    aria-label={`${app.pending ? 'Finish setting up' : 'Connect'} ${app.entry.name}`}
                    onClick={() => connect(app)}
                    className="group/app flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-background-main-secondary focus-visible:bg-background-main-secondary focus-visible:outline-none disabled:opacity-60"
                  >
                    <ProviderIcon
                      icon={app.entry.icon}
                      className="size-4 shrink-0 object-contain"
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
          <button
            type="button"
            onClick={() => {
              setOpen(false)
              void navigate({ to: '/connectors' })
            }}
            className="mt-1 shrink-0 rounded-md border-t border-border-default px-2 pt-2 pb-1.5 text-left text-xs text-text-secondary transition-colors hover:text-text-default"
          >
            Browse all apps
          </button>
        </PopoverContent>
      </Popover>
    </div>
  )
}
