import { Option } from 'effect'
import { queryOptions } from '@tanstack/react-query'
import { searchRegistry } from '@/lib/api/executor'
import { loadProviderLogo } from '@/features/connections/components/provider-icon'

/**
 * Query keys for the Executor connector registry (the public catalog of
 * connectors), as opposed to the workspace's own connections, which live in
 * `workspaceKeys.connections` (lib/workspace/queries.ts).
 */
export const executorRegistryKeys = {
  search: (query: string, category: string | null) =>
    ['executor-registry', query, category] as const,
  featured: () => ['executor-registry-featured'] as const,
  provider: (providerId: string | null) =>
    ['executor-registry-provider', providerId] as const,
  toolPreview: (providerId: string, source: string) =>
    ['executor-tool-preview', providerId, source] as const,
}

/**
 * The featured catalog, shared by the chat composer tray and the Connections
 * page. Fetching it starts the logo downloads too: the logos come from
 * third-party hosts (integrations.sh, svgl.app, gstatic) that can take
 * seconds, so the app shell prefetches this at mount and the tray's icons are
 * ready by the time it renders.
 */
export function featuredRegistryOptions() {
  return queryOptions({
    queryKey: executorRegistryKeys.featured(),
    queryFn: async () => {
      const response = await searchRegistry({ featured: true })
      for (const entry of response.entries) {
        if (Option.isSome(entry.icon)) loadProviderLogo(entry.icon.value)
      }
      return response
    },
    staleTime: 60 * 60_000,
  })
}
