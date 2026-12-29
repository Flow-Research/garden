import { useCallback, useMemo, useRef } from 'react'
import { Option } from 'effect'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import {
  connectIntegration,
  executorOAuthStartUrl,
  searchRegistry,
  type RegistryEntry,
} from '@/lib/api/executor'
import { type ExecutorIntegrationItem } from '@/lib/executor-contract'
import { connectionListOptions, workspaceKeys } from '@/lib/workspace/queries'
import { executorRegistryKeys } from './queries'
import { loadProviderLogo } from './components/provider-icon'

/** A featured app the person has no live connection to yet. */
export interface UnconnectedApp {
  entry: RegistryEntry
  /** Installed but not connected (setup was started and never finished). */
  pending: ExecutorIntegrationItem | null
}

/** A featured app and whether it is already connected. */
export interface FeaturedApp extends UnconnectedApp {
  connected: boolean
}

/**
 * Starts logo downloads when the catalog arrives, well before a list opens.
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
 * Featured integrations from the catalog plus one-click connecting, shared by
 * the chat composer's "Connect your apps" tray and the workspace setup flow.
 *
 * Connects as a Personal connection from the catalog's default source, the
 * same defaults the Connections page install drawer starts on. OAuth apps
 * authorize in a popup; apps that need more than one click (credentials, a
 * half-finished setup) are handed to `onNeedsSetup` with their slug.
 */
export function useFeaturedAppConnect({
  workspaceId,
  onNeedsSetup,
}: {
  workspaceId: string
  onNeedsSetup: (slug: string) => void
}) {
  const queryClient = useQueryClient()
  const connectionsQuery = useQuery({
    ...connectionListOptions(workspaceId),
    enabled: !!workspaceId,
  })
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
  const featured = useMemo<FeaturedApp[] | null>(() => {
    const integrations = connectionsQuery.data?.integrations
    const entries = featuredQuery.data?.entries
    if (integrations === undefined || entries === undefined) return null
    return entries.map((entry) => {
      const forProvider = integrations.filter(
        (integration) => integration.providerId === entry.providerId,
      )
      return {
        entry,
        connected: forProvider.some(isLive),
        pending: forProvider[0] ?? null,
      }
    })
  }, [connectionsQuery.data?.integrations, featuredQuery.data?.entries])

  const unconnected = useMemo<UnconnectedApp[]>(
    () =>
      (featured ?? []).flatMap(({ entry, connected, pending }) =>
        connected ? [] : [{ entry, pending }],
      ),
    [featured],
  )

  const refreshConnections = () =>
    queryClient.invalidateQueries({
      queryKey: workspaceKeys.connections(workspaceId),
    })

  // `/api/oauth/callback` posts `executor-oauth` to `window.opener` and
  // closes the popup. Only one attempt listens at a time: the reply carries
  // no integration id, so a listener left over from an abandoned popup would
  // claim the next attempt's reply under the wrong app name.
  const disposeOAuthAttempt = useRef<(() => void) | null>(null)
  const endOAuthAttempt = useCallback(() => {
    disposeOAuthAttempt.current?.()
  }, [])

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
      // An OAuth grant can succeed while the connector still needs attention.
      if (event.data.ok === true && typeof event.data.warning === 'string') {
        toast.warning(event.data.warning)
      } else if (event.data.ok === true) {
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
          onNeedsSetup(String(result.slug))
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

  const connect = (app: UnconnectedApp) => {
    if (app.pending) {
      onNeedsSetup(app.pending.slug)
      return
    }
    connectMutation.mutate(app.entry)
  }

  return {
    /** Every featured app, or null while either list is still loading. */
    featured,
    /** Featured apps with no live connection yet. */
    unconnected,
    loadFailed: connectionsQuery.isError || featuredQuery.isError,
    connect,
    busyProviderId: connectMutation.isPending
      ? (connectMutation.variables?.providerId ?? null)
      : null,
    /** Stops listening for a popup reply; call when the caller unmounts. */
    endOAuthAttempt,
  }
}
